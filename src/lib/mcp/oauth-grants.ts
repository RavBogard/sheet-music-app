import { getFirestore } from "@/lib/firebase-admin"
import { FieldValue } from "firebase-admin/firestore"
import { createHash } from "crypto"

/**
 * Remembered OAuth consent: "this person pressed Allow for this client and this
 * callback, on this tenant".
 *
 * /authorize approves without asking ONLY when a grant exists for the exact
 * (uid, tenant, client_id, redirect_uri). Registration is open, so a link an
 * attacker starts in their own Claude account carries the client_id registered
 * for THEIR connector. Unless this person once pressed Allow for that same
 * client_id, it reaches the consent page, even though its callback is Claude's.
 *
 * A grant is written only by the consent page's POST after Allow, which has
 * already spent a one-time consent token bound to these same values. It is
 * also what lets /authorize send an error back to the client's redirect_uri
 * instead of showing it here (a malformed request from an unapproved client
 * never redirects anywhere).
 *
 * Server-only (`mcpOAuthGrants` is closed to clients in firestore.rules).
 * Grants carry no secret and do not expire; a grant is keyed by a digest of
 * its four fields, so no field can be swapped for another person's.
 */

const GRANTS = "mcpOAuthGrants"

export interface GrantKey {
    uid: string
    orgId: string
    clientId: string
    redirectUri: string
}

export function grantDocId(k: GrantKey): string {
    return createHash("sha256")
        .update(JSON.stringify(["mcp-oauth-grant-v1", k.uid, k.orgId, k.clientId, k.redirectUri]))
        .digest("hex")
}

/** True only when this exact (uid, tenant, client_id, redirect_uri) was approved. */
export async function hasGrant(k: GrantKey): Promise<boolean> {
    if (!k.uid || !k.orgId || !k.clientId || !k.redirectUri) return false
    const snap = await getFirestore().collection(GRANTS).doc(grantDocId(k)).get()
    if (!snap.exists) return false
    const d = snap.data() ?? {}
    // The id is a digest of these fields; compare them anyway.
    return d.uid === k.uid && d.orgId === k.orgId && d.clientId === k.clientId && d.redirectUri === k.redirectUri
}

/** Record that this person pressed Allow. Idempotent; refreshes grantedAt. */
export async function recordGrant(k: GrantKey): Promise<void> {
    await getFirestore().collection(GRANTS).doc(grantDocId(k)).set({
        uid: k.uid,
        orgId: k.orgId,
        clientId: k.clientId,
        redirectUri: k.redirectUri,
        grantedAt: FieldValue.serverTimestamp(),
    })
}
