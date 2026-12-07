import { z } from "zod"
import { createApiHandler } from "@/lib/api-wrapper"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { mixerOn } from "@/lib/org/mixer"
import { mixerFeatureOff, monitorResponse } from "@/lib/monitor/api-result"
import { saveMyUsualMix } from "@/lib/monitor/usual-mix-actions"

/**
 * POST /api/monitor/usual-mix { busIndex? } — "Save this as my usual mix": the
 * levels on the caller's own wedge become their newest usual mix (the previous
 * ones stay in the five-deep history). Own mix on a wedge they alone hold; the
 * load side is /api/monitor/mixes/recall with source "usual".
 */
const Body = z.object({ busIndex: z.number().int().min(1).max(5).optional() })

export const POST = createApiHandler(
    async (ctx) => {
        if (!(await mixerOn(ctx.auth.orgId))) return mixerFeatureOff()
        initAdmin()
        return monitorResponse(await saveMyUsualMix(getFirestore(), ctx.auth.uid, ctx.body!))
    },
    { schema: Body },
)
