import { notFound } from "next/navigation"

import { ServicePageView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { getServicePage } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/** /archive/s/<id>: one released service of the host's tenant; any other id is not found. */
export default async function ArchiveServicePageRoute({ params }: { params: Promise<{ id: string }> }) {
    const access = await archiveAccess()
    if (!access) notFound()
    const { id } = await params
    initAdmin()
    const page = await getServicePage(getFirestore(), access.orgId, access.viewer, id)
    if (!page) notFound()
    return <ServicePageView page={page} />
}
