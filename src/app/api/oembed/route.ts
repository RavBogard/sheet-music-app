import { NextResponse, type NextRequest } from "next/server"
import { headers } from "next/headers"

import { getEmbedService, getEmbedTeaching } from "@/lib/archive/embed"
import { EMBED_SERVICE_HEIGHT, EMBED_TEACHING_HEIGHT, EMBED_WIDTH, embedIframeHtml, parseArchiveUrl } from "@/lib/archive/embed-html"
import { embedContext } from "@/lib/archive/feeds"
import { S } from "@/lib/archive/ui-strings"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { codeOrgConfig } from "@/lib/org/config-code"

export const dynamic = "force-dynamic"

const notFound = () => new NextResponse("Not found", { status: 404, headers: { "cache-control": "no-store" } })

/**
 * GET /api/oembed?url=<archive service or teaching address>&format=json
 *
 * oEmbed "rich" answer with the iframe for that service or teaching. The given
 * address is only parsed, never fetched: its host must be this tenant's own
 * host and its path an Archive service or teaching path, and the item must
 * show to a public visitor. Anything else is the same 404. The iframe is built
 * from the validated id and the tenant's origin, never from the request.
 */
export async function GET(req: NextRequest) {
    const ctx = await embedContext()
    if (!ctx) return notFound()
    const params = req.nextUrl.searchParams
    const format = params.get("format")
    if (format !== null && format !== "json") return new NextResponse("Not implemented", { status: 501, headers: { "cache-control": "no-store" } })
    const cfg = codeOrgConfig(ctx.orgId)
    const hosts = new Set<string>()
    if (cfg) for (const h of [cfg.domains.primary, ...cfg.domains.aliases]) hosts.add(h.toLowerCase())
    const own = (await headers()).get("host")
    if (own) hosts.add(own.toLowerCase())
    const target = parseArchiveUrl(params.get("url") ?? "", hosts)
    if (!target) return notFound()
    initAdmin()
    const db = getFirestore()
    const data = target.kind === "s" ? await getEmbedService(db, ctx.orgId, target.id) : await getEmbedTeaching(db, ctx.orgId, target.id)
    if (!data) return notFound()
    const html = embedIframeHtml(ctx.origin, data.kind, data.id, S.embedTitle(data.title))
    if (!html) return notFound()
    return NextResponse.json(
        {
            version: "1.0",
            type: "rich",
            provider_name: cfg?.name ?? "",
            provider_url: ctx.origin,
            title: data.title,
            html,
            width: EMBED_WIDTH,
            height: data.kind === "t" ? EMBED_TEACHING_HEIGHT : EMBED_SERVICE_HEIGHT,
        },
        { headers: { "cache-control": "public, s-maxage=300, stale-while-revalidate=3600", vary: "Host", "access-control-allow-origin": "*" } },
    )
}
