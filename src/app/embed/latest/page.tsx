import { notFound } from "next/navigation"

import { EmbedPlayer } from "@/components/archive/EmbedPlayer"
import { getEmbedLatest } from "@/lib/archive/embed"
import { embedContext } from "@/lib/archive/feeds"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"

export const dynamic = "force-dynamic"

/** /embed/latest: the newest released public service with a public mix. */
export default async function EmbedLatestPage() {
    const ctx = await embedContext()
    if (!ctx) notFound()
    initAdmin()
    const data = await getEmbedLatest(getFirestore(), ctx.orgId)
    if (!data) notFound()
    return <EmbedPlayer title={data.title} date={data.date} src={data.src} chapters={data.chapters} archiveUrl={`${ctx.origin}${data.archivePath}`} />
}
