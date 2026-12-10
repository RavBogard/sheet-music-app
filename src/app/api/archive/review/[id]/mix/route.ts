import { NextResponse, type NextRequest } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { checkRateLimit } from "@/lib/rate-limit"
import { reviewMixTarget, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

const NO_STORE = { "cache-control": "private, no-store" }

/**
 * GET /api/archive/review/<service id>/mix
 *
 * The whole-service mix for the review screen, released or not: a 302 to a
 * 10-minute signed link of the private object (GCS honours the browser's
 * Range header). Band leaders and admins of the service's own tenant only;
 * everyone else gets the same 404.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited
    const who = await sessionReviewer("leader")
    const { id } = await ctx.params
    if (!who || !initAdmin()) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    let target: string | null = null
    try {
        target = await reviewMixTarget(getFirestore(), who.orgId, typeof id === "string" ? id : "")
    } catch {
        logger.warn("[archive] review mix link failed", { code: "review_mix_failed" })
    }
    if (!target) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    return NextResponse.redirect(target, { status: 302, headers: NO_STORE })
}
