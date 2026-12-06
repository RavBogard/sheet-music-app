import { notFound, redirect } from "next/navigation"
import { StagePlanClient } from "@/components/stage/StagePlanClient"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { getServerUser } from "@/lib/server-auth"
import { loadStagePlanPage } from "@/lib/stage/page-data"

export const dynamic = "force-dynamic"

/**
 * Stage maps — a setlist's plan. Members of the host tenant read; admins and
 * band leaders (the roles the MCP write tools and the stage_* rules allow)
 * edit. Another tenant's setlist answers 404.
 */
export default async function StagePlanPage({ params }: { params: Promise<{ setlistId: string }> }) {
    const { setlistId } = await params
    if (setlistId.includes("/")) notFound()
    const user = await getServerUser()
    if (!user) redirect("/login")
    if (!user.isMember) notFound()
    initAdmin()
    const data = await loadStagePlanPage(getFirestore(), user.orgId, setlistId)
    if (!data) notFound()
    return <StagePlanClient initial={data} canEdit={user.isBandLeader} />
}
