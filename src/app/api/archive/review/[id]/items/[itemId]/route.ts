import { NextResponse } from "next/server"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { checkRateLimit } from "@/lib/rate-limit"
import { ItemActionBody, bearerReviewer, runItemAction } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

const NO_STORE = { "cache-control": "no-store" }
const notFound = () => NextResponse.json({ error: "not_found" }, { status: 404, headers: NO_STORE })

/**
 * POST /api/archive/review/<service id>/items/<item id>
 *   {action: "release"} | {action: "hide"} | {action: "rename", trackId} |
 *   {action: "rename", title} (a teaching, or a take that matched no setlist row) |
 *   {action: "bounds", startSec, endSec}
 *
 * A leader's decision on one item of a service. Signed in first; then band
 * leader or admin of the host tenant with the feature on, else the same 404
 * as a service or item that does not exist or is another tenant's. Release
 * and hide go through release.ts; a boundary change also asks the recorder
 * to cut the clip again and holds the item until it does.
 */
export const POST = createApiHandler<{ id: string; itemId: string }>(async (ctx) => {
    const limited = await checkRateLimit(ctx.req, "api")
    if (limited) return limited
    const who = await bearerReviewer(ctx.auth)
    if (!who || !initAdmin()) return notFound()
    let raw: unknown
    try {
        raw = await ctx.req.json()
    } catch {
        return NextResponse.json({ error: "invalid_argument" }, { status: 400, headers: NO_STORE })
    }
    const body = ItemActionBody.safeParse(raw)
    if (!body.success) return NextResponse.json({ error: "invalid_argument" }, { status: 400, headers: NO_STORE })
    const out = await runItemAction(getFirestore(), who, ctx.params?.id ?? "", ctx.params?.itemId ?? "", body.data)
    if (!out.ok) return out.status === 404 ? notFound() : NextResponse.json({ error: out.code }, { status: out.status, headers: NO_STORE })
    return NextResponse.json({ item: out.item, ...(out.released !== undefined ? { released: out.released } : {}) }, { headers: NO_STORE })
})
