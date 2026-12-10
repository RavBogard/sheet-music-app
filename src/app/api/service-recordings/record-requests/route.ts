import { NextResponse } from "next/server"
import { z } from "zod"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { checkRateLimit } from "@/lib/rate-limit"
import { adminError } from "@/lib/service-recordings/admin"
import { RecordingNameSchema, checkAccess, createRecordRequest } from "@/lib/service-recordings/ops"
import { opError } from "@/lib/service-recordings/op-response"
import { RECORD_REQUEST_KINDS } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const Body = z
    .object({
        recorderId: z.string().max(64),
        action: z.enum(RECORD_REQUEST_KINDS),
        setlistId: z.string().max(128).optional(),
        name: RecordingNameSchema.optional(),
    })
    .strict()

/**
 * POST /api/service-recordings/record-requests {recorderId, action: start|stop, setlistId?, name?}
 *
 * The Record button. Leaves a start or stop request that the recorder picks up
 * on its next config poll; it expires after 2 minutes, so a request nobody
 * collected never starts a recording later. Band leader or higher of the host
 * tenant; the recorder must be active and list that tenant; a setlist must be
 * that tenant's. One open request of each kind per recorder.
 */
export const POST = createApiHandler<unknown, typeof Body>(
    async (ctx) => {
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited
        if (!initAdmin()) return adminError("server_not_ready", 503)
        const db = getFirestore()
        const org = ctx.auth.orgId
        const denied = await checkAccess(db, ctx.auth.uid, org, "leader")
        if (denied) return opError(denied)

        const b = ctx.body!
        const out = await createRecordRequest(db, {
            org,
            uid: ctx.auth.uid,
            recorderId: b.recorderId,
            kind: b.action,
            ...(b.setlistId !== undefined ? { setlistId: b.setlistId } : {}),
            ...(b.name !== undefined ? { name: b.name } : {}),
            via: "app",
            now: Date.now(),
        })
        if (!out.ok) return opError(out)
        return NextResponse.json({ request: out.request }, { status: 201, headers: { "cache-control": "no-store" } })
    },
    { role: "band_leader", schema: Body },
)
