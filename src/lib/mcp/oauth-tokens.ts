import { getFirestore } from "@/lib/firebase-admin"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import { randomBytes } from "crypto"
import { generateRawToken, hashToken } from "@/lib/mcp/tokens"
import { coerceOrgId } from "@/lib/org/registry"
import { logger } from "@/lib/logger"

/**
 * OAuth access and refresh tokens for the MCP server.
 *
 * ACCESS TOKEN. An ordinary `crl_live_` bearer in `mcpTokens` (so every route
 * that takes an MCP bearer keeps working), marked `kind: "oauth"`, with:
 *   - `oauthExpiresAt`: one hour after issue or after the last refresh. Kept
 *     apart from `ttlExpiresAt` on purpose: verifyBearer's generic TTL check
 *     and the minted-child cascade read `ttlExpiresAt`, and neither should
 *     change for this kind (a minted child of a connection dies when the
 *     connection is revoked, not every time its hour lapses);
 *   - `orgId` and `resource` (RFC 8707): the tenant and the MCP resource the
 *     code was approved for. verifyBearer refuses the token on any other
 *     tenant's address.
 * One document is one connection. A refresh replaces its `tokenHash` and
 * `oauthExpiresAt` in place, so the person's list of connections shows one
 * row per connection, the previous access token stops working at once, and
 * revoking that row in the app also ends the refresh family (a refresh finds
 * the row revoked and is refused).
 *
 * REFRESH TOKEN. `crl_rt_` + 32 random bytes, stored only as sha256 in
 * `mcpOAuthRefreshTokens` (server-only), bound to the client_id, uid, tenant,
 * resource and the access row (its family). 30 days, sliding: every refresh
 * spends the presented token and issues a new one with a fresh 30 days.
 * Presenting a SPENT refresh token again is treated as theft: the whole family
 * is revoked (every refresh token in it, and the access row).
 *
 * LEGACY. OAuth tokens minted before this change are kind-less `crl_live_`
 * rows whose label starts "Claude OAuth — " and that never expire. They keep
 * working until LEGACY_OAUTH_TOKEN_CUTOFF_MS and are refused after it.
 */

const TOKENS = "mcpTokens"
const REFRESH = "mcpOAuthRefreshTokens"

export const OAUTH_ACCESS_KIND = "oauth"
export const ACCESS_TOKEN_TTL_SEC = 60 * 60
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REFRESH_TOKEN_PREFIX = "crl_rt_"

/** The label every OAuth token minted before this change carries. */
export const LEGACY_OAUTH_LABEL_PREFIX = "Claude OAuth — "

/**
 * OAuth access tokens minted before access tokens expired have no expiry.
 * They are honoured until this instant (2026-12-31T00:00:00Z, about 30 days
 * after the change shipped) so that no connection breaks on deploy, and are
 * refused from then on; the client then reconnects and receives an expiring
 * token with a refresh token. Only that legacy kind is affected (see
 * isLegacyOAuthToken). Remove this constant and the legacy branch after the
 * cutoff has passed.
 */
export const LEGACY_OAUTH_TOKEN_CUTOFF_MS = Date.UTC(2026, 11, 31, 0, 0, 0)

/** This tenant's MCP resource, exactly as the protected-resource metadata publishes it. */
export function mcpResourceFor(issuer: string): string {
    return `${issuer}/api/mcp`
}

/**
 * The connection's label in the person's list of tokens. The client's name is
 * self-reported (open registration), so it is quoted and marked as such and
 * never stands as the subject: the label cannot read as "Claude" for a client
 * that merely calls itself Claude. The callback host is where the codes went,
 * which is a fact.
 */
export function oauthTokenLabel(clientName: string | null, redirectUri: string): string {
    let host = "unknown callback"
    try {
        host = new URL(redirectUri).host || host
    } catch {
        // keep the fallback
    }
    const name = clientName?.trim() ? clientName.trim().slice(0, 40) : "no name given"
    return `OAuth app "${name}" (self-reported name) via ${host}`
}

export interface IssuedTokens {
    accessToken: string
    refreshToken: string
    expiresIn: number
    tokenId: string
}

function generateRefreshToken(): string {
    return REFRESH_TOKEN_PREFIX + randomBytes(32).toString("hex")
}

/** Mint a new connection: one access row and the first refresh token of its family. */
export async function issueOAuthTokens(input: {
    uid: string
    orgId: string
    clientId: string
    resource: string
    scope: string | null
    label: string
}): Promise<IssuedTokens> {
    const db = getFirestore()
    const accessToken = generateRawToken()
    const refreshToken = generateRefreshToken()
    const now = Date.now()
    const accessRef = db.collection(TOKENS).doc()
    const refreshRef = db.collection(REFRESH).doc(hashToken(refreshToken))
    const batch = db.batch()
    batch.set(accessRef, {
        tokenHash: hashToken(accessToken),
        uid: input.uid,
        label: input.label,
        orgId: input.orgId,
        kind: OAUTH_ACCESS_KIND,
        oauthClientId: input.clientId,
        resource: input.resource,
        scope: input.scope,
        oauthExpiresAt: Timestamp.fromMillis(now + ACCESS_TOKEN_TTL_SEC * 1000),
        createdAt: FieldValue.serverTimestamp(),
        lastUsedAt: null,
        revokedAt: null,
    })
    batch.set(refreshRef, {
        accessTokenId: accessRef.id,
        clientId: input.clientId,
        uid: input.uid,
        orgId: input.orgId,
        resource: input.resource,
        scope: input.scope,
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: Timestamp.fromMillis(now + REFRESH_TOKEN_TTL_MS),
        usedAt: null,
        revokedAt: null,
    })
    await batch.commit()
    logger.info("[mcp-oauth] connection issued", { tokenId: accessRef.id, uid: input.uid, orgId: input.orgId })
    return { accessToken, refreshToken, expiresIn: ACCESS_TOKEN_TTL_SEC, tokenId: accessRef.id }
}

/** Who a refresh token belongs to, for the membership re-check before rotation. Not authoritative. */
export async function peekRefreshToken(raw: string): Promise<{ uid: string; orgId: string } | null> {
    if (!validRefreshShape(raw)) return null
    const snap = await getFirestore().collection(REFRESH).doc(hashToken(raw)).get()
    if (!snap.exists) return null
    const d = snap.data() ?? {}
    if (typeof d.uid !== "string" || typeof d.orgId !== "string") return null
    return { uid: d.uid, orgId: d.orgId }
}

function validRefreshShape(raw: unknown): raw is string {
    return typeof raw === "string" && raw.startsWith(REFRESH_TOKEN_PREFIX) && raw.length <= 200
}

export type RefreshRefusal =
    | "unknown"
    | "client_mismatch"
    | "reused"
    | "revoked"
    | "expired"
    | "resource_mismatch"
    | "connection_removed"

export type RefreshOutcome =
    | { ok: true; accessToken: string; refreshToken: string; expiresIn: number; scope: string | null; tokenId: string }
    | { ok: false; reason: RefreshRefusal }

/**
 * Spend a refresh token and issue the next pair, in one transaction:
 *   - unknown, wrong client, expired, or a `resource` other than the bound one
 *     → refused, nothing written;
 *   - already spent → REUSE: every refresh token of the family and the access
 *     row are revoked;
 *   - the access row was revoked (the person removed the connection) or is
 *     gone → refused, and this refresh token is revoked;
 *   - otherwise this token is marked spent, a new one (fresh 30 days) is
 *     written, and the access row gets a new hash and a new hour.
 * Two concurrent refreshes with one token: Firestore serialises them, the
 * second sees the token spent, and the family is revoked.
 */
export async function rotateRefreshToken(input: {
    refreshToken: string
    clientId: string
    resource: string | null
}): Promise<RefreshOutcome> {
    if (!validRefreshShape(input.refreshToken)) return { ok: false, reason: "unknown" }
    const db = getFirestore()
    const ref = db.collection(REFRESH).doc(hashToken(input.refreshToken))

    const outcome = await db.runTransaction(async (tx): Promise<RefreshOutcome> => {
        const snap = await tx.get(ref)
        if (!snap.exists) return { ok: false, reason: "unknown" }
        const d = snap.data() ?? {}
        if (d.clientId !== input.clientId) return { ok: false, reason: "client_mismatch" }

        const accessTokenId = typeof d.accessTokenId === "string" ? d.accessTokenId : ""
        const accessRef = accessTokenId ? db.collection(TOKENS).doc(accessTokenId) : null

        if (d.usedAt) {
            // Reads first (a transaction may not read after writing).
            const family = accessTokenId
                ? await tx.get(db.collection(REFRESH).where("accessTokenId", "==", accessTokenId))
                : null
            const access = accessRef ? await tx.get(accessRef) : null
            const revokedAt = FieldValue.serverTimestamp()
            for (const doc of family?.docs ?? []) {
                if (!doc.data().revokedAt) tx.update(doc.ref, { revokedAt, revokedReason: "refresh_token_reuse" })
            }
            if (!family?.docs.some((x) => x.ref.path === ref.path) && !d.revokedAt) {
                tx.update(ref, { revokedAt, revokedReason: "refresh_token_reuse" })
            }
            if (accessRef && access?.exists && !access.data()?.revokedAt) {
                tx.update(accessRef, { revokedAt, revokedReason: "refresh_token_reuse" })
            }
            return { ok: false, reason: "reused" }
        }
        if (d.revokedAt) return { ok: false, reason: "revoked" }
        const expiresAt = d.expiresAt instanceof Timestamp ? d.expiresAt.toMillis() : 0
        if (Date.now() >= expiresAt) return { ok: false, reason: "expired" }
        if (input.resource !== null && input.resource !== d.resource) return { ok: false, reason: "resource_mismatch" }

        const access = accessRef ? await tx.get(accessRef) : null
        if (!accessRef || !access?.exists || access.data()?.revokedAt || access.data()?.kind !== OAUTH_ACCESS_KIND) {
            tx.update(ref, { revokedAt: FieldValue.serverTimestamp(), revokedReason: "connection_removed" })
            return { ok: false, reason: "connection_removed" }
        }

        const accessToken = generateRawToken()
        const refreshToken = generateRefreshToken()
        const now = Date.now()
        const nextRef = db.collection(REFRESH).doc(hashToken(refreshToken))
        tx.update(ref, { usedAt: FieldValue.serverTimestamp(), replacedBy: nextRef.id })
        tx.set(nextRef, {
            accessTokenId,
            clientId: d.clientId,
            uid: d.uid,
            orgId: d.orgId,
            resource: d.resource ?? null,
            scope: d.scope ?? null,
            createdAt: FieldValue.serverTimestamp(),
            expiresAt: Timestamp.fromMillis(now + REFRESH_TOKEN_TTL_MS),
            usedAt: null,
            revokedAt: null,
        })
        tx.update(accessRef, {
            tokenHash: hashToken(accessToken),
            oauthExpiresAt: Timestamp.fromMillis(now + ACCESS_TOKEN_TTL_SEC * 1000),
            refreshedAt: FieldValue.serverTimestamp(),
        })
        return {
            ok: true,
            accessToken,
            refreshToken,
            expiresIn: ACCESS_TOKEN_TTL_SEC,
            scope: typeof d.scope === "string" ? d.scope : null,
            tokenId: accessTokenId,
        }
    })

    if (!outcome.ok && outcome.reason === "reused") {
        logger.warn("[mcp-oauth] refresh token reused: family revoked", { clientId: input.clientId })
    }
    return outcome
}

// ── Presentation (called from verifyBearer) ─────────────────────────────────

type TokenDoc = Record<string, unknown>

/**
 * An OAuth access token minted before this change: a kind-less `crl_live_` row
 * carrying the label the old token endpoint always wrote, no parent and no TTL.
 */
export function isLegacyOAuthToken(data: TokenDoc, raw: string): boolean {
    return (
        (data.kind === undefined || data.kind === null || data.kind === "") &&
        raw.startsWith("crl_live_") &&
        typeof data.label === "string" &&
        data.label.startsWith(LEGACY_OAUTH_LABEL_PREFIX) &&
        !data.parentTokenId &&
        data.ttlExpiresAt === undefined
    )
}

/** Only these two kinds get the OAuth checks; verifyBearer skips them for everything else. */
export function isOAuthBearerDoc(data: TokenDoc, raw: string): boolean {
    return data.kind === OAUTH_ACCESS_KIND || isLegacyOAuthToken(data, raw)
}

/**
 * Why an OAuth bearer must be refused on this request, or null when it may
 * pass. Call only when isOAuthBearerDoc is true.
 */
export async function oauthBearerRefusal(req: Request, data: TokenDoc, raw: string): Promise<string | null> {
    if (data.kind !== OAUTH_ACCESS_KIND) {
        return isLegacyOAuthToken(data, raw) && Date.now() >= LEGACY_OAUTH_TOKEN_CUTOFF_MS ? "legacy_cutoff" : null
    }
    const exp = data.oauthExpiresAt instanceof Timestamp ? data.oauthExpiresAt.toMillis() : 0
    if (Date.now() >= exp) return "expired"

    // Bound to the tenant it was approved on. x-org-id is set by the proxy on
    // every request (it overwrites any client copy).
    const rawOrg = req.headers.get("x-org-id")
    if (rawOrg === null) return "no_tenant"
    if (typeof data.orgId !== "string" || coerceOrgId(rawOrg) !== data.orgId) return "wrong_tenant"

    // ...and to that tenant's MCP resource: the request must arrive on the
    // origin the resource names (the path may be any of the tenant's MCP
    // surfaces and bearer routes, as for every other tenant token).
    if (typeof data.resource !== "string") return "no_resource"
    const { mcpPublicOrigin } = await import("@/lib/mcp/public-origin")
    let resourceOrigin: string
    let requestOrigin: string
    try {
        resourceOrigin = new URL(data.resource).origin
        requestOrigin = new URL(await mcpPublicOrigin(req)).origin
    } catch {
        return "no_resource"
    }
    if (resourceOrigin !== requestOrigin) return "wrong_resource"
    return null
}
