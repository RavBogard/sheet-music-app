import "server-only"

import { cache } from "react"

import { hasFeature } from "@/lib/org/features"
import { recordingReleaseFor } from "@/lib/org/config-code"
import { requestOrg } from "@/lib/org/request-org"
import { getServerUser } from "@/lib/server-auth"

/**
 * Service recording D1: who may see the Archive on this host, decided once.
 *
 * - `serviceRecordings` off: nobody (callers answer not found).
 * - recordingRelease `auto` (CRC): everyone, signed in or not, sees what is
 *   public. The viewer is `public` even for a signed-in member, so a page never
 *   differs by who looks at it.
 * - recordingRelease `members` (Brothers Lazaroff, and any tenant with no rule):
 *   only a signed-in member of THIS tenant, who sees released items of either
 *   visibility. A signed-out visitor gets null, which the caller turns into
 *   not found, never a login redirect that would confirm the page exists.
 *
 * The tenant comes from the host (x-org-id, set by the proxy), never from the
 * request path or a query string.
 */
export type ArchiveViewer = "public" | "members"

export interface ArchiveAccess {
    orgId: string
    viewer: ArchiveViewer
}

export const archiveAccess = cache(async (): Promise<ArchiveAccess | null> => {
    const { orgId } = await requestOrg()
    if (!(await hasFeature(orgId, "serviceRecordings"))) return null
    if (recordingReleaseFor(orgId) === "auto") return { orgId, viewer: "public" }
    const user = await getServerUser()
    if (!user || !user.isMember || user.orgId !== orgId) return null
    return { orgId, viewer: "members" }
})
