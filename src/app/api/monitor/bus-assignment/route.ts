import { z } from "zod"
import { createApiHandler } from "@/lib/api-wrapper"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { mixerOn } from "@/lib/org/mixer"
import { mixerFeatureOff, monitorResponse } from "@/lib/monitor/api-result"
import { handAssignBus } from "@/lib/monitor/hand-assign"

/**
 * POST /api/monitor/bus-assignment { busIndex, uid, action: "add" | "remove" }.
 * The /monitor Bus Assignments panel's one writer (sound engineer or admin):
 * one bus slot, in a transaction, `source: "manual"` with the override expiry.
 */
const Body = z.object({
    busIndex: z.number().int().min(1).max(16),
    uid: z.string().min(1).max(200),
    action: z.enum(["add", "remove"]),
})

export const POST = createApiHandler(
    async (ctx) => {
        if (!(await mixerOn(ctx.auth.orgId))) return mixerFeatureOff()
        initAdmin()
        return monitorResponse(await handAssignBus(getFirestore(), ctx.auth.uid, ctx.body!))
    },
    { schema: Body },
)
