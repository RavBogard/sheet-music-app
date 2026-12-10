import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { rowOrg } from "@/lib/org/membership"
import type { ServiceRecording } from "@/types/service-recording"
import {
    BRIEF_MAX_CHANNELS,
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

/**
 * Overlays cues for the service. The cue fetch from Overlays is a later slice;
 * until then the box gets none and cuts from channel activity and the setlist.
 */
export async function overlayCuesFor(_svc: Pick<ServiceRecording, "orgId" | "startedAt" | "endedAt">): Promise<BriefCue[]> {
    void _svc
    return []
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
