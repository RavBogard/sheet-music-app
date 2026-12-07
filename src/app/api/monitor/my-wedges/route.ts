import { createApiHandler } from "@/lib/api-wrapper"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { mixerOn } from "@/lib/org/mixer"
import { mixerFeatureOff, monitorResponse } from "@/lib/monitor/api-result"
import { getMyWedges } from "@/lib/monitor/usual-mix-actions"

/**
 * GET /api/monitor/my-wedges — the caller's own wedges right now, each with its
 * position and wedge label from the stage plan it came from, and whether they
 * have a usual mix saved. Read only; CRC only (the mixer is CRC's).
 */
export const GET = createApiHandler(async (ctx) => {
    if (!(await mixerOn(ctx.auth.orgId))) return mixerFeatureOff()
    initAdmin()
    return monitorResponse(await getMyWedges(getFirestore(), ctx.auth.uid))
})
