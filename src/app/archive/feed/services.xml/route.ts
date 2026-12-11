import { feedResponse } from "@/lib/archive/feed-routes"

export const dynamic = "force-dynamic"

/** GET /archive/feed/services.xml: the host tenant's services podcast feed; 404 where the tenant has no feeds. */
export async function GET() {
    return feedResponse("services", false)
}
