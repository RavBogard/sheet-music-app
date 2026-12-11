import type { Metadata } from "next"
import { notFound } from "next/navigation"

import { ArchiveListView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { feedContext } from "@/lib/archive/feeds"
import { buildArchiveIndex } from "@/lib/archive/read"
import { S } from "@/lib/archive/ui-strings"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { reviewQueue, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

/** The two podcast feeds, advertised for feed readers; only where the tenant has feeds. */
export async function generateMetadata(): Promise<Metadata> {
    const feeds = await feedContext().catch(() => null)
    if (!feeds) return {}
    const link = (which: "services" | "teachings") => ({ url: `${feeds.origin}/archive/feed/${which}.xml`, title: S.feedLinkTitle(feeds.podcast[which].title) })
    return { alternates: { types: { "application/rss+xml": [link("services"), link("teachings")] } } }
}

/** /archive: released services, newest first, searched in the browser from the tenant's index. Leaders also see what waits for review. */
export default async function ArchivePage() {
    const access = await archiveAccess()
    if (!access) notFound()
    initAdmin()
    const db = getFirestore()
    const index = await buildArchiveIndex(db, access.orgId, access.viewer)
    const leader = await sessionReviewer("leader")
    const review = leader && leader.orgId === access.orgId ? await reviewQueue(db, leader.orgId) : []
    return <ArchiveListView services={index.services} review={review} />
}
