import { NextResponse } from "next/server"

import { publicMediaUrl } from "@/lib/service-recordings/media"

export const dynamic = "force-dynamic"

/**
 * GET /media/<id>.<ext>
 *
 * The one public address for released service-recording audio: a small cached
 * redirect to the public bucket, so bytes never pass through a function and the
 * files can move later without changing a feed or an embed. 404 while
 * SERVICE_MEDIA_PUBLIC_BUCKET is unset or when the name does not validate. The
 * target host is fixed (see publicMediaUrl); nothing from the request is placed
 * in it except a validated `<id>.<ext>`.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ file: string }> }) {
    const { file } = await ctx.params
    const target = publicMediaUrl(process.env.SERVICE_MEDIA_PUBLIC_BUCKET, typeof file === "string" ? file : "")
    if (!target) return new NextResponse("Not found", { status: 404, headers: { "cache-control": "no-store" } })
    return NextResponse.redirect(target, { status: 302, headers: { "cache-control": "public, max-age=300, s-maxage=86400" } })
}
