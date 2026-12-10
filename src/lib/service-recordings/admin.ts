import "server-only"

import type { Firestore, Transaction } from "firebase-admin/firestore"
import { NextResponse } from "next/server"

import { getTenantAccess, hasTenantRole } from "@/lib/org/access"
import { hasFeature } from "@/lib/org/features"
import { isValidOrgId } from "@/lib/org/org-id"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { PAIRING_CODES, RECORDERS, nowIso, recorderAuthRef } from "@/lib/service-recordings/store"
import { PAIRING_CODE_TTL_MS, newPairingCode, normalizePairingCode, pairingCodeId } from "@/lib/service-recordings/tokens"
import type { Recorder, RecorderAuth, RecorderPairingCode } from "@/types/service-recording"

/**
 * Service recording: the admin side (create a recorder, mint a pairing code,
 * revoke). A recorder spans tenants, so these check the caller in EVERY tenant
 * the recorder lists, not only the host tenant the session is for.
 */

export function adminError(code: string, status: number, extra?: Record<string, unknown>): NextResponse {
    return NextResponse.json({ error: code, ...extra }, { status, headers: { "cache-control": "no-store" } })
}

/** null when `uid` is admin (or platform owner) in every tenant and the feature is on for each. */
export async function requireAdminOfAll(uid: string, tenants: string[]): Promise<NextResponse | null> {
    for (const t of tenants) {
        if (!isValidOrgId(t)) return adminError("invalid_tenant", 400, { tenant: t })
    }
    for (const t of tenants) {
        if (!(await hasFeature(t, FEATURE))) return adminError("feature_off", 404, { feature: FEATURE, tenant: t })
        const access = await getTenantAccess(uid, t)
        if (!hasTenantRole(access, "admin")) return adminError("forbidden_tenant", 403, { tenant: t })
    }
    return null
}

/** null when `uid` is admin (or platform owner) in at least one of the tenants. */
export async function requireAdminOfAny(uid: string, tenants: string[]): Promise<NextResponse | null> {
    for (const t of tenants) {
        if (!isValidOrgId(t)) continue
        if (hasTenantRole(await getTenantAccess(uid, t), "admin")) return null
    }
    return adminError("forbidden_tenant", 403)
}

export interface IssuedCode {
    pairingCode: string
    expiresAt: number
}

/**
 * Inside a transaction that has already read `auth` (or knows there is none):
 * puts the recorder back to `pending`, drops its device token (so the old
 * token stops working at once), bumps the pairing generation (so any older
 * code stops redeeming) and stores the new code's hash. The code itself is
 * returned once and never stored.
 */
export function issuePairingCode(
    tx: Transaction,
    db: Firestore,
    recorderId: string,
    uid: string,
    auth: RecorderAuth | null,
    recorderPatch: Partial<Recorder> | null,
): IssuedCode {
    const pairingCode = newPairingCode()
    const normalized = normalizePairingCode(pairingCode)!
    const expiresAt = Date.now() + PAIRING_CODE_TTL_MS
    const pairGeneration = (auth?.pairGeneration ?? 0) + 1
    const code: RecorderPairingCode = {
        recorderId,
        pairGeneration,
        createdAt: nowIso(),
        createdBy: uid,
        expiresAt,
        used: false,
    }
    tx.set(db.collection(PAIRING_CODES).doc(pairingCodeId(normalized)), code)
    const nextAuth: RecorderAuth = { tokenHash: null, tokenIssuedAt: null, pairGeneration }
    tx.set(recorderAuthRef(db, recorderId), nextAuth)
    if (recorderPatch) tx.set(db.collection(RECORDERS).doc(recorderId), recorderPatch, { merge: true })
    return { pairingCode, expiresAt }
}

export async function readRecorder(db: Firestore, recorderId: string): Promise<Recorder | null> {
    const snap = await db.collection(RECORDERS).doc(recorderId).get()
    return snap.exists ? ({ ...(snap.data() as Recorder), id: recorderId }) : null
}
