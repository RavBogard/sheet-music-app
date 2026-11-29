import { type NextRequest } from "next/server"
import { initAdmin } from "@/lib/firebase-admin"
import { getServerUser, type ServerUser } from "@/lib/server-auth"
import { getClient, createAuthCode, originFromRequest, type OAuthClient } from "@/lib/mcp/oauth"
import { isTrustedRedirect } from "@/lib/mcp/oauth-trust"
import { createConsentToken, consumeConsentToken, type ConsentBinding } from "@/lib/mcp/oauth-consent"
import { hasGrant, recordGrant, type GrantKey } from "@/lib/mcp/oauth-grants"
import { mcpResourceFor } from "@/lib/mcp/oauth-tokens"
import { mcpPublicOrigin } from "@/lib/mcp/public-origin"
import { resolveMintOrg } from "@/lib/org/membership-server"
import { coerceOrgId, getOrg } from "@/lib/org/registry"
import { checkRateLimit } from "@/lib/rate-limit"
import { logger } from "@/lib/logger"

/**
 * OAuth 2.1 authorization endpoint — authorization-code grant with PKCE.
 *
 * GET /api/mcp/oauth/authorize?response_type=code&client_id=...&redirect_uri=...
 *   &code_challenge=...&code_challenge_method=S256&state=...&scope=...[&resource=...]
 *
 * Flow:
 *  1. Validate client_id + redirect_uri against the registered client. If
 *     either is bad we CANNOT safely redirect — show a 400 error page.
 *  2. Look up whether this signed-in person has pressed Allow before for this
 *     exact (tenant, client_id, redirect_uri) — a remembered grant
 *     (oauth-grants.ts). Signed out means no grant.
 *  3. Validate the remaining params (response_type, PKCE S256, RFC 8707
 *     `resource`, which must be this tenant's MCP resource when sent). On
 *     failure: with a grant, redirect to the client with ?error=; without one,
 *     show the error page here. A malformed request never sends a browser to
 *     a site this person has not approved.
 *  4. Resolve the signed-in user via the __session cookie. If not signed in,
 *     bounce through /login?next=<this url> and come back.
 *  5. Refuse (access_denied) when the user is not an approved member of the
 *     address's tenant (multi-tenant phase 4; platform owner exempt): a
 *     redirect with a grant, the error page without one.
 *  6. With a grant: approve without asking. Without one, whatever the
 *     callback (Claude's own included): show a consent page and mint NOTHING
 *     on GET. The code is minted only by the page's POST, which must carry a
 *     one-time token bound to this user and these exact parameters, come from
 *     this origin, and pass every GET check again. Allow records the grant.
 *     The trusted-callback list (oauth-trust.ts) only chooses the page's
 *     wording: a request through Claude's callback is labelled as such.
 *
 * Every redirect back to the client carries `iss` (RFC 9207), the issuer
 * exactly as the AS metadata publishes it for this address. GET and POST are
 * rate-limited on the shared `api` tier.
 */

const NO_STORE = "no-store"

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

function errorPage(message: string, status = 400, code?: string): Response {
    const codeAttr = code ? ` data-error="${escapeHtml(code)}"` : ""
    return new Response(
        `<!doctype html><meta charset="utf-8"><title>Authorization error</title>` +
            `<body style="font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem">` +
            `<h1>Authorization error</h1><p data-testid="oauth-error"${codeAttr}>${escapeHtml(message)}</p></body>`,
        {
            status,
            headers: {
                "Content-Type": "text/html; charset=utf-8",
                "Cache-Control": NO_STORE,
                "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
                "X-Frame-Options": "DENY",
            },
        },
    )
}

function redirectTo(redirectUri: string, issuer: string, params: Record<string, string | null | undefined>): Response {
    const u = new URL(redirectUri)
    for (const [k, v] of Object.entries(params)) {
        if (v) u.searchParams.set(k, v)
    }
    u.searchParams.set("iss", issuer)
    return new Response(null, { status: 302, headers: { Location: u.toString(), "Cache-Control": NO_STORE } })
}

function redirectWithError(
    redirectUri: string,
    issuer: string,
    error: string,
    state: string | null,
    description?: string,
): Response {
    return redirectTo(redirectUri, issuer, { error, error_description: description, state })
}

interface AuthorizeParams {
    clientId: string
    redirectUri: string
    responseType: string | null
    codeChallenge: string | null
    codeChallengeMethod: string | null
    state: string | null
    scope: string | null
    /** Every `resource` value sent (RFC 8707 allows repeats; we accept one). */
    resources: string[]
}

type Checked =
    | { ok: false; response: Response }
    | {
          ok: true
          client: OAuthClient
          issuer: string
          user: ServerUser
          orgId: string
          codeChallenge: string
          /** This person has pressed Allow before for this tenant, client and callback. */
          approved: boolean
          /** The resource the code is bound to (sent, or this tenant's when not sent). */
          resource: string
      }

/**
 * Steps 1–5, shared by GET and POST so the POST never trusts a hidden field
 * the GET would have refused.
 */
async function check(req: NextRequest, p: AuthorizeParams, onSignedOut: () => Response): Promise<Checked> {
    // 1. Client + redirect_uri must be valid before we redirect anywhere.
    const client = await getClient(p.clientId)
    if (!client) {
        return { ok: false, response: errorPage("Unknown client_id. The application is not registered.", 400, "invalid_client") }
    }
    if (!p.redirectUri || !client.redirectUris.includes(p.redirectUri)) {
        return {
            ok: false,
            response: errorPage("redirect_uri does not match a registered URI for this client.", 400, "invalid_request"),
        }
    }

    const issuer = await mcpPublicOrigin(req)
    const hostOrg = coerceOrgId(req.headers.get("x-org-id"))

    // 2. Has this person approved this exact client and callback here before?
    const user = await getServerUser()
    const approved = user
        ? await hasGrant({ uid: user.uid, orgId: hostOrg, clientId: p.clientId, redirectUri: p.redirectUri })
        : false

    // A refusal goes back to the client only once this person has approved it.
    const refuse = (error: string, description: string, status = 400): Checked => ({
        ok: false,
        response: approved
            ? redirectWithError(p.redirectUri, issuer, error, p.state, description)
            : errorPage(`The app's request could not be accepted: ${description}. Start the connection again from the app.`, status, error),
    })

    // 3. Parameter errors.
    if (p.responseType !== "code") return refuse("unsupported_response_type", "response_type must be code")
    if (!p.codeChallenge) return refuse("invalid_request", "code_challenge is required")
    if (p.codeChallengeMethod !== "S256") return refuse("invalid_request", "code_challenge_method must be S256")
    const expectedResource = mcpResourceFor(issuer)
    if (p.resources.length > 1) return refuse("invalid_target", "only one resource may be requested")
    if (p.resources.length === 1 && p.resources[0] !== expectedResource) {
        return refuse("invalid_target", "resource is not this server")
    }

    // 4. Require a signed-in user (the __session cookie).
    if (!user) return { ok: false, response: onSignedOut() }

    // 5. Multi-tenant phase 4: the connector belongs to the tenant of THIS
    // address (proxy-resolved x-org-id). Platform owner exempt.
    const decision = await resolveMintOrg(user.uid, hostOrg)
    if (!decision.ok) {
        logger.warn("[mcp-oauth] authorization refused: not a member of the address's tenant", {
            clientId: p.clientId,
            uid: user.uid,
            orgId: hostOrg,
        })
        return refuse("access_denied", decision.message, 403)
    }

    return {
        ok: true,
        client,
        issuer,
        user,
        orgId: decision.orgId,
        codeChallenge: p.codeChallenge,
        approved,
        resource: p.resources[0] ?? expectedResource,
    }
}

async function grant(p: AuthorizeParams, c: Extract<Checked, { ok: true }>): Promise<Response> {
    const code = await createAuthCode({
        clientId: p.clientId,
        uid: c.user.uid,
        codeChallenge: c.codeChallenge,
        redirectUri: p.redirectUri,
        scope: p.scope,
        orgId: c.orgId,
        resource: c.resource,
    })
    logger.info("[mcp-oauth] authorization granted", { clientId: p.clientId, uid: c.user.uid, orgId: c.orgId })
    return redirectTo(p.redirectUri, c.issuer, { code, state: p.state })
}

function grantKeyOf(p: AuthorizeParams, c: Extract<Checked, { ok: true }>): GrantKey {
    return { uid: c.user.uid, orgId: c.orgId, clientId: p.clientId, redirectUri: p.redirectUri }
}

function bindingOf(p: AuthorizeParams, c: Extract<Checked, { ok: true }>): ConsentBinding {
    return {
        uid: c.user.uid,
        orgId: c.orgId,
        clientId: p.clientId,
        redirectUri: p.redirectUri,
        codeChallenge: c.codeChallenge,
        state: p.state,
        scope: p.scope,
        resource: p.resources[0] ?? null,
    }
}

function isLoopback(u: URL): boolean {
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]"
}

/** A CSP source for the callback's origin, or null when it is not a plain one. */
function cspOriginSource(u: URL): string | null {
    const origin = u.origin
    return /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/.test(origin) ? origin : null
}

function consentPage(p: AuthorizeParams, c: Extract<Checked, { ok: true }>, token: string): Response {
    const dest = new URL(p.redirectUri)
    const destHost = dest.host
    const tenantName = getOrg(c.orgId)?.name ?? c.orgId
    const account = c.user.displayName?.trim() || "your account"
    const clientName = c.client.clientName?.trim() || ""
    const viaClaude = isTrustedRedirect(p.redirectUri)

    const hidden: Array<[string, string | null]> = [
        ["response_type", p.responseType],
        ["client_id", p.clientId],
        ["redirect_uri", p.redirectUri],
        ["code_challenge", p.codeChallenge],
        ["code_challenge_method", p.codeChallengeMethod],
        ["state", p.state],
        ["scope", p.scope],
        ["resource", p.resources[0] ?? null],
        ["consent_token", token],
    ]
    const hiddenInputs = hidden
        .filter(([, v]) => v !== null)
        .map(([k, v]) => `<input type="hidden" name="${k}" value="${escapeHtml(v as string)}">`)
        .join("")

    const e = escapeHtml
    const warning = viaClaude
        ? `<p data-testid="oauth-consent-via-claude">This request comes through Claude (${e(destHost)}). ` +
          `Allow it only if you just started connecting Claude to ${e(tenantName)} yourself. ` +
          `If someone sent you this link, choose Cancel.</p>`
        : `<p data-testid="oauth-consent-unchecked">Allow this only if you started this connection yourself and you recognize ${e(destHost)}.</p>`
    const html =
        `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width,initial-scale=1">` +
        `<title>Connect an app to ${e(tenantName)}</title>` +
        `<style>body{font-family:system-ui;max-width:34rem;margin:3rem auto;padding:0 1rem;line-height:1.45}` +
        `dt{font-weight:600;margin-top:.8rem}dd{margin:0}.host{font-family:ui-monospace,monospace;font-size:1.1rem;word-break:break-all}` +
        `.actions{display:flex;gap:.75rem;margin-top:1.5rem}button{font:inherit;padding:.6rem 1.4rem;min-height:44px}</style>` +
        `</head><body data-testid="oauth-consent">` +
        `<h1>Connect an app to ${e(tenantName)}</h1>` +
        `<p>An app is asking to act as you on ${e(tenantName)}. If you allow it, it can read and change ` +
        `what your account can, until the connection is removed.</p>` +
        `<dl>` +
        `<dt>Name the app gave itself (not checked)</dt>` +
        `<dd data-testid="oauth-consent-client-name">${clientName ? e(clientName) : "No name given"}</dd>` +
        `<dt>The approval is sent to</dt>` +
        `<dd class="host" data-testid="oauth-consent-destination">${e(destHost)}</dd>` +
        (isLoopback(dest) ? `<dd data-testid="oauth-consent-loopback">A program on this computer</dd>` : "") +
        `<dt>Congregation or band</dt><dd data-testid="oauth-consent-tenant">${e(tenantName)}</dd>` +
        `<dt>Signed in as</dt><dd data-testid="oauth-consent-account">${e(account)}</dd>` +
        `</dl>` +
        warning +
        `<form method="post" action="/api/mcp/oauth/authorize">${hiddenInputs}` +
        `<div class="actions">` +
        `<button type="submit" name="decision" value="allow" data-testid="oauth-consent-allow">Allow</button>` +
        `<button type="submit" name="decision" value="cancel" data-testid="oauth-consent-cancel">Cancel</button>` +
        `</div></form></body></html>`

    // form-action names the callback: browsers apply form-action to the
    // redirect that follows the POST, so 'self' alone would block it.
    const formSrc = cspOriginSource(dest)
    const csp =
        `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; ` +
        `form-action 'self'${formSrc ? ` ${formSrc}` : ""}`
    return new Response(html, {
        status: 200,
        headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": NO_STORE,
            "Content-Security-Policy": csp,
            "X-Frame-Options": "DENY",
            "Referrer-Policy": "no-referrer",
        },
    })
}

export async function GET(req: NextRequest): Promise<Response> {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited

    if (!initAdmin()) return errorPage("Server not ready. Please try again.", 503)

    const q = req.nextUrl.searchParams
    const p: AuthorizeParams = {
        clientId: q.get("client_id") ?? "",
        redirectUri: q.get("redirect_uri") ?? "",
        responseType: q.get("response_type"),
        codeChallenge: q.get("code_challenge"),
        codeChallengeMethod: q.get("code_challenge_method"),
        state: q.get("state"),
        scope: q.get("scope"),
        resources: q.getAll("resource"),
    }

    const c = await check(req, p, () => {
        const origin = req.nextUrl.origin
        const next = req.nextUrl.pathname + req.nextUrl.search
        return Response.redirect(`${origin}/login?next=${encodeURIComponent(next)}`, 302)
    })
    if (!c.ok) return c.response

    // 6. Approved before (this person, tenant, client and callback): no page.
    if (c.approved) return grant(p, c)

    // Everything else, Claude's callback included: ask first. Nothing is
    // minted on GET.
    const token = await createConsentToken(bindingOf(p, c))
    logger.info("[mcp-oauth] consent page shown", { clientId: p.clientId, uid: c.user.uid, orgId: c.orgId })
    return consentPage(p, c, token)
}

/** The Origin header must be this request's own origin. */
function sameOrigin(req: NextRequest): boolean {
    const origin = req.headers.get("origin")
    if (!origin || origin === "null") return false
    const own = new Set([req.nextUrl.origin])
    if (req.headers.get("x-forwarded-host") || req.headers.get("host")) own.add(originFromRequest(req))
    return own.has(origin)
}

function field(form: FormData, name: string): string | null {
    const v = form.get(name)
    return typeof v === "string" ? v : null
}

export async function POST(req: NextRequest): Promise<Response> {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited

    if (!initAdmin()) return errorPage("Server not ready. Please try again.", 503)

    if (!sameOrigin(req)) {
        logger.warn("[mcp-oauth] consent POST refused: cross-origin", {})
        return errorPage("This approval did not come from this site.", 403)
    }

    let form: FormData
    try {
        form = await req.formData()
    } catch {
        return errorPage("The approval form could not be read.")
    }

    const p: AuthorizeParams = {
        clientId: field(form, "client_id") ?? "",
        redirectUri: field(form, "redirect_uri") ?? "",
        responseType: field(form, "response_type"),
        codeChallenge: field(form, "code_challenge"),
        codeChallengeMethod: field(form, "code_challenge_method"),
        state: field(form, "state"),
        scope: field(form, "scope"),
        resources: form.getAll("resource").filter((v): v is string => typeof v === "string"),
    }
    const decision = field(form, "decision")

    const c = await check(req, p, () => errorPage("You are signed out. Start the connection again from the app.", 401))
    if (!c.ok) return c.response

    // The token is checked (and spent) for Allow and Cancel alike.
    const result = await consumeConsentToken(field(form, "consent_token"), bindingOf(p, c))
    if (result !== "ok") {
        logger.warn("[mcp-oauth] consent POST refused: token", { clientId: p.clientId, uid: c.user.uid, result })
        return errorPage("This approval has expired or was already used. Start the connection again from the app.", 403)
    }

    if (decision === "allow") {
        await recordGrant(grantKeyOf(p, c))
        return grant(p, c)
    }

    logger.info("[mcp-oauth] consent cancelled", { clientId: p.clientId, uid: c.user.uid, orgId: c.orgId })
    return redirectWithError(p.redirectUri, c.issuer, "access_denied", p.state)
}
