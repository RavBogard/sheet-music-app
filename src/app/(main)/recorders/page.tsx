import { notFound, redirect } from "next/navigation"
import { RecordersClient } from "@/components/service-recordings/RecordersClient"
import { getServerUser } from "@/lib/server-auth"

export const dynamic = "force-dynamic"

/**
 * Recorders: band leaders, sound engineers and admins of the tenant see its
 * recorders; admins can also add, revoke and repair. Everyone else gets a 404.
 * The data comes from GET /api/recorders, which enforces the same roles.
 */
export default async function RecordersPage() {
    const user = await getServerUser()
    if (!user) redirect("/login")
    if (!(user.isBandLeader || user.isSoundEngineer)) notFound()
    return <RecordersClient isAdmin={user.isAdmin} orgId={user.orgId} />
}
