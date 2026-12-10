import { NextResponse } from "next/server"

import { archiveAccess } from "@/lib/archive/access"
import { buildArchiveIndex } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/**
 * GET /archive/index.json: the host tenant's search index (names, dates, song
 * titles of what the visitor may see). Not found whenever the pages would be.
 * Never shared across tenants: the response depends on the host, so it says
 * `Vary: Host`; a members-only tenant's index is `private, no-store`.
 */
export async function GET() {
    const access = await archiveAccess()
    if (!access) return new NextResponse("Not found", { status: 404, headers: { "cache-control": "no-store" } })
    initAdmin()
    const index = await buildArchiveIndex(getFirestore(), access.orgId, access.viewer)
    const pub = access.viewer === "public"
    return NextResponse.json(index, {
        headers: { "cache-control": pub ? "public, max-age=60, s-maxage=300" : "private, no-store", vary: pub ? "Host" : "Host, Cookie" },
    })
}
