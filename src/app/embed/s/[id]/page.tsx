import { notFound } from "next/navigation"

import { EmbedPlayer } from "@/components/archive/EmbedPlayer"
import { getEmbedService } from "@/lib/archive/embed"
import { embedContext } from "@/lib/archive/feeds"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/** /embed/s/<service id>: one released public service with a public whole-service mix; anything else is not found. */
export default async function EmbedServicePage({ params }: { params: Promise<{ id: string }> }) {
    const ctx = await embedContext()
    if (!ctx) notFound()
    const { id } = await params
    initAdmin()
    const data = await getEmbedService(getFirestore(), ctx.orgId, id)
    if (!data) notFound()
    return <EmbedPlayer title={data.title} date={data.date} src={data.src} chapters={data.chapters} archiveUrl={`${ctx.origin}${data.archivePath}`} />
}
