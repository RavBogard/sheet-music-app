import { NextResponse, type NextRequest } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { checkRateLimit } from "@/lib/rate-limit"
import { sessionReviewer, stemTarget } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

const NO_STORE = { "cache-control": "private, no-store" }

/**
 * GET /api/archive/stems/<service id>/<stem id>
 *
 * One stored channel of a service: a 302 to a 10-minute signed download link
 * of the private object. Band leaders, admins and sound engineers of the
 * service's own tenant only; everyone else, and any unknown id, gets the same
 * 404. A stem in cold storage is linked the same way.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string; stemId: string }> }) {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited
    const who = await sessionReviewer("staff")
    const { id, stemId } = await ctx.params
    if (!who || !initAdmin()) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    let target: string | null = null
    try {
        target = await stemTarget(getFirestore(), who.orgId, typeof id === "string" ? id : "", typeof stemId === "string" ? stemId : "")
    } catch {
        logger.warn("[archive] stem link failed", { code: "stem_link_failed" })
    }
    if (!target) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    return NextResponse.redirect(target, { status: 302, headers: NO_STORE })
}
