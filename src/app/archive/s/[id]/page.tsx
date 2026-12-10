import { notFound } from "next/navigation"

import { ServicePageView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { getServicePage } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { listStems, sessionReviewer } from "@/lib/service-recordings/review"

export const dynamic = "force-dynamic"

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
    return <ServicePageView page={page} stems={stems} canReview={canReview} />
}
