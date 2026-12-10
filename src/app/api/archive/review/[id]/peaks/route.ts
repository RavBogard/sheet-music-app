import { NextResponse, type NextRequest } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { checkRateLimit } from "@/lib/rate-limit"
import { readReviewPeaks, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

const NO_STORE = { "cache-control": "private, no-store" }

/**
 * GET /api/archive/review/<service id>/peaks
 *
 * The whole-service waveform for the leaders' review screen: band leaders and
 * admins of the service's own tenant, signed in, feature on. Everyone else,
 * and a service with no peaks, gets the same 404.
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited
    const who = await sessionReviewer("leader")
    const { id } = await ctx.params
    if (!who || !initAdmin()) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    const peaks = await readReviewPeaks(getFirestore(), who.orgId, typeof id === "string" ? id : "")
    if (!peaks) return new NextResponse("Not found", { status: 404, headers: NO_STORE })
    return NextResponse.json(peaks, { headers: NO_STORE })
}
