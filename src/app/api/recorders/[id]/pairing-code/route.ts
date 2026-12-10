import { NextResponse } from "next/server"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { requireFeature } from "@/lib/org/features"
import { checkRateLimit } from "@/lib/rate-limit"
import { adminError, issuePairingCode, readRecorder, requireAdminOfAll } from "@/lib/service-recordings/admin"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { RECORDERS, recorderAuthRef } from "@/lib/service-recordings/store"
import { RECORDER_ID_RE } from "@/lib/service-recordings/tokens"
import type { RecorderAuth } from "@/types/service-recording"

export const dynamic = "force-dynamic"

/**
 * POST /api/recorders/{id}/pairing-code
 *
 * Re-pairing: mints a new one-time code for an existing recorder, puts it back
 * to `pending` and drops its device token, so the old token fails from now on
 * and only the newest code redeems. Admin of every tenant the recorder lists.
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
        const denied = await requireAdminOfAll(ctx.auth.uid, recorder.tenants ?? [])
        if (denied) return denied

        const issued = await db.runTransaction(async (tx) => {
            const authSnap = await tx.get(recorderAuthRef(db, recorderId))
            const recSnap = await tx.get(db.collection(RECORDERS).doc(recorderId))
            if (!recSnap.exists) return null
            const auth = authSnap.exists ? (authSnap.data() as RecorderAuth) : null
            return issuePairingCode(tx, db, recorderId, ctx.auth.uid, auth, { status: "pending", revokedAt: null, revokedBy: null })
        })
        if (!issued) return adminError("not_found", 404)
        return NextResponse.json(
            { recorderId, pairingCode: issued.pairingCode, expiresAt: issued.expiresAt },
            { status: 201, headers: { "cache-control": "no-store" } },
        )
    },
    { role: "admin" },
)
