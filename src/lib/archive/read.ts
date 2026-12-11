import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { displayChartTitle } from "@/lib/format/chart-title"
import { rowOrg } from "@/lib/org/membership"
import { isPlayable, recordingFileUrl } from "@/lib/recordings/featured"
import { SERVICE_RECORDING_ID_RE, parsePublicMediaName } from "@/lib/service-recordings/media"

import type { ArchiveViewer } from "./access"
import { S } from "./ui-strings"
import type {
    ArchiveChapter,
    ArchiveIndex,
    ArchiveItem,
    ArchiveService,
    ArchiveServicePage,
    ArchiveSongPage,
} from "./types"

/**
 * Service recording D1: the Archive's server readers. THE place where "only
 * released, public items for the host tenant" is decided; pages, the index
 * route, the sitemap, Rehearse and the MCP tools all read through here.
 *
 * Rules, each enforced below and tested for both tenants:
 *  - a service shows only when its own orgId (strict, no default) is the host
 *    tenant, its state is `released`, and (public viewer) its visibility is
 *    `public`;
 *  - an item shows only when its row's tenant is the host tenant, it is
 *    playable (status live; held and hidden never), it belongs to a service that
 *    shows, and (public viewer) it has a valid public media name;
 *  - responses are built field by field: no storage path, object name, tenant
 *    id, source file or stem ever leaves this module.
 */

const SERVICES = "service_recordings"
const RECORDINGS = "recordings"
const MAX_SERVICES = 1000
const CHUNK = 20

type Doc = Record<string, unknown>

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

/** Any stored time shape (ISO string, Date, Firestore Timestamp, epoch ms) as an ISO string; "" when unknown. */
export function isoOf(v: unknown): string {
    let ms = 0
    if (typeof v === "number") ms = v
    else if (typeof v === "string") ms = Date.parse(v)
    else if (v instanceof Date) ms = v.getTime()
    else if (v && typeof v === "object") {
        const o = v as { toMillis?: () => number; toDate?: () => Date; seconds?: number; _seconds?: number }
        if (typeof o.toMillis === "function") ms = o.toMillis()
        else if (typeof o.toDate === "function") ms = o.toDate().getTime()
        else if (typeof o.seconds === "number") ms = o.seconds * 1000
        else if (typeof o._seconds === "number") ms = o._seconds * 1000
    }
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : ""
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/** `/media/<name>` for a valid public name; null for anything else (a bad name is never linked). */
export function mediaUrlOf(name: unknown): string | null {
    return typeof name === "string" && /\.(mp3|m4a)$/.test(name) && parsePublicMediaName(name) ? `/media/${name}` : null
}

/**
 * Service recording C2: the members' player address for audio with no public
 * copy (an item id, or `s-<service id>` for the whole mix). The route behind it
 * re-checks everything and answers 404 to anyone but a signed-in member.
 */
export function membersAudioUrl(id: string): string {
    return `/api/archive/audio/${encodeURIComponent(id)}`
}

/** Whether a stored service shows to this viewer on this host. */
export function serviceShows(d: Doc, orgId: string, viewer: ArchiveViewer): boolean {
    if (d.orgId !== orgId) return false
    if (d.state !== "released") return false
    if (viewer === "public" && d.visibility !== "public") return false
    return typeof d.eventDate === "string" && DATE_RE.test(d.eventDate)
}

/**
 * Chapter marks of the whole-service audio. A mark whose row has only held or
 * hidden items (`withheld`) is left out, so hiding an item hides its title too.
 */
function chaptersOf(raw: unknown, withheld: ReadonlySet<string>): ArchiveChapter[] {
    if (!Array.isArray(raw)) return []
    const out: ArchiveChapter[] = []
    for (const c of raw) {
        const o = c as { atSec?: unknown; title?: unknown; kind?: unknown; trackId?: unknown }
        const title = str(o?.title)
        if (!title || typeof o.atSec !== "number" || !Number.isFinite(o.atSec) || o.atSec < 0) continue
        if (typeof o.trackId === "string" && withheld.has(o.trackId)) continue
        // A mark with no row (a teaching) is withheld by its time: within 2 s of a held or hidden item's start.
        if (typeof o.trackId !== "string" && [-2, -1, 0, 1, 2].some((k) => withheld.has(`at:${Math.round(o.atSec as number) + k}`))) continue
        out.push({ atSec: o.atSec, title, kind: o.kind === "teaching" || o.kind === "other" ? o.kind : "song" })
    }
    return out.sort((a, b) => a.atSec - b.atSec)
}

function serviceOf(id: string, d: Doc, ledBy: string | null, withheld: ReadonlySet<string> = new Set(), viewer: ArchiveViewer = "public"): ArchiveService {
    const eventDate = d.eventDate as string
    const hasMix = !!d.mix && typeof d.mix === "object"
    // A member hears the private mix through the members' audio route when there is no public copy.
    const mediaUrl = mediaUrlOf(d.publicMix) ?? (viewer === "members" && hasMix ? membersAudioUrl(`s-${id}`) : null)
    return {
        id,
        name: str(d.name) ?? eventDate,
        eventDate,
        year: Number(eventDate.slice(0, 4)),
        serviceType: str(d.serviceType),
        ledBy,
        mediaUrl,
        // No whole-service audio to play: no marks are sent either.
        chapters: mediaUrl ? chaptersOf(d.chapters, withheld) : [],
    }
}

/** The rabbi named on the service's own setlist (this tenant's only), or null. */
async function ledByOf(db: Firestore, orgId: string, setlistId: unknown): Promise<string | null> {
    if (typeof setlistId !== "string" || !setlistId) return null
    const snap = await db.collection("setlists").doc(setlistId).get()
    if (!snap.exists) return null
    const d = snap.data() as Doc
    if (rowOrg(d.orgId) !== orgId || d.deletedAt) return null
    return str(d.rabbi)
}

export function itemOf(
    id: string,
    d: Doc,
    viewer: ArchiveViewer,
    svc: { id: string; name: string; eventDate: string } | null,
): ArchiveItem | null {
    if (!isPlayable({ status: d.status as never })) return null
    const direct = mediaUrlOf(d.publicMedia)
    // A clip of a service with no public copy: members hear it through the members' audio route,
    // the public not at all. A legacy take is served by its own public route.
    const mediaUrl = direct ?? (svc === null ? recordingFileUrl(id) : viewer === "members" ? membersAudioUrl(id) : null)
    if (viewer === "public" && mediaUrl === null) return null
    const kind = d.kind === "teaching" ? "teaching" : "song"
    const source = d.source as { startSec?: unknown } | undefined
    const tk = d.teachingKind
    return {
        id,
        kind,
        title: displayChartTitle(str(d.title) ?? "") || (kind === "teaching" ? S.untitledTeaching : S.untitledTake),
        songId: str(d.songId),
        speaker: kind === "teaching" ? str(d.speaker) : null,
        teachingKind: tk === "sermon" || tk === "bnei_mitzvah" || tk === "short" ? tk : null,
        featured: d.featured === true,
        createdAt: isoOf(d.createdAt),
        startSec: typeof source?.startSec === "number" && Number.isFinite(source.startSec) ? source.startSec : null,
        mediaUrl,
        serviceId: svc?.id ?? null,
        serviceName: svc?.name ?? null,
        eventDate: svc?.eventDate ?? null,
    }
}

/** Every released service this viewer may see on this host, newest first. */
export async function listServices(db: Firestore, orgId: string, viewer: ArchiveViewer): Promise<Array<{ id: string; doc: Doc }>> {
    const snap = await db.collection(SERVICES).where("orgId", "==", orgId).where("state", "==", "released").get()
    const out: Array<{ id: string; doc: Doc }> = []
    for (const d of snap.docs) {
        const doc = d.data() as Doc
        if (serviceShows(doc, orgId, viewer)) out.push({ id: d.id, doc })
    }
    out.sort((a, b) => {
        const da = a.doc.eventDate as string
        const db_ = b.doc.eventDate as string
        return da === db_ ? (isoOf(b.doc.startedAt) < isoOf(a.doc.startedAt) ? -1 : 1) : da < db_ ? 1 : -1
    })
    return out.slice(0, MAX_SERVICES)
}

/** The shown items of one service (already known to show), unordered. */
async function itemsOfService(
    db: Firestore,
    orgId: string,
    viewer: ArchiveViewer,
    svc: { id: string; name: string; eventDate: string },
    withheld?: Set<string>,
): Promise<Array<{ item: ArchiveItem; trackId: string | null }>> {
    const snap = await db.collection(RECORDINGS).where("serviceRecordingId", "==", svc.id).get()
    const out: Array<{ item: ArchiveItem; trackId: string | null }> = []
    for (const d of snap.docs) {
        const data = d.data() as Doc
        if (rowOrg(data.orgId) !== orgId) continue
        const item = itemOf(d.id, data, viewer, svc)
        const trackId = str(data.trackId)
        if (item) out.push({ item, trackId })
        else if (trackId) withheld?.add(trackId)
        else {
            const at = (data.source as { startSec?: unknown } | undefined)?.startSec
            if (typeof at === "number" && Number.isFinite(at)) withheld?.add(`at:${Math.round(at)}`)
        }
    }
    // A row with at least one shown item keeps its mark.
    for (const x of out) if (x.trackId) withheld?.delete(x.trackId)
    return out
}

/** Setlist order: the setlist's own row order, then time in the service, then title. */
async function trackOrder(db: Firestore, orgId: string, setlistId: unknown): Promise<Map<string, number>> {
    const m = new Map<string, number>()
    if (typeof setlistId !== "string" || !setlistId) return m
    const snap = await db.collection("tracks").where("setlistId", "==", setlistId).get()
    for (const d of snap.docs) {
        const t = d.data() as Doc
        if (rowOrg(t.orgId) !== orgId) continue
        m.set(d.id, typeof t.order === "number" ? t.order : 0)
    }
    return m
}

export async function getServicePage(db: Firestore, orgId: string, viewer: ArchiveViewer, id: string): Promise<ArchiveServicePage | null> {
    if (!SERVICE_RECORDING_ID_RE.test(id)) return null
    const snap = await db.collection(SERVICES).doc(id).get()
    if (!snap.exists) return null
    const doc = snap.data() as Doc
    if (!serviceShows(doc, orgId, viewer)) return null
    const withheld = new Set<string>()
    const head = serviceOf(id, doc, null, undefined, viewer)
    const [items, order, ledBy] = await Promise.all([
        itemsOfService(db, orgId, viewer, { id, name: head.name, eventDate: head.eventDate }, withheld),
        trackOrder(db, orgId, doc.setlistId),
        ledByOf(db, orgId, doc.setlistId),
    ])
    const service = serviceOf(id, doc, ledBy, withheld, viewer)
    const rank = (x: { item: ArchiveItem; trackId: string | null }) => (x.trackId !== null && order.has(x.trackId) ? order.get(x.trackId)! : Number.MAX_SAFE_INTEGER)
    items.sort((a, b) => rank(a) - rank(b) || (a.item.startSec ?? 0) - (b.item.startSec ?? 0) || a.item.title.localeCompare(b.item.title))
    return {
        service,
        songs: items.filter((x) => x.item.kind === "song").map((x) => x.item),
        teachings: items.filter((x) => x.item.kind === "teaching").map((x) => x.item),
    }
}

/**
 * A song's takes, newest first. A take is a playable song recording of this
 * tenant: one cut from a released service that shows to this viewer, or a
 * legacy chart recording (no service) that the Rehearse page already serves.
 */
export async function getSongPage(db: Firestore, orgId: string, viewer: ArchiveViewer, songId: string): Promise<ArchiveSongPage | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(songId)) return null
    const snap = await db.collection(RECORDINGS).where("songId", "==", songId).get()
    const services = new Map<string, { id: string; name: string; eventDate: string } | null>()
    const takes: ArchiveItem[] = []
    for (const d of snap.docs) {
        const data = d.data() as Doc
        if (rowOrg(data.orgId) !== orgId || data.kind === "teaching") continue
        const sid = str(data.serviceRecordingId)
        let svc: { id: string; name: string; eventDate: string } | null = null
        if (sid) {
            if (!services.has(sid)) {
                const s = SERVICE_RECORDING_ID_RE.test(sid) ? await db.collection(SERVICES).doc(sid).get() : null
                const sd = s?.exists ? (s.data() as Doc) : null
                services.set(sid, sd && serviceShows(sd, orgId, viewer) ? { id: sid, name: str(sd.name) ?? (sd.eventDate as string), eventDate: sd.eventDate as string } : null)
            }
            svc = services.get(sid) ?? null
            if (!svc) continue // its service is held, unreleased, hidden from this viewer or another tenant's
        }
        const item = itemOf(d.id, data, viewer, svc)
        if (item) takes.push(item)
    }
    if (takes.length === 0) {
        // No take shows: the page exists only if the song is this tenant's (so an empty state can name it).
        const song = await db.collection("songs").doc(songId).get()
        if (!song.exists || rowOrg((song.data() as Doc).orgId) !== orgId) return null
        return { songId, title: displayChartTitle(str((song.data() as Doc).title) ?? "") || songId, takes: [] }
    }
    takes.sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
    const song = await db.collection("songs").doc(songId).get()
    const sd = song.exists ? (song.data() as Doc) : null
    const title = sd && rowOrg(sd.orgId) === orgId ? displayChartTitle(str(sd.title) ?? "") : ""
    return { songId, title: title || takes[0].title, takes }
}

/**
 * A past setlist's rows: that service's own take on each setlist row, plus the
 * service page's address. Null when no released service of this tenant was
 * recorded for the setlist.
 */
export async function getSetlistTakes(
    db: Firestore,
    orgId: string,
    viewer: ArchiveViewer,
    setlistId: string,
): Promise<{ serviceId: string; serviceName: string; byTrack: Record<string, { id: string; title: string; src: string }> } | null> {
    const snap = await db.collection(SERVICES).where("setlistId", "==", setlistId).get()
    const found = snap.docs.filter((d) => serviceShows(d.data() as Doc, orgId, viewer))
    if (found.length === 0) return null
    found.sort((a, b) => (isoOf((b.data() as Doc).startedAt) < isoOf((a.data() as Doc).startedAt) ? -1 : 1))
    const first = found[0]
    const doc = first.data() as Doc
    const svc = { id: first.id, name: str(doc.name) ?? (doc.eventDate as string), eventDate: doc.eventDate as string }
    const byTrack: Record<string, { id: string; title: string; src: string }> = {}
    for (const { item, trackId } of await itemsOfService(db, orgId, viewer, svc)) {
        if (item.kind !== "song" || !trackId || !item.mediaUrl || byTrack[trackId]) continue
        byTrack[trackId] = { id: item.id, title: item.title, src: item.mediaUrl }
    }
    return { serviceId: svc.id, serviceName: svc.name, byTrack }
}

/** The search index for one tenant: names, dates and the titles of shown takes. Small by construction. */
export async function buildArchiveIndex(db: Firestore, orgId: string, viewer: ArchiveViewer): Promise<ArchiveIndex> {
    const services = await listServices(db, orgId, viewer)
    const entries: ArchiveIndex["services"] = []
    for (let i = 0; i < services.length; i += CHUNK) {
        const chunk = services.slice(i, i + CHUNK)
        const done = await Promise.all(
            chunk.map(async ({ id, doc }) => {
                const svc = serviceOf(id, doc, null)
                const items = await itemsOfService(db, orgId, viewer, svc)
                const songs = [...new Set(items.filter((x) => x.item.kind === "song").map((x) => x.item.title))]
                return {
                    id,
                    name: svc.name,
                    eventDate: svc.eventDate,
                    year: svc.year,
                    serviceType: svc.serviceType,
                    songs,
                }
            }),
        )
        entries.push(...done)
    }
    return { v: 1, services: entries }
}

export { serviceOf }
