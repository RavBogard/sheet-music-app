import { NextResponse, type NextRequest } from "next/server"

import { membersAudioTarget } from "@/lib/archive/members-audio"
import { checkRateLimit } from "@/lib/rate-limit"

export const dynamic = "force-dynamic"

/**
 * GET /api/archive/audio/<recording id | s-<service id>>
 *
 * Members' audio: a released, playable clip (or a released service's whole
 * mix) that has no public copy, for a signed-in member of THIS host's tenant
 * only. Answers a 302 to a 10-minute V4 signed URL of the private object; the
 * browser follows it with its Range header, which GCS honours. Everyone else
 * (signed out, another tenant, unknown id, held, hidden, unreleased) gets the
 * same 404: never a sign-in redirect, never a different answer for "exists".
 */
export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
    const limited = await checkRateLimit(req, "api")
    if (limited) return limited
    const { id } = await ctx.params
    const target = await membersAudioTarget(typeof id === "string" ? id : "")
    if (!target) return new NextResponse("Not found", { status: 404, headers: { "cache-control": "private, no-store" } })
    return NextResponse.redirect(target, { status: 302, headers: { "cache-control": "private, no-store" } })
}
