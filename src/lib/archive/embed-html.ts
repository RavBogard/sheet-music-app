import { xmlText } from "./xml"

/**
 * Service recording E: the iframe snippet for an embed, and the validation of
 * an Archive address for oEmbed. Pure. The snippet is built from a validated
 * id and the tenant's own origin only; the title is escaped.
 */
export const EMBED_SERVICE_HEIGHT = 420
export const EMBED_TEACHING_HEIGHT = 140
export const EMBED_WIDTH = 480

export type EmbedKind = "s" | "t"

const SERVICE_ID = /^srec-[a-f0-9]{20}$/
const RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/

export function validEmbedId(kind: EmbedKind, id: string): boolean {
    return kind === "s" ? SERVICE_ID.test(id) : RECORDING_ID.test(id)
}

/** `<iframe ...>` for `/embed/<kind>/<id>`; null for an id that does not validate. */
export function embedIframeHtml(origin: string, kind: EmbedKind | "latest", id: string, title: string): string | null {
    if (kind !== "latest" && !validEmbedId(kind, id)) return null
    const path = kind === "latest" ? "/embed/latest" : `/embed/${kind}/${id}`
    const h = kind === "t" ? EMBED_TEACHING_HEIGHT : EMBED_SERVICE_HEIGHT
    return `<iframe src="${xmlText(origin + path)}" title="${xmlText(title)}" width="${EMBED_WIDTH}" height="${h}" style="border:0;max-width:100%" loading="lazy"></iframe>`
}

/**
 * The service or teaching an Archive address names, only when its host is one of
 * `hosts` (the tenant's own). Never fetched; null for anything else.
 */
export function parseArchiveUrl(raw: string, hosts: ReadonlySet<string>): { kind: EmbedKind; id: string } | null {
    if (typeof raw !== "string" || raw.length > 400) return null
    let u: URL
    try {
        u = new URL(raw)
    } catch {
        return null
    }
    if (u.protocol !== "https:" || u.username || u.password) return null
    if (!hosts.has(u.host.toLowerCase())) return null
    const m = /^\/archive\/(s|t)\/([^/]+)\/?$/.exec(u.pathname)
    if (!m) return null
    const kind = m[1] as EmbedKind
    return validEmbedId(kind, m[2]) ? { kind, id: m[2] } : null
}
