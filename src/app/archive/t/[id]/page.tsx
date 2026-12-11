import { notFound, redirect } from "next/navigation"

import { archiveAccess } from "@/lib/archive/access"
import { getEmbedTeaching } from "@/lib/archive/embed"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/**
 * /archive/t/<recording id>: the address of one teaching (the feed's link and
 * oEmbed's address). A teaching is shown on its service's page, so this goes
 * there. Public viewers only; anything that does not show is not found.
 */
export default async function ArchiveTeachingRedirect({ params }: { params: Promise<{ id: string }> }) {
    const access = await archiveAccess()
    if (!access || access.viewer !== "public") notFound()
    const { id } = await params
    initAdmin()
    const t = await getEmbedTeaching(getFirestore(), access.orgId, id)
    if (!t) notFound()
    redirect(`/archive/s/${t.serviceId}`)
}
