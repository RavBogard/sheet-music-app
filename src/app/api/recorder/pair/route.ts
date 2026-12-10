import type { NextRequest } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { hasFeature } from "@/lib/org/features"
import { checkRateLimit, checkUserRateLimit } from "@/lib/rate-limit"
import { FEATURE, deviceError, deviceJson, readCappedJson } from "@/lib/service-recordings/device-auth"
import { PAIRING_CODES, RECORDERS, nowIso, recorderAuthRef } from "@/lib/service-recordings/store"
import {
    deviceTokenHash,
    newDeviceToken,
    normalizePairingCode,
    pairingCodeId,
    pairingCodePrefix,
} from "@/lib/service-recordings/tokens"
import type { Recorder, RecorderAuth, RecorderPairingCode } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 2 * 1024

/**
 * POST /api/recorder/pair {code}
 *
 * No session. Redeems a one-time pairing code (single use, 15 minutes, only
 * the newest code for the recorder), mints a random 32-byte device token,
 * stores only its SHA-256, sets the recorder `active` and returns the token
 * once. Rate limited per IP and per code prefix. A code that does not exist,
 * was replaced or was revoked answers `invalid_code`; only the holder of a real
 * code learns that it was used or expired.
 */
export async function POST(req: NextRequest) {
    const limited = await checkRateLimit(req, "recorderPair")
    if (limited) return limited

    const read = await readCappedJson(req, MAX_BODY)
    if (read instanceof Response) return read
    const body = read.data as Record<string, unknown> | null
    const code = normalizePairingCode(body && typeof body === "object" ? body.code : null)
    if (!code) return deviceError("invalid_code", 400)

    const perPrefix = await checkUserRateLimit(`pair:${pairingCodePrefix(code)}`, "recorderPair")
    if (perPrefix) return deviceError("rate_limited", 429)

    if (!initAdmin()) return deviceError("server_not_ready", 503)
    const db = getFirestore()
    const codeRef = db.collection(PAIRING_CODES).doc(pairingCodeId(code))

    // Feature check first, outside the transaction (it reads org config).
    const peek = await codeRef.get()
    const peekRec = peek.exists ? (peek.data() as RecorderPairingCode).recorderId : null
    if (!peekRec) return deviceError("invalid_code", 404)
    const recPeek = await db.collection(RECORDERS).doc(peekRec).get()
    const tenants = recPeek.exists ? ((recPeek.data() as Recorder).tenants ?? []) : []
    for (const t of tenants) {
        if (!(await hasFeature(t, FEATURE))) return deviceError("feature_off", 404)
    }

    const pairedAt = nowIso()
    const outcome = await db.runTransaction(async (tx) => {
        const codeSnap = await tx.get(codeRef)
        if (!codeSnap.exists) return { ok: false, error: "invalid_code", status: 404 } as const
        const c = codeSnap.data() as RecorderPairingCode
        const recRef = db.collection(RECORDERS).doc(c.recorderId)
        const authRef = recorderAuthRef(db, c.recorderId)
        const recSnap = await tx.get(recRef)
        const authSnap = await tx.get(authRef)
        const auth = authSnap.exists ? (authSnap.data() as RecorderAuth) : null
        if (c.used) return { ok: false, error: "code_used", status: 410 } as const
        if (Date.now() > c.expiresAt) return { ok: false, error: "code_expired", status: 410 } as const
        const rec = recSnap.exists ? (recSnap.data() as Recorder) : null
        // A newer code, a revoke or a recorder that is no longer pending voids this one.
        if (!rec || !auth || auth.pairGeneration !== c.pairGeneration || rec.status !== "pending") {
            return { ok: false, error: "invalid_code", status: 404 } as const
        }
        const token = newDeviceToken(c.recorderId)
        tx.update(codeRef, { used: true, usedAt: pairedAt })
        const nextAuth: RecorderAuth = { tokenHash: deviceTokenHash(token), tokenIssuedAt: pairedAt, pairGeneration: auth.pairGeneration }
        tx.set(authRef, nextAuth)
        tx.update(recRef, { status: "active", pairedAt })
        return { ok: true, token, recorderId: c.recorderId, rec } as const
    })

    if (!outcome.ok) return deviceError(outcome.error, outcome.status)
    logger.info("[recorder] paired", { recorderId: outcome.recorderId })
    return deviceJson({
        recorderId: outcome.recorderId,
        token: outcome.token,
        name: outcome.rec.name,
        site: outcome.rec.site,
        tenants: outcome.rec.tenants,
    })
}
