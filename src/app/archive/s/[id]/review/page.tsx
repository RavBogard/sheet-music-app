import { notFound } from "next/navigation"

import { ReviewView } from "@/components/archive/ReviewView"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { getReviewPage, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

/**
 * /archive/s/<id>/review: the leaders' review screen for one service of the
 * host's tenant, in any state after processing. Band leaders and admins only;
 * anyone else, and any other id, gets the same not found as a missing service.
 */
export default async function ArchiveReviewPageRoute({ params }: { params: Promise<{ id: string }> }) {
    const who = await sessionReviewer("leader")
    if (!who) notFound()
    const { id } = await params
    initAdmin()
    const page = await getReviewPage(getFirestore(), who.orgId, id)
    if (!page) notFound()
    return <ReviewView page={page} />
}
