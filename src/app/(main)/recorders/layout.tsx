import { notFound } from "next/navigation"
import { requestOrg } from "@/lib/org/request-org"
import { hasFeature } from "@/lib/org/features"

/** Service recording: a tenant feature (`serviceRecordings`). Off → 404. */
export default async function RecordersLayout({ children }: { children: React.ReactNode }) {
    const { orgId } = await requestOrg()
    if (!(await hasFeature(orgId, "serviceRecordings"))) notFound()
    return <>{children}</>
}
