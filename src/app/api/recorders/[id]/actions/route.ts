import { NextResponse } from "next/server"
import { z } from "zod"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { checkRateLimit } from "@/lib/rate-limit"
import { adminError } from "@/lib/service-recordings/admin"
import { opError } from "@/lib/service-recordings/op-response"
import { checkAccess, createAdminAction } from "@/lib/service-recordings/ops"
import { RECORDER_ACTIONS } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const Body = z
    .object({
        action: z.enum(RECORDER_ACTIONS),
        serviceRecordingId: z.string().max(64).optional(),
        override: z.boolean().optional(),
    })
    .strict()

/**
 * POST /api/recorders/{id}/actions {action, serviceRecordingId?, override?}
 *
 * Leaves an admin action for the recorder to collect: a word from a closed
 * list, never a command. Admin of the host tenant, and the recorder must list
 * it. restart_audio, restart_agent, reboot and update_agent are refused (409
 * recorder_busy) while it records or within 30 minutes of its next recording,
 * unless `override: true`. Expires after 10 minutes; at most 5 open.
 */
export const POST = createApiHandler<{ id: string }, typeof Body>(
    async (ctx) => {
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited
        if (!initAdmin()) return adminError("server_not_ready", 503)
        const db = getFirestore()
        const org = ctx.auth.orgId
        const denied = await checkAccess(db, ctx.auth.uid, org, "admin")
        if (denied) return opError(denied)

        const b = ctx.body!
        const out = await createAdminAction(db, {
            org,
            uid: ctx.auth.uid,
            recorderId: ctx.params?.id,
            action: b.action,
            ...(b.serviceRecordingId !== undefined ? { serviceRecordingId: b.serviceRecordingId } : {}),
            ...(b.override !== undefined ? { override: b.override } : {}),
            via: "app",
            now: Date.now(),
        })
        if (!out.ok) return opError(out)
        return NextResponse.json({ action: out.action }, { status: 201, headers: { "cache-control": "no-store" } })
    },
    { role: "admin", schema: Body },
)
