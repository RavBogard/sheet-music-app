import { notFound } from "next/navigation"

import { ArchiveListView } from "@/components/archive/ArchiveViews"
import { archiveAccess } from "@/lib/archive/access"
import { buildArchiveIndex } from "@/lib/archive/read"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/** /archive: released services, newest first, searched in the browser from the tenant's index. */
export default async function ArchivePage() {
    const access = await archiveAccess()
    if (!access) notFound()
    initAdmin()
    const index = await buildArchiveIndex(getFirestore(), access.orgId, access.viewer)
    return <ArchiveListView services={index.services} />
}
