import "server-only"

import { NextResponse } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"

import { renderFeed } from "./feed-xml"
import { feedContext, serviceEpisodes, teachingEpisodes } from "./feeds"

/**
 * Service recording E: the shared body of the feed routes. Route files export
 * only HTTP handlers, so the work sits here.
 */
export const notFoundResponse = () => new NextResponse("Not found", { status: 404, headers: { "cache-control": "no-store" } })

/**
 * A feed of this host's tenant, or the plain 404 when the tenant has no feeds.
 * Public responses depend on the host, so they say `Vary: Host` and are never
 * shared across tenants; the private test feed is never cached and is blocked
 * for podcast directories and search engines.
 */
export async function feedResponse(which: "services" | "teachings", test: boolean): Promise<NextResponse> {
    const ctx = await feedContext()
    if (!ctx) return notFoundResponse()
    initAdmin()
    const db = getFirestore()
    const episodes = which === "services" ? await serviceEpisodes(db, ctx) : await teachingEpisodes(db, ctx)
    const xml = renderFeed({
        podcast: ctx.podcast,
        show: ctx.podcast[which],
        origin: ctx.origin,
        selfPath: test ? null : `/archive/feed/${which}.xml`,
        episodes,
        block: test,
    })
    return new NextResponse(xml, {
        headers: test
            ? { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow", vary: "Host" }
            : { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "public, s-maxage=300, stale-while-revalidate=3600", vary: "Host" },
    })
}
