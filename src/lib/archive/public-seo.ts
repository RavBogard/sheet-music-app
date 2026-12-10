import "server-only"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { recordingReleaseFor } from "@/lib/org/config-code"
import { hasFeature } from "@/lib/org/features"

import { listServices } from "./read"

/**
 * Service recording D1: what the sitemap and robots file say about the Archive.
 * Only a tenant with the feature ON that releases automatically (CRC) has public
 * pages to list. A members-only tenant (Brothers Lazaroff) and any tenant with
 * the feature off contribute nothing: no path, no service id, no date.
 */
export async function archivePublicOn(orgId: string): Promise<boolean> {
    return recordingReleaseFor(orgId) === "auto" && (await hasFeature(orgId, "serviceRecordings"))
}

/** Paths (site-relative) and last-change dates of the public Archive; empty when it is not public. Never throws. */
export async function archiveSitemapEntries(orgId: string): Promise<Array<{ path: string; lastModified: string }>> {
    try {
        if (!(await archivePublicOn(orgId))) return []
        initAdmin()
        const services = await listServices(getFirestore(), orgId, "public")
        return [
            { path: "/archive", lastModified: services[0] ? (services[0].doc.eventDate as string) : new Date().toISOString().slice(0, 10) },
            ...services.map((s) => ({ path: `/archive/s/${s.id}`, lastModified: s.doc.eventDate as string })),
        ]
    } catch (err) {
        logger.warn("[archive] sitemap entries failed; leaving them out", { err: String(err) })
        return []
    }
}
