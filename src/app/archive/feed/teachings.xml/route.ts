import { feedResponse } from "@/lib/archive/feed-routes"

export const dynamic = "force-dynamic"

/** GET /archive/feed/teachings.xml: the host tenant's sermons and B'nei Mitzvah teachings feed; 404 where the tenant has no feeds. */
export async function GET() {
    return feedResponse("teachings", false)
}
