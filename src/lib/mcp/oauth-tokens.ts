import { getFirestore } from "@/lib/firebase-admin"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import { randomBytes } from "crypto"
import { generateRawToken, hashToken } from "@/lib/mcp/tokens"
import { coerceOrgId } from "@/lib/org/registry"
import { logger } from "@/lib/logger"
import {
    OAUTH_ACCESS_KIND,
    LEGACY_OAUTH_LABEL_PREFIX,
    LEGACY_OAUTH_TOKEN_CUTOFF_MS,
    isLegacyOAuthToken,
    isReservedOAuthLabel,
} from "@/lib/mcp/oauth-legacy"

export { OAUTH_ACCESS_KIND, LEGACY_OAUTH_LABEL_PREFIX, LEGACY_OAUTH_TOKEN_CUTOFF_MS, isLegacyOAuthToken, isReservedOAuthLabel }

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
 * One document is one connection. A refresh replaces its `tokenHash` in place
 * and moves the previous hash to `prevTokenHash`, which verifyBearer still
 * accepts until `prevValidUntil` (60 seconds), so tool calls already in flight
 * with the old token do not fail at every hourly rotation. Revoking the row in
 * the app ends the connection, refresh included.
 *
 * REFRESH TOKEN. `crl_rt_` + 32 random bytes, stored only as sha256 in
 * `mcpOAuthRefreshTokens` (server-only), bound to the client_id, uid, tenant,
 * resource and the access row (its family). 30 days, sliding, and never past
 * 180 days from the original authorization (`familyStartedAt`). Every refresh
 * spends the presented token and issues a new one.
 *   - Presenting a spent token again within REFRESH_REUSE_GRACE_MS, by the same
 *     client, while the connection is live, rotates again (a lost response or
 *     two refreshes in parallel), but only while no token issued from it has
 *     been used yet. Each response's refresh token stays usable; the first one
 *     used afterwards revokes its unused siblings, and presenting one of those
 *     superseded siblings later revokes the family (two holders).
 *   - Presenting a spent token after the grace is treated as theft: every
 *     refresh token of the family and the access row are revoked.
 *
 * LEGACY. See oauth-legacy.ts.
 */

const TOKENS = "mcpTokens"
const REFRESH = "mcpOAuthRefreshTokens"

export const ACCESS_TOKEN_TTL_SEC = 60 * 60
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const REFRESH_TOKEN_PREFIX = "crl_rt_"

/**
 * A refresh family (one connection) can be extended by refreshes for at most
 * this long after the person approved it. After that the client must send the
 * person through /authorize again.
 */
export const REFRESH_FAMILY_MAX_MS = 180 * 24 * 60 * 60 * 1000

/**
 * A spent refresh token presented again this soon after it was spent, by the
 * same client, rotates again instead of revoking the connection. Two real
 * causes: a refresh response lost on the way back (the client retries with the
 * token it still holds), and a client refreshing from two places at once.
 * RFC 9700 (OAuth 2.0 Security BCP, section 4.14.2) allows refresh-token
 * rotation with such a grace interval. After it, reuse revokes the family.
 */
export const REFRESH_REUSE_GRACE_MS = 60 * 1000

/** How many extra rotations one spent token may produce inside the grace. */
export const REFRESH_REUSE_GRACE_MAX = 5

/**
 * After a refresh, the previous access token keeps working this long, so a
 * tool call that started with it is not refused mid-flight.
 */
export const ACCESS_PREDECESSOR_GRACE_MS = 60 * 1000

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

function refreshExpiry(now: number, familyStartMs: number): number {
    return Math.min(now + REFRESH_TOKEN_TTL_MS, familyStartMs + REFRESH_FAMILY_MAX_MS)
}

/** Mint a new connection: one access row and the first refresh token of its family. */
export async function issueOAuthTokens(input: {
    uid: string
    orgId: string
    clientId: string
    resource: string
    scope: string | null
    label: string
    now?: number
}): Promise<IssuedTokens> {
    const db = getFirestore()
    const accessToken = generateRawToken()
    const refreshToken = generateRefreshToken()
    const now = input.now ?? Date.now()
    const refreshExpiresAt = Timestamp.fromMillis(refreshExpiry(now, now))
    const accessRef = db.collection(TOKENS).doc()
    const refreshRef = db.collection(REFRESH).doc(hashToken(refreshToken))
    const batch = db.batch()
    batch.set(accessRef, {
        tokenHash: hashToken(accessToken),
        prevTokenHash: null,
        prevValidUntil: null,
        uid: input.uid,
        label: input.label,
        orgId: input.orgId,
        kind: OAUTH_ACCESS_KIND,
        oauthClientId: input.clientId,
        resource: input.resource,
        scope: input.scope,
        oauthExpiresAt: Timestamp.fromMillis(now + ACCESS_TOKEN_TTL_SEC * 1000),
        // The latest refresh token's expiry: past it, the connection cannot
        // continue (listMcpTokens reports it as expired).
        familyExpiresAt: refreshExpiresAt,
        createdAt: FieldValue.serverTimestamp(),
        lastUsedAt: null,
        revokedAt: null,
    })
    batch.set(refreshRef, {
        accessTokenId: accessRef.id,
        parentId: null,
        clientId: input.clientId,
        uid: input.uid,
        orgId: input.orgId,
        resource: input.resource,
        scope: input.scope,
        familyStartedAt: Timestamp.fromMillis(now),
        createdAt: FieldValue.serverTimestamp(),
        expiresAt: refreshExpiresAt,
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

function ms(v: unknown): number | null {
    return v instanceof Timestamp ? v.toMillis() : null
}

export type RefreshRefusal =
    | "unknown"
    | "client_mismatch"
    | "reused"
    | "revoked"
    | "expired"
    | "family_expired"
    | "resource_mismatch"
    | "connection_removed"
    /** Transaction contention: nothing changed; the client may retry. */
    | "busy"

export type RefreshOutcome =
    | { ok: true; accessToken: string; refreshToken: string; expiresIn: number; scope: string | null; tokenId: string }
    | { ok: false; reason: RefreshRefusal }

/**
 * Spend a refresh token and issue the next pair, in one transaction:
 *   - unknown, wrong client, revoked, expired, past the family's 180 days, or
 *     a `resource` other than the bound one → refused, nothing written;
 *   - spent, presented again within the grace by the same client while the
 *     connection is live and before any child of it was used → rotated again
 *     (see REFRESH_REUSE_GRACE_MS);
 *   - spent otherwise (after the grace, or a child already used), or a
 *     superseded sibling → REUSE: every refresh token of the family and the
 *     access row are revoked;
 *   - the access row was revoked (the person removed the connection), is gone,
 *     or is not an OAuth row → refused, and this refresh token is revoked;
 *   - otherwise this token is marked spent, its unused siblings (extra tokens
 *     a grace rotation issued from the same parent) are revoked, a new token is
 *     written, and the access row gets a new hash and a new hour, keeping the
 *     previous hash valid for ACCESS_PREDECESSOR_GRACE_MS.
 * `now` is injectable for tests; production passes nothing.
 */
export async function rotateRefreshToken(input: {
    refreshToken: string
    clientId: string
    resource: string | null
    now?: number
}): Promise<RefreshOutcome> {
    if (!validRefreshShape(input.refreshToken)) return { ok: false, reason: "unknown" }
    const db = getFirestore()
    const ref = db.collection(REFRESH).doc(hashToken(input.refreshToken))

    let outcome: RefreshOutcome
    try {
        outcome = await db.runTransaction(async (tx): Promise<RefreshOutcome> => {
            const now = input.now ?? Date.now()
            // All reads first: a transaction may not read after it writes.
            const snap = await tx.get(ref)
            if (!snap.exists) return { ok: false, reason: "unknown" }
            const d = snap.data() ?? {}
            if (d.clientId !== input.clientId) return { ok: false, reason: "client_mismatch" }

            const accessTokenId = typeof d.accessTokenId === "string" ? d.accessTokenId : ""
            const accessRef = accessTokenId ? db.collection(TOKENS).doc(accessTokenId) : null
            const access = accessRef ? await tx.get(accessRef) : null
            const a = access?.exists ? (access.data() ?? {}) : null
            const connectionLive = !!a && !a.revokedAt && a.kind === OAUTH_ACCESS_KIND

            // A superseded sibling presented again means two parties each held a
            // token issued from the same parent (one used its copy first):
            // theft, same as reuse. Any other revoked token is just refused.
            const supersededSibling = !!d.revokedAt && d.revokedReason === "superseded_sibling"
            if (d.revokedAt && !supersededSibling) return { ok: false, reason: "revoked" }

            const usedAt = ms(d.usedAt)
            // Grace only while no child of this token has been used. Once one
            // has, the chain moved on, and a second branch from this spent
            // token would be an independent, undetected chain.
            const children =
                usedAt !== null && !supersededSibling
                    ? await tx.get(db.collection(REFRESH).where("parentId", "==", ref.id))
                    : null
            const childUsed = children?.docs.some((c) => !!c.data().usedAt) ?? false
            const inGrace =
                usedAt !== null &&
                !childUsed &&
                now - usedAt <= REFRESH_REUSE_GRACE_MS &&
                connectionLive &&
                (typeof d.graceReissues === "number" ? d.graceReissues : 0) < REFRESH_REUSE_GRACE_MAX

            if (supersededSibling || (usedAt !== null && !inGrace)) {
                const family = accessTokenId
                    ? await tx.get(db.collection(REFRESH).where("accessTokenId", "==", accessTokenId))
                    : null
                const revokedAt = Timestamp.fromMillis(now)
                for (const doc of family?.docs ?? []) {
                    if (!doc.data().revokedAt) tx.update(doc.ref, { revokedAt, revokedReason: "refresh_token_reuse" })
                }
                if (!family?.docs.some((x) => x.ref.path === ref.path) && !d.revokedAt) {
                    tx.update(ref, { revokedAt, revokedReason: "refresh_token_reuse" })
                }
                if (accessRef && a && !a.revokedAt) {
                    tx.update(accessRef, { revokedAt, revokedReason: "refresh_token_reuse" })
                }
                return { ok: false, reason: "reused" }
            }

            const expiresAt = ms(d.expiresAt) ?? 0
            if (now >= expiresAt) return { ok: false, reason: "expired" }
            const familyStart = ms(d.familyStartedAt)
            if (familyStart === null || now >= familyStart + REFRESH_FAMILY_MAX_MS) return { ok: false, reason: "family_expired" }
            if (input.resource !== null && input.resource !== d.resource) return { ok: false, reason: "resource_mismatch" }

            if (!accessRef || !a || !connectionLive) {
                tx.update(ref, { revokedAt: Timestamp.fromMillis(now), revokedReason: "connection_removed" })
                return { ok: false, reason: "connection_removed" }
            }

            // Unused siblings: tokens a grace rotation issued from the same parent.
            const parentId = typeof d.parentId === "string" && d.parentId ? d.parentId : null
            const siblings =
                usedAt === null && parentId ? await tx.get(db.collection(REFRESH).where("parentId", "==", parentId)) : null

            const accessToken = generateRawToken()
            const refreshToken = generateRefreshToken()
            const nextRef = db.collection(REFRESH).doc(hashToken(refreshToken))
            const nextExpiresAt = Timestamp.fromMillis(refreshExpiry(now, familyStart))

            if (usedAt === null) {
                tx.update(ref, { usedAt: Timestamp.fromMillis(now), replacedBy: nextRef.id })
                for (const s of siblings?.docs ?? []) {
                    const sd = s.data()
                    if (s.ref.path !== ref.path && !sd.usedAt && !sd.revokedAt) {
                        tx.update(s.ref, { revokedAt: Timestamp.fromMillis(now), revokedReason: "superseded_sibling" })
                    }
                }
            } else {
                // Grace: usedAt stays where it was, so the window does not slide.
                tx.update(ref, { graceReissues: FieldValue.increment(1) })
            }
            tx.set(nextRef, {
                accessTokenId,
                parentId: ref.id,
                clientId: d.clientId,
                uid: d.uid,
                orgId: d.orgId,
                resource: d.resource ?? null,
                scope: d.scope ?? null,
                familyStartedAt: Timestamp.fromMillis(familyStart),
                createdAt: FieldValue.serverTimestamp(),
                expiresAt: nextExpiresAt,
                usedAt: null,
                revokedAt: null,
            })
            tx.update(accessRef, {
                tokenHash: hashToken(accessToken),
                prevTokenHash: typeof a.tokenHash === "string" ? a.tokenHash : null,
                // Never past the old token's own hour: a refresh must not
                // revive an access token that had already expired.
                prevValidUntil: Timestamp.fromMillis(
                    Math.min(now + ACCESS_PREDECESSOR_GRACE_MS, ms(a.oauthExpiresAt) ?? now),
                ),
                oauthExpiresAt: Timestamp.fromMillis(now + ACCESS_TOKEN_TTL_SEC * 1000),
                familyExpiresAt: nextExpiresAt,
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
    } catch (e) {
        // Firestore gives up on a transaction that keeps colliding (ABORTED,
        // gRPC code 10). Nothing was written; the client can retry.
        const code = (e as { code?: unknown })?.code
        if (code === 10 || code === "aborted" || /contention|aborted/i.test(String((e as Error)?.message ?? ""))) {
            logger.warn("[mcp-oauth] refresh busy: transaction contention", { clientId: input.clientId })
            return { ok: false, reason: "busy" }
        }
        throw e
    }

    if (!outcome.ok && outcome.reason === "reused") {
        logger.warn("[mcp-oauth] refresh token reused after the grace: family revoked", { clientId: input.clientId })
    }
    return outcome
}

// ── Presentation (called from verifyBearer) ─────────────────────────────────

type TokenDoc = Record<string, unknown>

/**
 * The OAuth row whose PREVIOUS access token this is, while that token is
 * still inside ACCESS_PREDECESSOR_GRACE_MS. verifyBearer asks this only after
 * the ordinary `tokenHash` lookup found nothing; it returns null for anything
 * that is not a live kind-"oauth" predecessor, so every other kind's miss
 * still ends in the same 401.
 */
export async function findOAuthPredecessor(
    db: FirebaseFirestore.Firestore,
    tokenHash: string,
): Promise<FirebaseFirestore.QueryDocumentSnapshot | null> {
    const snap = await db.collection(TOKENS).where("prevTokenHash", "==", tokenHash).limit(1).get()
    if (snap.empty) return null
    const doc = snap.docs[0]
    const d = doc.data()
    if (d.kind !== OAUTH_ACCESS_KIND) return null
    const until = ms(d.prevValidUntil)
    if (until === null || Date.now() >= until) return null
    return doc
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
