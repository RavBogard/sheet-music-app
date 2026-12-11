import { NextResponse } from "next/server"

import { notFoundResponse } from "@/lib/archive/feed-routes"
import { chaptersDocument } from "@/lib/archive/feed-xml"
import { feedContext } from "@/lib/archive/feeds"
import { getServicePage } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/**
 * GET /archive/feed/chapters/<service id>.json: the Podcasting 2.0 chapters of
 * one released public service, built from the marks its page shows (a mark
 * withheld there is withheld here). 404 where the tenant has no feeds, for an
 * unknown, unreleased or other-tenant id, and for a service with no public mix.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ file: string }> }) {
    const { file } = await ctx.params
    const m = typeof file === "string" ? /^(srec-[a-f0-9]{20})\.json$/.exec(file) : null
    const feed = m ? await feedContext() : null
    if (!m || !feed) return notFoundResponse()
    initAdmin()
    const page = await getServicePage(getFirestore(), feed.orgId, "public", m[1])
    if (!page || !page.service.mediaUrl) return notFoundResponse()
    return new NextResponse(JSON.stringify(chaptersDocument(page.service.chapters)), {
        headers: {
            "content-type": "application/json+chapters; charset=utf-8",
            "cache-control": "public, s-maxage=300, stale-while-revalidate=3600",
            "access-control-allow-origin": "*",
            vary: "Host",
        },
    })
}
