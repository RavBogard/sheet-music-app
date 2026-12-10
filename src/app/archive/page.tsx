import { notFound } from "next/navigation"

import { ArchiveListView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { buildArchiveIndex } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { reviewQueue, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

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
