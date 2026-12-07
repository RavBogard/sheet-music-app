import { z } from "zod"
import { createApiHandler } from "@/lib/api-wrapper"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { mixerOn } from "@/lib/org/mixer"
import { recallMix } from "@/lib/monitor/mixes-server"
import { mixerFeatureOff, monitorResponse } from "@/lib/monitor/api-result"

/**
 * BET-4: POST /api/monitor/mixes/recall { snapshotId, busIndex?, dryRun? }, or
 * { source: "usual", busIndex?, dryRun? } to load the caller's own usual mix on a
 * wedge they hold (no snapshotId; refused without an active grant on that bus).
 * dryRun (the default) returns the list of changes for the confirm sheet; the
 * confirmed call sends a ramped move through the normal command queue under
 * the caller's uid, so the bridge's ownership and limit checks apply.
 */
const RecallBody = z
    .object({
        snapshotId: z.string().min(1).max(200).optional(),
        source: z.enum(["snapshot", "usual"]).optional(),
        busIndex: z.number().int().min(1).max(5).optional(),
        dryRun: z.boolean().optional(),
    })
    .refine((b) => b.source === "usual" || !!b.snapshotId, { message: "snapshotId is required", path: ["snapshotId"] })

export const POST = createApiHandler(
    async (ctx) => {
        if (!(await mixerOn(ctx.auth.orgId))) return mixerFeatureOff()
        initAdmin()
        return monitorResponse(await recallMix(getFirestore(), ctx.auth.uid, ctx.body!))
    },
    { schema: RecallBody },
)
