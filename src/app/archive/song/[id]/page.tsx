import { notFound } from "next/navigation"

import { SongPageView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { getSongPage } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

/** /archive/song/<songId>: every shown take of one of the host tenant's songs, newest first. Leaders can move the featured mark. */
export default async function ArchiveSongPageRoute({ params }: { params: Promise<{ id: string }> }) {
    const access = await archiveAccess()
    if (!access) notFound()
    const { id } = await params
    initAdmin()
    const page = await getSongPage(getFirestore(), access.orgId, access.viewer, id)
    if (!page) notFound()
    const leader = await sessionReviewer("leader")
    return <SongPageView page={page} canFeature={!!leader && leader.orgId === access.orgId} />
}
