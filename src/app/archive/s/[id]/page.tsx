import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { ServicePageView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { embedIframeHtml } from "@/lib/archive/embed-html"
import { embedContext } from "@/lib/archive/feeds"
import { getServicePage } from "@/lib/archive/read"
import { S } from "@/lib/archive/ui-strings"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { listStems, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

/** oEmbed discovery for a service that can be embedded (the tenant has embeds and this service has a public mix). */
export async function generateMetadata({ params }: { params: Promise<{ id: string }> }): Promise<Metadata> {
    try {
        const ctx = await embedContext()
        const { id } = await params
        if (!ctx || !embedIframeHtml(ctx.origin, "s", id, "")) return {}
        initAdmin()
        const page = await getServicePage(getFirestore(), ctx.orgId, "public", id)
        if (!page || !page.service.mediaUrl) return {}
        const url = `${ctx.origin}/api/oembed?url=${encodeURIComponent(`${ctx.origin}/archive/s/${id}`)}&format=json`
        return { alternates: { types: { "application/json+oembed": [{ url, title: S.oembedLinkTitle(page.service.name) }] } } }
    } catch {
        return {}
    }
}

/**
 * /archive/s/<id>: one released service of the host's tenant; any other id is
 * not found. Its band leaders, admins and sound engineers also see the stored
 * channels (slice D2); its leaders get a link to the review screen.
 */
export default async function ArchiveServicePageRoute({ params }: { params: Promise<{ id: string }> }) {
    const access = await archiveAccess()
    if (!access) notFound()
    const { id } = await params
    initAdmin()
    const db = getFirestore()
    const page = await getServicePage(db, access.orgId, access.viewer, id)
    if (!page) notFound()
    const staff = await sessionReviewer("staff")
    const stems = staff && staff.orgId === access.orgId ? await listStems(db, staff.orgId, id) : null
    const canReview = !!staff && !!(await sessionReviewer("leader"))
    // Leaders get the embed snippet, when this service can be embedded.
    const ctx = canReview && page.service.mediaUrl ? await embedContext() : null
    const embedCode = ctx ? embedIframeHtml(ctx.origin, "s", id, S.embedTitle(page.service.name)) : null
    return <ServicePageView page={page} stems={stems} canReview={canReview} embedCode={embedCode} />
}
