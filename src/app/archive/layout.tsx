import { notFound } from "next/navigation"
import type { Metadata } from "next"

import { AuthedQueryProvider } from "@/components/authed-query-provider"
import { ArchivePlayerProvider } from "@/components/archive/ArchivePlayer"
import { AppNavigation } from "@/components/nav/AppNavigation"
import { archiveAccess } from "@/lib/archive/access"
import { getOrgBranding } from "@/lib/org/branding"
import { publicRobots } from "@/lib/org/public-robots"
import { requestOrg } from "@/lib/org/request-org"

/**
 * The Archive (service recording D1). Not found unless the host's tenant has
 * the feature on and the visitor may see it (access.ts). The one audio element
 * lives here, so it keeps playing while a visitor moves between pages. Each
 * page also asks archiveAccess() itself: layouts and pages render in parallel,
 * so the layout alone must not be what keeps data from being read.
 */
export async function generateMetadata(): Promise<Metadata> {
    return { robots: await publicRobots() }
}

export default async function ArchiveLayout({ children }: { children: React.ReactNode }) {
    if (!(await archiveAccess())) notFound()
    const branding = getOrgBranding((await requestOrg()).orgId)
    return (
        <AuthedQueryProvider>
            <AppNavigation serverOrgShortName={branding.shortName} serverLogoUrl={branding.logoUrl} serverWordmarkUrl={branding.wordmarkUrl} />
            <ArchivePlayerProvider>{children}</ArchivePlayerProvider>
        </AuthedQueryProvider>
    )
}
