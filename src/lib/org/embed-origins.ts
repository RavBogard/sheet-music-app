/**
 * Service recording E: which sites may frame the Archive's embed pages, per
 * tenant. Pure data (the proxy runs at the edge and imports this, so it must
 * not pull in the config tables). A tenant with no entry, or an empty list,
 * has no embeds: the pages answer 404 and nothing may frame them.
 */
const EMBED_ORIGINS: Record<string, readonly string[]> = {
    crc: ["https://centralreform.org", "https://www.centralreform.org"],
    brotherslazaroff: [],
}

/** The tenant's allowed embedding origins (exact `https://host` values). */
export function embedOriginsFor(orgId: string): readonly string[] {
    return Object.prototype.hasOwnProperty.call(EMBED_ORIGINS, orgId) ? EMBED_ORIGINS[orgId] : []
}

/** The `frame-ancestors` directive for an embed response: the tenant's origins only, `'none'` when there are none. */
export function embedFrameAncestors(orgId: string): string {
    const o = embedOriginsFor(orgId).filter((x) => /^https:\/\/[a-z0-9.-]+(:\d{1,5})?$/.test(x))
    return `frame-ancestors ${o.length ? o.join(" ") : "'none'"}`
}
