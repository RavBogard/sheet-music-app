import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { momentIdForUnit } from "@/lib/books/moments"
import { rowOrg } from "@/lib/org/membership"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import { fetchHistory, historyConfigured } from "@/lib/performed/history-client"
import type { ServiceRecording } from "@/types/service-recording"
import {
    BRIEF_MAX_CHANNELS,
    BRIEF_MAX_CUES,
    BRIEF_MAX_ROWS,
    BRIEF_TITLE_MAX,
    type BriefCue,
    type BriefRow,
    type ServiceBrief,
} from "@/types/service-recording-wire"

/**
 * Service recording C2: what the box learns about a service before it cuts it.
 * Titles and names only: no chart bytes, no notes, no liturgical text.
 *
 * The only setlist ever read is the one stored on the service record (set at
 * session start after checking its tenant), and it is read only when its own
 * orgId is the service's tenant. Rows come from that setlist's tracks of that
 * tenant, in the author's order.
 */

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/

export interface ServiceSetlistRow {
    trackId: string
    title: string
    type: BriefRow["type"]
    songId?: string
    order: number
}

export interface ServiceSetlist {
    /** The setlist's rabbi ("Led by"), when set. */
    rabbi: string | null
    rows: ServiceSetlistRow[]
    byTrack: Map<string, ServiceSetlistRow>
}

const EMPTY: ServiceSetlist = { rabbi: null, rows: [], byTrack: new Map() }

/** Control characters out, trimmed, capped. "" when nothing is left. */
export function cleanTitle(v: unknown, max = BRIEF_TITLE_MAX): string {
    if (typeof v !== "string") return ""
    return v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, max).trim()
}

/** The service's own setlist, or an empty one (no setlist, another tenant's, deleted or missing). */
export async function loadServiceSetlist(db: Firestore, svc: Pick<ServiceRecording, "orgId" | "setlistId">): Promise<ServiceSetlist> {
    const setlistId = svc.setlistId
    if (typeof setlistId !== "string" || !ID_RE.test(setlistId)) return EMPTY
    const snap = await db.collection("setlists").doc(setlistId).get()
    if (!snap.exists) return EMPTY
    const s = snap.data() as Record<string, unknown>
    if (s.orgId !== svc.orgId || s.deletedAt) return EMPTY
    const tracks = await db.collection("tracks").where("setlistId", "==", setlistId).get()
    const rows: ServiceSetlistRow[] = []
    for (const d of tracks.docs) {
        const t = d.data() as Record<string, unknown>
        if (rowOrg(t.orgId) !== svc.orgId || t.deletedAt) continue
        if (!ID_RE.test(d.id)) continue
        const title = cleanTitle(t.title)
        if (!title) continue
        const songId = typeof t.songId === "string" && ID_RE.test(t.songId) ? t.songId : undefined
        const type: BriefRow["type"] = t.type === undefined || t.type === null || t.type === "song" ? "song" : "other"
        rows.push({ trackId: d.id, title, type, ...(songId ? { songId } : {}), order: typeof t.order === "number" && Number.isFinite(t.order) ? t.order : 0 })
    }
    rows.sort((a, b) => a.order - b.order || (a.trackId < b.trackId ? -1 : 1))
    const kept = rows.slice(0, BRIEF_MAX_ROWS)
    const rabbi = cleanTitle(s.rabbi, 80)
    return { rabbi: rabbi || null, rows: kept, byTrack: new Map(kept.map((r) => [r.trackId, r])) }
}

/** The cue window: a little before the recording started to a little after it ended. */
const CUE_LEAD_MS = 5 * 60_000
const CUE_MAX_WINDOW_MS = 24 * 3600_000

/**
 * Overlays cues for the service: when each liturgical moment went on screen,
 * as wall-clock times and moment ids only (no cue wording). The cue history
 * belongs to one Overlays workspace, the default tenant's, so every other
 * tenant gets none. A service still running, an unset connection or a failed
 * read all answer none: the box then cuts from channel activity and the setlist.
 */
export async function overlayCuesFor(svc: Pick<ServiceRecording, "orgId" | "startedAt" | "endedAt">): Promise<BriefCue[]> {
    if (svc.orgId !== DEFAULT_ORG_ID || !historyConfigured()) return []
    const start = Date.parse(svc.startedAt)
    const end = typeof svc.endedAt === "string" ? Date.parse(svc.endedAt) : NaN
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || end - start > CUE_MAX_WINDOW_MS) return []
    const history = await fetchHistory({ since: new Date(start - CUE_LEAD_MS).toISOString(), until: new Date(end + CUE_LEAD_MS).toISOString() })
    if (!history.ok) return []
    const out: BriefCue[] = []
    for (const row of history.rows) {
        const atMs = typeof row.at === "number" ? row.at : Date.parse(row.at)
        if (!Number.isFinite(atMs) || atMs < start - CUE_LEAD_MS || atMs > end + CUE_LEAD_MS) continue
        const moment = row.momentId ?? momentIdForUnit(row.unitId ?? null)
        if (typeof moment !== "string" || !ID_RE.test(moment)) continue
        out.push({ atMs: Math.round(atMs), momentId: moment, kind: "prayer" })
    }
    out.sort((a, b) => a.atMs - b.atMs)
    return out.slice(0, BRIEF_MAX_CUES)
}

export async function buildServiceBrief(db: Firestore, svc: ServiceRecording): Promise<ServiceBrief> {
    const setlist = await loadServiceSetlist(db, svc)
    const channels = (Array.isArray(svc.channels) ? svc.channels : [])
        .filter((c) => Number.isInteger(c?.number) && c.number >= 1 && c.number <= BRIEF_MAX_CHANNELS)
        .map((c) => ({ number: c.number, name: cleanTitle(c.name, 40) }))
        .filter((c) => c.name)
        .slice(0, BRIEF_MAX_CHANNELS)
    const serviceType = typeof svc.serviceType === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(svc.serviceType) ? svc.serviceType : undefined
    return {
        v: 1,
        ...(serviceType ? { serviceType } : {}),
        ...(setlist.rabbi ? { speaker: setlist.rabbi } : {}),
        rows: setlist.rows.map((r) => ({ trackId: r.trackId, title: r.title, type: r.type, ...(r.songId ? { songId: r.songId } : {}) })),
        cues: await overlayCuesFor(svc),
        ...(channels.length ? { channels } : {}),
    }
}
