import { getFirestore } from "@/lib/firebase-admin"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import { randomBytes, createHash, timingSafeEqual } from "crypto"

/**
 * One-time approval tokens for the MCP OAuth consent page.
 *
 * When /authorize shows a consent page (no remembered grant for this person,
 * client and callback), the page carries one of these. The POST that mints
 * the code must present it. A token is:
 *
 *   - BOUND to the signed-in uid, the address's tenant, and the exact
 *     client_id, redirect_uri, code_challenge, state, scope and resource being approved
 *     (stored as one sha256 digest, compared in constant time);
 *   - SHORT-LIVED (10 minutes, like an auth code);
 *   - SINGLE-USE: consumed in a transaction and deleted whatever the outcome,
 *     so a mismatch burns it too.
 *
 * Same pattern as the auth-code store in oauth.ts: random value, only its hash
 * persisted, Admin SDK only (`mcpOAuthConsents` is server-only in
 * firestore.rules). No new secret is introduced.
 */

const CONSENTS = "mcpOAuthConsents"

export const CONSENT_TTL_MS = 10 * 60 * 1000

export interface ConsentBinding {
    uid: string
    orgId: string
    clientId: string
    redirectUri: string
    codeChallenge: string
    state: string | null
    scope: string | null
    /** RFC 8707 resource as the client sent it (null when it sent none). */
    resource: string | null
}

function sha256Hex(value: string): string {
    return createHash("sha256").update(value).digest("hex")
}

/** One digest over every bound field, in a fixed order, unambiguous (JSON). */
export function bindingDigest(b: ConsentBinding): string {
    return sha256Hex(
        JSON.stringify([
            "mcp-oauth-consent-v2",
            b.uid,
            b.orgId,
            b.clientId,
            b.redirectUri,
            b.codeChallenge,
            b.state ?? null,
            b.scope ?? null,
            b.resource ?? null,
        ]),
    )
}

function digestsEqual(a: string, b: string): boolean {
    const x = Buffer.from(a)
    const y = Buffer.from(b)
    if (x.length !== y.length) return false
    return timingSafeEqual(x, y)
}

/** Mint a consent token. Returns the raw token; only its hash is stored. */
export async function createConsentToken(binding: ConsentBinding): Promise<string> {
    const token = randomBytes(32).toString("base64url")
    await getFirestore()
        .collection(CONSENTS)
        .doc(sha256Hex(token))
        .set({
            binding: bindingDigest(binding),
            uid: binding.uid,
            clientId: binding.clientId,
            createdAt: FieldValue.serverTimestamp(),
            expiresAt: Timestamp.fromMillis(Date.now() + CONSENT_TTL_MS),
        })
    return token
}

export type ConsentCheck = "ok" | "missing" | "unknown" | "expired" | "mismatch"

/**
 * Consume a consent token against what the POST is approving. The record is
 * deleted in the same transaction it is read in, before any comparison, so it
 * can be used at most once even under concurrent POSTs.
 */
export async function consumeConsentToken(token: string | null | undefined, expected: ConsentBinding): Promise<ConsentCheck> {
    if (typeof token !== "string" || !token || token.length > 200) return "missing"
    const db = getFirestore()
    const ref = db.collection(CONSENTS).doc(sha256Hex(token))
    const data = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        if (!snap.exists) return null
        tx.delete(ref)
        return snap.data() ?? {}
    })
    if (!data) return "unknown"
    const expiresAt = data.expiresAt instanceof Timestamp ? data.expiresAt.toMillis() : 0
    if (Date.now() > expiresAt) return "expired"
    const stored = typeof data.binding === "string" ? data.binding : ""
    if (!digestsEqual(stored, bindingDigest(expected))) return "mismatch"
    return "ok"
}
