import "server-only"

import type { Firestore } from "firebase-admin/firestore"
import { createHash, timingSafeEqual } from "node:crypto"

import { podcastFor, type PodcastConfig } from "@/lib/org/config-code"
import { embedOriginsFor } from "@/lib/org/embed-origins"
import { rowOrg } from "@/lib/org/membership"
import { orgString } from "@/lib/org/strings"
import { requestOrg } from "@/lib/org/request-org"
import { recordingPrivateRef } from "@/lib/service-recordings/store"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"

import { type FeedEpisode } from "./feed-xml"
import { archivePublicOn } from "./public-seo"
import { isoOf, itemOf, listServices, mediaUrlOf, serviceOf } from "./read"
import { S } from "./ui-strings"
import type { ArchiveItem } from "./types"

/**
 * Service recording E: what the two podcast feeds, the chapters documents, the
 * embeds and oEmbed may show, and the gate that decides whether they exist.
 * Everything public reads through read.ts (released, public, live items of the
 * host tenant); nothing here widens that.
 */

type Doc = Record<string, unknown>

export interface FeedContext {
    orgId: string
    /** `https://host` of the tenant, for absolute addresses. */
    origin: string
    podcast: PodcastConfig
}

/**
 * The gate for feeds and chapters: only a tenant that releases automatically AND
 * has the feature on (CRC when its flag is on). Null otherwise; callers answer
 * the same plain 404 as an unknown path.
 */
export async function feedContext(): Promise<FeedContext | null> {
    const { orgId } = await requestOrg()
    if (!(await archivePublicOn(orgId))) return null
    const podcast = podcastFor(orgId)
    if (!podcast) return null
    return { orgId, origin: originOf(orgId), podcast }
}

/** The gate for embeds and oEmbed: the feeds gate plus at least one allowed embedding origin. */
export async function embedContext(): Promise<{ orgId: string; origin: string } | null> {
    const { orgId } = await requestOrg()
    if (!(await archivePublicOn(orgId))) return null
    if (embedOriginsFor(orgId).length === 0) return null
    return { orgId, origin: originOf(orgId) }
}

export function originOf(orgId: string): string {
    return orgString(orgId, "seo.baseUrl").replace(/\/+$/, "")
}

/** Stable for ever: from the tenant and the id only (never a media name or a title). */
export function episodeGuid(orgId: string, kind: "service" | "teaching", id: string): string {
    return `${orgId}:${kind}:${id}`
}

/** A teaching's title wherever it is shown outside the service page: a B'nei Mitzvah teaching carries no name, only the generic label and the date. */
export function teachingTitle(item: Pick<ArchiveItem, "title" | "teachingKind" | "eventDate">): string {
    if (item.teachingKind === "bnei_mitzvah") return [S.kindWords.bnei_mitzvah, item.eventDate].filter(Boolean).join(" · ")
    return item.title
}

const AUDIO_TYPES: Record<string, string> = { mp3: "audio/mpeg", m4a: "audio/mp4" }

/** The public copy's type and size, from the stored object the copy was made from; null when either is unknown. Never exposes an object name. */
function enclosureOf(publicName: unknown, stored: { ext?: unknown; size?: unknown } | null | undefined): { path: string; type: string; bytes: number } | null {
    const path = mediaUrlOf(publicName)
    if (!path || !stored) return null
    const ext = path.slice(path.lastIndexOf(".") + 1)
    const type = AUDIO_TYPES[ext]
    if (!type || stored.ext !== ext) return null
    const bytes = stored.size
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 1) return null
    return { path, type, bytes }
}

function secondsBetween(a: unknown, b: unknown): number | null {
    const x = Date.parse(isoOf(a))
    const y = Date.parse(isoOf(b))
    return Number.isFinite(x) && Number.isFinite(y) && y > x ? Math.round((y - x) / 1000) : null
}

/** One episode per released public service that has a public whole-service mix with a known size, newest first. */
export async function serviceEpisodes(db: Firestore, ctx: Pick<FeedContext, "orgId" | "origin">): Promise<FeedEpisode[]> {
    const out: FeedEpisode[] = []
    for (const { id, doc } of await listServices(db, ctx.orgId, "public")) {
        const enc = enclosureOf(doc.publicMix, doc.mix as { ext?: unknown; size?: unknown } | undefined)
        if (!enc) continue // no public mix, or no known size: left out rather than a length of 0
        const svc = serviceOf(id, doc, null)
        out.push({
            guid: episodeGuid(ctx.orgId, "service", id),
            title: svc.name,
            description: S.feedServiceDescription(svc.name, svc.eventDate),
            link: `${ctx.origin}/archive/s/${id}`,
            date: svc.eventDate,
            enclosureUrl: `${ctx.origin}${enc.path}`,
            enclosureType: enc.type,
            enclosureBytes: enc.bytes,
            durationSec: secondsBetween(doc.startedAt, doc.endedAt),
            chaptersUrl: Array.isArray(doc.chapters) && doc.chapters.length > 0 ? `${ctx.origin}/archive/feed/chapters/${id}.json` : null,
        })
    }
    return out
}

/** One episode per released public sermon or B'nei Mitzvah teaching with a public copy of known size, newest first. Short teachings and songs are in no feed. */
export async function teachingEpisodes(db: Firestore, ctx: Pick<FeedContext, "orgId" | "origin">): Promise<FeedEpisode[]> {
    const services = new Map<string, { id: string; name: string; eventDate: string }>()
    for (const { id, doc } of await listServices(db, ctx.orgId, "public")) {
        const svc = serviceOf(id, doc, null)
        services.set(id, { id, name: svc.name, eventDate: svc.eventDate })
    }
    const snap = await db.collection("recordings").where("orgId", "==", ctx.orgId).where("kind", "==", "teaching").get()
    const found: Array<{ ep: FeedEpisode; order: string }> = []
    for (const d of snap.docs) {
        const data = d.data() as Doc
        if (rowOrg(data.orgId) !== ctx.orgId) continue
        const sid = data.serviceRecordingId
        const svc = typeof sid === "string" && SERVICE_RECORDING_ID_RE.test(sid) ? services.get(sid) : undefined
        if (!svc) continue
        const item = itemOf(d.id, data, "public", svc)
        if (!item || item.teachingKind === null || item.teachingKind === "short") continue
        const media = await recordingPrivateRef(db, d.id).get()
        const priv = media.exists ? (media.data() as Doc) : null
        if (!priv || priv.orgId !== ctx.orgId || priv.serviceRecordingId !== svc.id) continue
        const enc = enclosureOf(data.publicMedia, priv as { ext?: unknown; size?: unknown })
        if (!enc) continue
        const src = data.source as { startSec?: unknown; endSec?: unknown } | undefined
        const len = typeof src?.startSec === "number" && typeof src?.endSec === "number" ? src.endSec - src.startSec : 0
        const sermon = item.teachingKind === "sermon"
        found.push({
            order: `${svc.eventDate}|${String(item.startSec ?? 0).padStart(8, "0")}`,
            ep: {
                guid: episodeGuid(ctx.orgId, "teaching", d.id),
                title: teachingTitle(item),
                // No speaker, and for a B'nei Mitzvah no service name either: students are minors.
                description: sermon ? S.feedSermonDescription(item.title, svc.name, svc.eventDate) : S.feedBneiMitzvahDescription(svc.eventDate),
                link: `${ctx.origin}/archive/t/${encodeURIComponent(d.id)}`,
                date: svc.eventDate,
                enclosureUrl: `${ctx.origin}${enc.path}`,
                enclosureType: enc.type,
                enclosureBytes: enc.bytes,
                durationSec: Number.isFinite(len) && len > 0 ? Math.round(len) : null,
                chaptersUrl: null,
            },
        })
    }
    found.sort((a, b) => (a.order < b.order ? 1 : a.order > b.order ? -1 : 0))
    return found.map((f) => f.ep)
}

/** Whether `given` is the configured private test-feed token (constant time). Unset or short (under 16 characters) tokens never match. */
export function testTokenMatches(given: string): boolean {
    const want = process.env.ARCHIVE_FEED_TEST_TOKEN ?? ""
    if (want.length < 16) return false
    const a = createHash("sha256").update(given).digest()
    const b = createHash("sha256").update(want).digest()
    return timingSafeEqual(a, b)
}
