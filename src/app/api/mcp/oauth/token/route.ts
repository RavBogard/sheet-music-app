import { NextResponse, type NextRequest } from "next/server"
import { initAdmin } from "@/lib/firebase-admin"
import { checkRateLimit } from "@/lib/rate-limit"
import { consumeAuthCode, getClient, verifyPkceS256 } from "@/lib/mcp/oauth"
import {
    issueOAuthTokens,
    mcpResourceFor,
    oauthTokenLabel,
    peekRefreshToken,
    rotateRefreshToken,
} from "@/lib/mcp/oauth-tokens"
import { mcpPublicOrigin } from "@/lib/mcp/public-origin"
import { resolveMintOrg } from "@/lib/org/membership-server"
import { coerceOrgId } from "@/lib/org/registry"
import { logger } from "@/lib/logger"

/**
 * OAuth 2.1 token endpoint.
 *
 * POST /api/mcp/oauth/token (application/x-www-form-urlencoded or JSON)
 *
 *   grant_type=authorization_code&code=...&redirect_uri=...&client_id=...
 *     &code_verifier=...[&resource=...]
 *   grant_type=refresh_token&refresh_token=...&client_id=...[&resource=...]
 *
 * The auth code is consumed in a transaction (single-use). After PKCE we mint
 * a `crl_live_` access token of kind "oauth" that lasts an hour, plus a refresh
 * token (oauth-tokens.ts). A refresh spends its token and returns a new pair;
 * a spent token presented again revokes the whole connection.
 *
 * RFC 8707: `resource`, when sent, must be the resource the code (or the
 * refresh token) is bound to, which is always this tenant's MCP resource as
 * the protected-resource metadata publishes it. The tenant re-check
 * (resolveMintOrg) runs on both grants, so a person who loses membership loses
 * the connection within the hour.
 */

const CORS = { "Access-Control-Allow-Origin": "*" }

export function OPTIONS(): Response {
    return new Response(null, {
        headers: {
            ...CORS,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
        },
    })
}

function oauthError(error: string, status = 400, description?: string): Response {
    return NextResponse.json(
        { error, ...(description ? { error_description: description } : {}) },
        { status, headers: { ...CORS, "Cache-Control": "no-store" } },
    )
}

/** String params; a repeated `resource` is kept as all its values so it can be refused. */
async function readParams(req: NextRequest): Promise<{ p: Record<string, string>; resources: string[] }> {
    const ct = req.headers.get("content-type") ?? ""
    const out: Record<string, string> = {}
    const resources: string[] = []
    if (ct.includes("application/json")) {
        const j = await req.json()
        for (const [k, v] of Object.entries(j ?? {})) {
            if (typeof v === "string") out[k] = v
            if (k === "resource") {
                if (typeof v === "string") resources.push(v)
                else if (Array.isArray(v)) resources.push(...v.map((x) => String(x)))
            }
        }
        return { p: out, resources }
    }
    // Default: application/x-www-form-urlencoded (the OAuth standard).
    const form = await req.formData()
    for (const [k, v] of form.entries()) {
        if (typeof v !== "string") continue
        out[k] = v
        if (k === "resource") resources.push(v)
    }
    return { p: out, resources }
}

const TOKEN_HEADERS = { ...CORS, "Cache-Control": "no-store", Pragma: "no-cache" }

function tokenResponse(t: { accessToken: string; refreshToken: string; expiresIn: number; scope: string | null }): Response {
    return NextResponse.json(
        {
            access_token: t.accessToken,
            token_type: "Bearer",
            expires_in: t.expiresIn,
            refresh_token: t.refreshToken,
            ...(t.scope ? { scope: t.scope } : {}),
        },
        { headers: TOKEN_HEADERS },
    )
}

export async function POST(req: NextRequest): Promise<Response> {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited

    if (!initAdmin()) return oauthError("server_error", 500)

    let params: Awaited<ReturnType<typeof readParams>>
    try {
        params = await readParams(req)
    } catch {
        return oauthError("invalid_request", 400, "malformed request body")
    }
    const { p, resources } = params
    if (resources.length > 1) return oauthError("invalid_target", 400, "only one resource may be requested")
    const resource = resources[0] ?? null

    if (p.grant_type === "authorization_code") return authorizationCodeGrant(req, p, resource)
    if (p.grant_type === "refresh_token") return refreshTokenGrant(req, p, resource)
    return oauthError("unsupported_grant_type")
}

async function authorizationCodeGrant(req: NextRequest, p: Record<string, string>, resource: string | null): Promise<Response> {
    const { code, redirect_uri: redirectUri, client_id: clientId, code_verifier: codeVerifier } = p
    if (!code || !redirectUri || !clientId || !codeVerifier) {
        return oauthError("invalid_request", 400, "code, redirect_uri, client_id and code_verifier are required")
    }

    // Single-use: consumeAuthCode deletes the code (in a transaction) before
    // we validate anything, so a replay can never succeed even if a later
    // check fails.
    const authCode = await consumeAuthCode(code)
    if (!authCode) {
        return oauthError("invalid_grant", 400, "code is invalid or expired")
    }
    if (authCode.clientId !== clientId || authCode.redirectUri !== redirectUri) {
        return oauthError("invalid_grant", 400, "client_id / redirect_uri mismatch")
    }
    if (!verifyPkceS256(codeVerifier, authCode.codeChallenge)) {
        return oauthError("invalid_grant", 400, "PKCE verification failed")
    }

    // Multi-tenant phase 4: mint for the tenant recorded in the code at
    // /authorize (the address the person connected through), and only that
    // tenant. A code from before phase 4 carries none; this request's host
    // tenant stands in. No approved membership there → refused, never a token
    // for some other tenant of theirs. Host, not a request arg (v11-06-02).
    const requestedOrg = authCode.orgId ? coerceOrgId(authCode.orgId) : coerceOrgId(req.headers.get("x-org-id"))

    // RFC 8707. A code from before resource binding carries none: it binds to
    // this address's resource, which is that tenant's only when the address is.
    const boundResource = authCode.resource ?? mcpResourceFor(await mcpPublicOrigin(req))
    if (resource !== null && resource !== boundResource) {
        return oauthError("invalid_target", 400, "resource is not the one this code was approved for")
    }

    const decision = await resolveMintOrg(authCode.uid, requestedOrg)
    if (!decision.ok) {
        logger.warn("[mcp-oauth] token refused: not a member of the address's tenant", {
            clientId,
            uid: authCode.uid,
            orgId: requestedOrg,
        })
        return oauthError("access_denied", 403, decision.message)
    }

    const client = await getClient(clientId)
    const issued = await issueOAuthTokens({
        uid: authCode.uid,
        orgId: decision.orgId,
        clientId,
        resource: boundResource,
        scope: authCode.scope,
        label: oauthTokenLabel(client?.clientName ?? null, redirectUri),
    })
    logger.info("[mcp-oauth] access token issued", { clientId, uid: authCode.uid, tokenId: issued.tokenId })
    return tokenResponse({ ...issued, scope: authCode.scope })
}

async function refreshTokenGrant(req: NextRequest, p: Record<string, string>, resource: string | null): Promise<Response> {
    const { refresh_token: refreshToken, client_id: clientId } = p
    if (!refreshToken || !clientId) {
        return oauthError("invalid_request", 400, "refresh_token and client_id are required")
    }

    // Membership re-check before rotating: the person must still belong to the
    // tenant the connection is for. Read-only; rotateRefreshToken re-reads the
    // token in its own transaction and is the authority on everything else.
    const owner = await peekRefreshToken(refreshToken)
    if (!owner) return oauthError("invalid_grant", 400, "refresh token is invalid or expired")
    const decision = await resolveMintOrg(owner.uid, coerceOrgId(owner.orgId))
    if (!decision.ok) {
        logger.warn("[mcp-oauth] refresh refused: not a member of the connection's tenant", {
            clientId,
            uid: owner.uid,
            orgId: owner.orgId,
        })
        return oauthError("invalid_grant", 400, decision.message)
    }

    const outcome = await rotateRefreshToken({ refreshToken, clientId, resource })
    if (!outcome.ok) {
        logger.warn("[mcp-oauth] refresh refused", { clientId, uid: owner.uid, reason: outcome.reason })
        if (outcome.reason === "resource_mismatch") {
            return oauthError("invalid_target", 400, "resource is not the one this connection is for")
        }
        if (outcome.reason === "busy") {
            // Nothing changed; the same refresh token may be sent again.
            return new Response(JSON.stringify({ error: "temporarily_unavailable", error_description: "try again" }), {
                status: 503,
                headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": "no-store", "Retry-After": "1" },
            })
        }
        return oauthError("invalid_grant", 400, "refresh token is invalid or expired")
    }
    logger.info("[mcp-oauth] access token refreshed", { clientId, uid: owner.uid, tokenId: outcome.tokenId })
    return tokenResponse(outcome)
}
