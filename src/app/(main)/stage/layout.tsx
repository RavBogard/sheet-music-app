import { notFound } from "next/navigation"
import { requestOrg } from "@/lib/org/request-org"
import { hasFeature } from "@/lib/org/features"

/** Stage maps: a tenant feature (`stageMaps`). Off → 404. */
export default async function StageLayout({ children }: { children: React.ReactNode }) {
    const { orgId } = await requestOrg()
    if (!(await hasFeature(orgId, "stageMaps"))) notFound()
    return <>{children}</>
}
