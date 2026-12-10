import { NextResponse } from "next/server"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { requireFeature } from "@/lib/org/features"
import { checkRateLimit } from "@/lib/rate-limit"
import { adminError, readRecorder, requireAdminOfAny } from "@/lib/service-recordings/admin"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { RECORDERS, nowIso, recorderAuthRef } from "@/lib/service-recordings/store"
import { RECORDER_ID_RE } from "@/lib/service-recordings/tokens"
import type { RecorderAuth } from "@/types/service-recording"

export const dynamic = "force-dynamic"

/**
 * POST /api/recorders/{id}/revoke
 *
 * Sets the recorder `revoked`, drops its device token hash and voids any
 * outstanding pairing code: every device call fails from then on. Cutting a
 * device off is the safe direction, so an admin of ANY tenant the recorder
 * records for may do it. Pairing again (pairing-code) needs admin of all.
 */
export const POST = createApiHandler<{ id: string }>(
    async (ctx) => {
        const off = await requireFeature(ctx.auth.orgId, FEATURE)
        if (off) return off
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited

        const recorderId = ctx.params?.id ?? ""
        if (!RECORDER_ID_RE.test(recorderId)) return adminError("not_found", 404)
        if (!initAdmin()) return adminError("server_not_ready", 503)
        const db = getFirestore()
        const recorder = await readRecorder(db, recorderId)
        if (!recorder) return adminError("not_found", 404)
        const denied = await requireAdminOfAny(ctx.auth.uid, recorder.tenants ?? [])
        if (denied) return denied

        const revokedAt = nowIso()
        await db.runTransaction(async (tx) => {
            const authRef = recorderAuthRef(db, recorderId)
            const authSnap = await tx.get(authRef)
            const auth = authSnap.exists ? (authSnap.data() as RecorderAuth) : null
            const next: RecorderAuth = { tokenHash: null, tokenIssuedAt: null, pairGeneration: (auth?.pairGeneration ?? 0) + 1 }
            tx.set(authRef, next)
            tx.set(db.collection(RECORDERS).doc(recorderId), { status: "revoked", revokedAt, revokedBy: ctx.auth.uid }, { merge: true })
        })
        return NextResponse.json({ recorderId, status: "revoked", revokedAt }, { headers: { "cache-control": "no-store" } })
    },
    { role: "admin" },
)
