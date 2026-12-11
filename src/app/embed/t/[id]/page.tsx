import { notFound } from "next/navigation"

import { EmbedPlayer } from "@/components/archive/EmbedPlayer"
import { getEmbedTeaching } from "@/lib/archive/embed"
import { embedContext } from "@/lib/archive/feeds"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/** /embed/t/<recording id>: one live teaching of a released public service; anything else is not found. */
export default async function EmbedTeachingPage({ params }: { params: Promise<{ id: string }> }) {
    const ctx = await embedContext()
    if (!ctx) notFound()
    const { id } = await params
    initAdmin()
    const data = await getEmbedTeaching(getFirestore(), ctx.orgId, id)
    if (!data) notFound()
    return <EmbedPlayer title={data.title} date={data.date} src={data.src} chapters={[]} archiveUrl={`${ctx.origin}${data.archivePath}`} />
}
