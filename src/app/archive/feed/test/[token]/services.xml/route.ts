import { feedResponse, notFoundResponse } from "@/lib/archive/feed-routes"
import { testTokenMatches } from "@/lib/archive/feeds"

export const dynamic = "force-dynamic"

/**
 * GET /archive/feed/test/<token>/services.xml: the services feed, blocked for
 * podcast directories, for checking that podcast apps follow the media
 * redirect before anything is announced. Answers the same 404 as an unknown
 * path unless ARCHIVE_FEED_TEST_TOKEN is set and matches.
 */
export async function GET(_req: Request, ctx: { params: Promise<{ token: string }> }) {
    const { token } = await ctx.params
    if (typeof token !== "string" || !testTokenMatches(token)) return notFoundResponse()
    return feedResponse("services", true)
}
