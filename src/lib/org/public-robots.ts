import { headers } from "next/headers"
import { normalizeHost } from "@/lib/org/host-resolution"
import { requestOrg } from "@/lib/org/request-org"
import type { OrgId } from "@/lib/org/types"

/**
 * Tenants whose pages stay out of search engines altogether: the congregation
 * and the band (Daniel, 2026-12-26: neither .live site is ever indexed). These
 * sites are for people who have the link. Other tenants keep their public
 * pages searchable.
 */
const NOT_SEARCHABLE: ReadonlySet<string> = new Set(["crc", "brotherslazaroff"])

export function isSearchable(orgId: OrgId | string): boolean {
    return !NOT_SEARCHABLE.has(orgId)
}

/** The robots tag for a public page of the tenant this request is for. */
export async function publicRobots(): Promise<{ index: boolean; follow: boolean }> {
    const ok = isSearchable((await requestOrg()).orgId)
    return { index: ok, follow: ok }
}

/** Web addresses of the tenants above. robots.txt and sitemap.xml skip the proxy, so they carry no tenant and go by address. */
const NOT_SEARCHABLE_HOSTS: ReadonlySet<string> = new Set([
    "centralreform.live",
    "www.centralreform.live",
    "brotherslazaroff.live",
    "www.brotherslazaroff.live",
])

/** True when this request came in on an address that stays out of search engines. Never throws. */
export async function requestHostNotSearchable(): Promise<boolean> {
    try {
        const h = await headers()
        return NOT_SEARCHABLE_HOSTS.has(normalizeHost(h.get("x-forwarded-host") ?? h.get("host")))
    } catch {
        return false
    }
}
