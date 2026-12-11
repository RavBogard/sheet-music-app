import type { PodcastConfig, PodcastShow } from "@/lib/org/config-code"

import { xmlEl, xmlEmpty, xmlText } from "./xml"

/**
 * Service recording E: renders a podcast feed. Pure: every value is escaped by
 * xml.ts, and nothing here knows about Firestore or a tenant.
 */
export interface FeedEpisode {
    /** Stable for ever: derived from the tenant and the id only. */
    guid: string
    title: string
    description: string
    /** Absolute address of the item's Archive page. */
    link: string
    /** YYYY-MM-DD. */
    date: string
    /** Absolute `/media/<name>` address. */
    enclosureUrl: string
    enclosureType: string
    enclosureBytes: number
    durationSec: number | null
    /** Absolute address of the Podcasting 2.0 chapters document, or null. */
    chaptersUrl: string | null
}

export interface FeedInput {
    podcast: PodcastConfig
    show: PodcastShow
    /** `https://host` of the tenant. */
    origin: string
    /** Path of the feed itself, e.g. `/archive/feed/services.xml`; null leaves the self link out (the private test feed). */
    selfPath: string | null
    episodes: FeedEpisode[]
    /** The private test feed: asks every podcast directory to ignore it. */
    block: boolean
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]

/** RFC 822 date at noon GMT for a YYYY-MM-DD service date (noon so no time zone moves it to another day). */
export function rfc822(date: string): string {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
    if (!m) return ""
    const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12))
    if (Number.isNaN(d.getTime())) return ""
    const p = (n: number) => String(n).padStart(2, "0")
    return `${DAYS[d.getUTCDay()]}, ${p(d.getUTCDate())} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()} 12:00:00 GMT`
}

export function renderFeed(f: FeedInput): string {
    const p = f.podcast
    const out: string[] = []
    out.push(`<?xml version="1.0" encoding="UTF-8"?>`)
    out.push(
        `<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:atom="http://www.w3.org/2005/Atom">`,
    )
    out.push(`<channel>`)
    out.push(xmlEl("title", f.show.title))
    out.push(xmlEl("link", `${f.origin}/archive`))
    out.push(xmlEl("description", f.show.description))
    out.push(xmlEl("language", p.language))
    if (f.selfPath) out.push(xmlEmpty("atom:link", { href: `${f.origin}${f.selfPath}`, rel: "self", type: "application/rss+xml" }))
    out.push(xmlEl("itunes:author", p.author))
    out.push(xmlEl("itunes:explicit", p.explicit ? "true" : "false"))
    out.push(xmlEl("itunes:type", "episodic"))
    if (p.category[1]) out.push(`<itunes:category text="${xmlText(p.category[0])}">${xmlEmpty("itunes:category", { text: p.category[1] })}</itunes:category>`)
    else out.push(xmlEmpty("itunes:category", { text: p.category[0] }))
    if (p.ownerEmail) out.push(`<itunes:owner>${p.ownerName ? xmlEl("itunes:name", p.ownerName) : ""}${xmlEl("itunes:email", p.ownerEmail)}</itunes:owner>`)
    if (p.artworkUrl) {
        out.push(xmlEmpty("itunes:image", { href: p.artworkUrl }))
        out.push(`<image>${xmlEl("url", p.artworkUrl)}${xmlEl("title", f.show.title)}${xmlEl("link", `${f.origin}/archive`)}</image>`)
    }
    if (f.block) out.push(xmlEl("itunes:block", "Yes"))
    for (const e of f.episodes) {
        out.push(`<item>`)
        out.push(xmlEl("title", e.title))
        out.push(xmlEl("description", e.description))
        out.push(xmlEl("link", e.link))
        out.push(xmlEl("guid", e.guid, { isPermaLink: "false" }))
        const pub = rfc822(e.date)
        if (pub) out.push(xmlEl("pubDate", pub))
        out.push(xmlEmpty("enclosure", { url: e.enclosureUrl, length: e.enclosureBytes, type: e.enclosureType }))
        if (e.durationSec !== null) out.push(xmlEl("itunes:duration", Math.round(e.durationSec)))
        if (e.chaptersUrl) out.push(xmlEmpty("podcast:chapters", { url: e.chaptersUrl, type: "application/json+chapters" }))
        out.push(`</item>`)
    }
    out.push(`</channel>`)
    out.push(`</rss>`)
    return out.join("\n") + "\n"
}

/** The Podcasting 2.0 chapters document (`application/json+chapters`). */
export function chaptersDocument(chapters: Array<{ atSec: number; title: string }>): { version: "1.2.0"; chapters: Array<{ startTime: number; title: string }> } {
    return { version: "1.2.0", chapters: chapters.map((c) => ({ startTime: Math.floor(c.atSec), title: c.title })) }
}
