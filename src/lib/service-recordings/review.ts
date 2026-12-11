import "server-only"

import type { Firestore } from "firebase-admin/firestore"
import { z } from "zod"

import { isoOf } from "@/lib/archive/read"
import { logger } from "@/lib/logger"
import { hasTenantRole, type TenantAccess } from "@/lib/org/access"
import { recordingReleaseFor, releaseRuleOnFor } from "@/lib/org/config-code"
import { hasFeature } from "@/lib/org/features"
import { requestOrg } from "@/lib/org/request-org"
import { getServerUser } from "@/lib/server-auth"
import { cleanTitle, loadServiceSetlist } from "@/lib/service-recordings/brief"
import { MANIFEST_MAX_SERVICE_SEC, SERVICE_ITEM_ID_RE } from "@/lib/service-recordings/manifest"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { releaseServiceRecording, unpublishItem } from "@/lib/service-recordings/release"
import { privateMediaBucket, readSmallObject, signedReadUrl } from "@/lib/service-recordings/storage"
import { RECUTS, RETENTION_MS, SERVICE_RECORDINGS, STEMS, nowIso, recorderSub } from "@/lib/service-recordings/store"
import { RECORDER_ID_RE } from "@/lib/service-recordings/tokens"
import { MIN_ITEM_SEC, needsTitle, sortReviewItems, type ReviewItem, type ReviewPage, type ReviewPeaks, type ReviewQueueEntry, type StemRow } from "@/lib/service-recordings/review-types"
import {
    RECUT_ACTION,
    type RecordingRecut,
    type ServiceMediaObject,
    type ServiceRecording,
    type ServiceRecordingChapter,
    type ServiceRecordingStem,
    type StoredRecutRequest,
} from "@/types/service-recording"

/**
 * Service recording D2: the leaders' review screen, the stems list and their
 * routes. Every entry point here answers null / not_found for "not yours" and
 * "does not exist" alike: the service's own orgId (strict, no default) must
 * be the caller's tenant, and every id is checked against its pattern before
 * it is used in a path.
 *
 * Who: a band leader or admin of the host tenant (review); for stems also a
 * sound engineer of that tenant. Role first, then the `serviceRecordings`
 * flag, as the MCP gate does.
 *
 * Release and hide go through release.ts only (releaseServiceRecording with
 * `manual`, unpublishItem). A boundary change saves the new start/end, moves
 * the item's chapter mark, holds the item and leaves a `recut` request for the
 * recorder that cut it; nothing is cut on the server.
 *
 * A take that matched no setlist row is stored by the manifest as "Untitled
 * take", held, never with the box's own title. A leader may give it a typed
 * title (`rename` with `title`): it is stored with the `titleTyped` marker
 * (who, when) and stays linked to no song (no trackId, no songId, never
 * featured). Release refuses such a take until it has a typed title or a row.
 */

const FEATURE = "serviceRecordings" as const
export const REVIEW_AUDIO_TTL_MS = 10 * 60 * 1000
/** A peaks file is a few hundred KB for a long service; anything much bigger is not read. */
export const PEAKS_MAX_BYTES = 8 * 1024 * 1024
const PEAKS_MAX_BINS = 200_000
export const STEM_ID_RE = /^ch\d{2}(?:-p\d{3})?$/
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
export const TEACHING_TITLE_MAX = 120
/** A leader-typed title of a take that matched no setlist row: same limit as a teaching's. */
export const TAKE_TITLE_MAX = TEACHING_TITLE_MAX

export type ReviewNeed = "leader" | "staff"

export interface Reviewer {
    orgId: string
    uid: string
}

/** From the session cookie (pages, audio and download links). Null for anyone else; never throws. */
export async function sessionReviewer(need: ReviewNeed): Promise<Reviewer | null> {
    try {
        const { orgId } = await requestOrg()
        const user = await getServerUser()
        if (!user || user.orgId !== orgId) return null
        if (!(user.isBandLeader || (need === "staff" && user.isSoundEngineer))) return null
        if (!(await hasFeature(orgId, FEATURE))) return null
        return { orgId, uid: user.uid }
    } catch {
        return null
    }
}

/** From a verified bearer (the item actions). Band leader or admin of the host tenant, flag on. */
export async function bearerReviewer(auth: { uid: string; orgId: string; access: TenantAccess }): Promise<Reviewer | null> {
    if (!hasTenantRole(auth.access, "band_leader")) return null
    if (!(await hasFeature(auth.orgId, FEATURE))) return null
    return { orgId: auth.orgId, uid: auth.uid }
}

type Doc = Record<string, unknown>

/** The service, only when it is this tenant's (strict). */
export async function ownService(db: Firestore, orgId: string, id: unknown): Promise<ServiceRecording | null> {
    if (typeof id !== "string" || !SERVICE_RECORDING_ID_RE.test(id)) return null
    const snap = await db.collection(SERVICE_RECORDINGS).doc(id).get()
    if (!snap.exists) return null
    const svc = { ...(snap.data() as ServiceRecording), id }
    return svc.orgId === orgId ? svc : null
}

function prefix(svc: ServiceRecording, kind: string): string {
    return `${svc.orgId}/service/${svc.id}/${kind}/`
}

function mixObject(svc: ServiceRecording): string | null {
    const o = svc.mix?.object
    return typeof o === "string" && o.startsWith(prefix(svc, "mix")) ? o : null
}

/** The whole-mix peaks file: the newest `peaks` extra with no channel, under this service's own prefix. */
function peaksObject(svc: ServiceRecording): string | null {
    const all = (Array.isArray(svc.extras) ? svc.extras : []).filter(
        (e: ServiceMediaObject) => e?.kind === "peaks" && e.channel === undefined && e.ext === "json" && typeof e.object === "string" && e.object.startsWith(prefix(svc, "peaks")),
    )
    return all.length ? all[all.length - 1].object : null
}

function serviceSeconds(svc: ServiceRecording, items: Array<{ endSec: number }>): number {
    const a = Date.parse(isoOf(svc.startedAt))
    const b = Date.parse(isoOf(svc.endedAt))
    const fromTimes = Number.isFinite(a) && Number.isFinite(b) && b > a ? (b - a) / 1000 : 0
    const fromItems = items.reduce((m, i) => Math.max(m, i.endSec), 0)
    return Math.min(MANIFEST_MAX_SERVICE_SEC, Math.max(fromTimes, fromItems, MIN_ITEM_SEC))
}

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null)
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null)

/** The marker a leader-typed take title carries: who typed it and when. Anything else is not a typed title. */
export function hasTypedTitle(d: Doc): boolean {
    const t = d.titleTyped as { by?: unknown; at?: unknown } | undefined
    return d.kind !== "teaching" && !str(d.trackId) && !!t && typeof t.by === "string" && t.by !== "" && typeof t.at === "string" && !!str(d.title)
}

function reviewItemOf(id: string, d: Doc): ReviewItem {
    const source = (d.source ?? {}) as Doc
    const recut = d.recut as Partial<RecordingRecut> | undefined
    const startSec = Math.max(0, num(source.startSec) ?? 0)
    return {
        id,
        kind: d.kind === "teaching" ? "teaching" : "song",
        title: str(d.title) ?? "",
        status: d.status === "live" ? "live" : d.status === "hidden" ? "hidden" : "held",
        startSec,
        endSec: Math.max(startSec, num(source.endSec) ?? startSec),
        confidence: num(source.confidence),
        trackId: str(d.trackId),
        songId: str(d.songId),
        recutPending: recut?.status === "pending",
        recutFailed: recut?.status === "pending" && recut.failed === true,
        titleTyped: hasTypedTitle(d),
    }
}

/** The review screen's data, or null (not this tenant's, or no such service). */
export async function getReviewPage(db: Firestore, orgId: string, id: string): Promise<ReviewPage | null> {
    const svc = await ownService(db, orgId, id)
    if (!svc) return null
    const [setlist, snap] = await Promise.all([loadServiceSetlist(db, svc), db.collection("recordings").where("serviceRecordingId", "==", svc.id).get()])
    const items: ReviewItem[] = []
    for (const d of snap.docs) {
        const data = d.data() as Doc
        if (data.orgId !== orgId || !SERVICE_ITEM_ID_RE.test(d.id)) continue
        items.push(reviewItemOf(d.id, data))
    }
    return {
        service: { id: svc.id, name: str(svc.name) ?? svc.eventDate, eventDate: svc.eventDate, state: svc.state },
        release: recordingReleaseFor(orgId),
        ruleOn: releaseRuleOnFor(orgId),
        durationSec: Math.ceil(serviceSeconds(svc, items)),
        hasMix: !!mixObject(svc),
        hasPeaks: !!peaksObject(svc),
        rows: setlist.rows.map((r) => ({ trackId: r.trackId, title: r.title, songId: r.songId ?? null })),
        items: sortReviewItems(items),
    }
}

/** The peaks file as the box writes it (`{v:1, durationSec, binSec, peaks}`), checked and clamped; null when it is not that. */
export function parsePeaks(bytes: Uint8Array): ReviewPeaks | null {
    let j: unknown
    try {
        j = JSON.parse(new TextDecoder().decode(bytes))
    } catch {
        return null
    }
    const o = j as { durationSec?: unknown; binSec?: unknown; peaks?: unknown }
    const durationSec = num(o?.durationSec)
    const binSec = num(o?.binSec)
    if (durationSec === null || durationSec <= 0 || durationSec > MANIFEST_MAX_SERVICE_SEC) return null
    if (binSec === null || binSec < 0.05 || binSec > 10) return null
    if (!Array.isArray(o.peaks) || o.peaks.length > PEAKS_MAX_BINS || o.peaks.length > Math.ceil(durationSec / binSec) + 8) return null
    const peaks = o.peaks.map((v) => (typeof v === "number" && Number.isFinite(v) ? Math.min(1000, Math.max(0, Math.round(v))) : 0))
    return { durationSec, binSec, peaks }
}

export async function readReviewPeaks(db: Firestore, orgId: string, id: string): Promise<ReviewPeaks | null> {
    const svc = await ownService(db, orgId, id)
    const object = svc ? peaksObject(svc) : null
    const bucket = privateMediaBucket()
    if (!object || !bucket) return null
    try {
        const bytes = await readSmallObject(bucket, object, PEAKS_MAX_BYTES)
        return bytes ? parsePeaks(bytes) : null
    } catch {
        logger.warn("[service-recording] review peaks read failed", { code: "review_peaks_failed", serviceRecordingId: svc!.id })
        return null
    }
}

/** A 10-minute signed link to the service's whole mix, for its leaders, in any state. Null otherwise. */
export async function reviewMixTarget(db: Firestore, orgId: string, id: string): Promise<string | null> {
    const svc = await ownService(db, orgId, id)
    const object = svc ? mixObject(svc) : null
    const bucket = privateMediaBucket()
    if (!object || !bucket) return null
    return signedReadUrl(bucket, object, REVIEW_AUDIO_TTL_MS)
}

// ── stems ─────────────────────────────────────────────────────────────────

function stemOk(svc: ServiceRecording, docId: string, s: Partial<ServiceRecordingStem>): s is ServiceRecordingStem {
    return STEM_ID_RE.test(docId) && s.orgId === svc.orgId && typeof s.object === "string" && s.object.startsWith(prefix(svc, "stem")) && typeof s.channel === "number"
}

/** The service's stored channels: frozen name, level, size. Never an object name. */
export async function listStems(db: Firestore, orgId: string, id: string): Promise<StemRow[] | null> {
    const svc = await ownService(db, orgId, id)
    if (!svc) return null
    const frozen = new Map((Array.isArray(svc.channels) ? svc.channels : []).map((c) => [c.number, c]))
    const snap = await db.collection(SERVICE_RECORDINGS).doc(svc.id).collection(STEMS).get()
    const out: StemRow[] = []
    for (const d of snap.docs) {
        const s = d.data() as Partial<ServiceRecordingStem>
        if (!stemOk(svc, d.id, s)) continue
        const ch = frozen.get(s.channel)
        out.push({
            id: d.id,
            channel: s.channel,
            name: cleanTitle(ch?.name, 40) || cleanTitle(s.name, 40) || `Channel ${s.channel}`,
            part: typeof s.part === "number" ? s.part : null,
            peakDb: num(ch?.peak),
            size: num(s.size) ?? 0,
            cold: typeof s.storageClass === "string" && s.storageClass !== "STANDARD",
        })
    }
    return out.sort((a, b) => a.channel - b.channel || (a.part ?? 0) - (b.part ?? 0))
}

/** A 10-minute signed download link for one stem, or null. */
export async function stemTarget(db: Firestore, orgId: string, id: string, stemId: string): Promise<string | null> {
    if (!STEM_ID_RE.test(stemId)) return null
    const svc = await ownService(db, orgId, id)
    if (!svc) return null
    const snap = await db.collection(SERVICE_RECORDINGS).doc(svc.id).collection(STEMS).doc(stemId).get()
    const s = snap.exists ? (snap.data() as Partial<ServiceRecordingStem>) : null
    const bucket = privateMediaBucket()
    if (!s || !stemOk(svc, stemId, s) || !bucket) return null
    const ext = /\.([a-z0-9]{1,8})$/.exec(s.object)?.[1] ?? "wav"
    return signedReadUrl(bucket, s.object, REVIEW_AUDIO_TTL_MS, { downloadName: `${stemId}.${ext}` })
}

// ── item actions ──────────────────────────────────────────────────────────

export const ItemActionBody = z.union([
    z.object({ action: z.literal("release") }).strict(),
    z.object({ action: z.literal("hide") }).strict(),
    z.object({ action: z.literal("rename"), trackId: z.string().regex(ID_RE) }).strict(),
    z.object({ action: z.literal("rename"), title: z.string().max(400) }).strict(),
    z
        .object({
            action: z.literal("bounds"),
            startSec: z.number().finite().min(0).max(MANIFEST_MAX_SERVICE_SEC),
            endSec: z.number().finite().min(0).max(MANIFEST_MAX_SERVICE_SEC),
        })
        .strict(),
])
export type ItemActionInput = z.infer<typeof ItemActionBody>

export type ItemActionOutcome =
    | { ok: true; item: ReviewItem; released?: boolean }
    | { ok: false; code: "not_found" | "recut_pending" | "not_ready" | "invalid_argument" | "not_on_setlist" | "no_recorder" | "needs_title"; status: number }

const NF = { ok: false as const, code: "not_found" as const, status: 404 }

function without(d: Doc, ...keys: string[]): Doc {
    const out = { ...d }
    for (const k of keys) delete out[k]
    return out
}

/** The chapter mark that stands for this item: its row's mark nearest its old start, else an unrowed mark of its kind within 2 s. */
function chapterIndex(chapters: ServiceRecordingChapter[], item: ReviewItem): number {
    let best = -1
    let gap = Infinity
    chapters.forEach((c, i) => {
        const same = item.trackId ? c.trackId === item.trackId : !c.trackId && (c.kind ?? "song") === item.kind
        const d = Math.abs(c.atSec - item.startSec)
        if (!same || (!item.trackId && d > 2)) return
        if (d < gap) {
            gap = d
            best = i
        }
    })
    return best
}

async function unpublishTwice(db: Firestore, org: string, recordingId: string): Promise<void> {
    // Safe to repeat; tried twice, then logged (the next release run retries the orphan).
    try {
        await unpublishItem(db, org, recordingId).catch(() => unpublishItem(db, org, recordingId))
    } catch {
        logger.warn("[service-recording] review: unpublish did not finish", { code: "review_unpublish_failed", recordingId })
    }
}

/**
 * One leader action on one item of one service. The caller has passed
 * bearerReviewer. Everything is re-read here: the service must be the
 * caller's tenant's, the item that service's and that tenant's.
 */
export async function runItemAction(db: Firestore, who: Reviewer, serviceId: string, recordingId: string, input: ItemActionInput): Promise<ItemActionOutcome> {
    const org = who.orgId
    if (!SERVICE_ITEM_ID_RE.test(recordingId)) return NF
    const svc = await ownService(db, org, serviceId)
    if (!svc) return NF
    const ref = db.collection("recordings").doc(recordingId)
    const svcRef = db.collection(SERVICE_RECORDINGS).doc(svc.id)
    const at = nowIso()
    const stamp = { editedBy: who.uid, editedAt: at }
    const mine = (r: Doc | null): r is Doc => !!r && r.orgId === org && r.serviceRecordingId === svc.id

    const first = await ref.get()
    const before = first.exists ? (first.data() as Doc) : null
    if (!mine(before)) return NF

    if (input.action === "release") {
        const out = await db.runTransaction(async (tx) => {
            const [s, vs] = [await tx.get(ref), await tx.get(svcRef)]
            const r = s.exists ? (s.data() as Doc) : null
            const v = vs.exists ? (vs.data() as ServiceRecording) : null
            if (!mine(r) || !v || v.orgId !== org) return "nf" as const
            // Only a service whose processing finished has anything to release.
            if (v.state !== "processed" && v.state !== "released") return "not_ready" as const
            if ((r.recut as RecordingRecut | undefined)?.status === "pending") return "recut" as const
            // A take that matched no row is released only with a leader's typed title (the box's own title is never kept).
            if (needsTitle(reviewItemOf(recordingId, r))) return "needs_title" as const
            tx.set(ref, { ...r, status: "live", ...stamp })
            return { ...r, status: "live" }
        })
        if (out === "nf") return NF
        if (out === "recut") return { ok: false, code: "recut_pending", status: 409 }
        if (out === "not_ready") return { ok: false, code: "not_ready", status: 409 }
        if (out === "needs_title") return { ok: false, code: "needs_title", status: 409 }
        // The item is approved. Publishing is the release rule's job and follows its switch: with the
        // rule off nothing is copied or shown and `released` is false; with it on, this run adds the item.
        const rel = await releaseServiceRecording(db, svc.id, org)
        if (!rel.ok) logger.warn("[service-recording] review: release did not finish", { code: `review_release_${rel.error}`, serviceRecordingId: svc.id })
        return { ok: true, item: reviewItemOf(recordingId, out), released: rel.ok && rel.released }
    }

    if (input.action === "hide") {
        const out = await db.runTransaction(async (tx) => {
            const s = await tx.get(ref)
            const r = s.exists ? (s.data() as Doc) : null
            if (!mine(r)) return null
            const next = { ...r, status: "hidden", featured: false, ...stamp }
            tx.set(ref, next)
            return next
        })
        if (!out) return NF
        await unpublishTwice(db, org, recordingId)
        return { ok: true, item: reviewItemOf(recordingId, out) }
    }

    if (input.action === "rename") {
        let patch: Doc
        let chapter: { title: string; trackId?: string }
        // Fields the new name replaces: a row clears a typed title; a typed title clears any song link.
        let drop: string[] = []
        if ("trackId" in input) {
            if (before.kind === "teaching") return { ok: false, code: "invalid_argument", status: 400 }
            const row = (await loadServiceSetlist(db, svc)).byTrack.get(input.trackId)
            if (!row) return { ok: false, code: "not_on_setlist", status: 404 }
            patch = { title: row.title, trackId: row.trackId, ...(row.songId ? { songId: row.songId } : {}) }
            chapter = { title: row.title, trackId: row.trackId }
            drop = ["titleTyped", ...(row.songId ? [] : ["songId"])]
        } else if (before.kind === "teaching") {
            const title = cleanTitle(input.title, TEACHING_TITLE_MAX)
            if (!title) return { ok: false, code: "invalid_argument", status: 400 }
            patch = { title }
            chapter = { title }
        } else {
            // A take: only one that matched no setlist row takes a typed title; it stays linked to no song.
            const title = cleanTitle(input.title, TAKE_TITLE_MAX)
            if (str(before.trackId) || !title) return { ok: false, code: "invalid_argument", status: 400 }
            patch = { title, titleTyped: { by: who.uid, at }, featured: false }
            chapter = { title }
            drop = ["songId"]
        }
        const out = await db.runTransaction(async (tx) => {
            const [s, vs] = [await tx.get(ref), await tx.get(svcRef)]
            const r = s.exists ? (s.data() as Doc) : null
            const v = vs.exists ? (vs.data() as ServiceRecording) : null
            if (!mine(r) || !v || v.orgId !== org) return null
            // Re-checked on the fresh row: a take renamed to a row meanwhile takes no typed title.
            if ("titleTyped" in patch && (r.kind === "teaching" || str(r.trackId))) return "invalid" as const
            const songChanged = (patch.songId ?? null) !== (r.songId ?? null) && ("trackId" in patch || "titleTyped" in patch)
            const next = { ...without(r, ...drop), ...patch, ...(songChanged ? { featured: false } : {}), ...stamp }
            tx.set(ref, next)
            const chapters = Array.isArray(v.chapters) ? [...v.chapters] : []
            const i = chapterIndex(chapters, reviewItemOf(recordingId, r))
            if (i >= 0) {
                chapters[i] = { ...chapters[i], ...chapter }
                tx.update(svcRef, { chapters, updatedAt: at })
            }
            return next
        })
        if (!out) return NF
        if (out === "invalid") return { ok: false, code: "invalid_argument", status: 400 }
        return { ok: true, item: reviewItemOf(recordingId, out) }
    }

    // bounds
    const startSec = Math.round(input.startSec)
    const endSec = Math.round(input.endSec)
    const current = reviewItemOf(recordingId, before)
    const limit = Math.ceil(serviceSeconds(svc, [current])) + 1
    if (!(startSec >= 0 && endSec - startSec >= MIN_ITEM_SEC && endSec <= limit)) return { ok: false, code: "invalid_argument", status: 400 }
    const recorderId = svc.recorderId
    if (typeof recorderId !== "string" || !RECORDER_ID_RE.test(recorderId)) return { ok: false, code: "no_recorder", status: 409 }
    if (startSec === current.startSec && endSec === current.endSec) return { ok: true, item: current }
    const recutRef = recorderSub(db, recorderId, RECUTS).doc(recordingId)
    const out = await db.runTransaction(async (tx) => {
        const [s, vs, rs] = [await tx.get(ref), await tx.get(svcRef), await tx.get(recutRef)]
        const r = s.exists ? (s.data() as Doc) : null
        const v = vs.exists ? (vs.data() as ServiceRecording) : null
        if (!mine(r) || !v || v.orgId !== org) return null
        const prevRecut = rs.exists ? (rs.data() as StoredRecutRequest) : null
        const rev = (prevRecut && prevRecut.orgId === org && typeof prevRecut.rev === "number" ? prevRecut.rev : 0) + 1
        const recut: RecordingRecut = { status: "pending", startSec, endSec, rev, requestedAt: at }
        const source = { ...((r.source ?? {}) as Doc), startSec, endSec }
        // Held until the new clip lands (a hidden item stays hidden); never featured meanwhile.
        const next = { ...r, source, status: r.status === "hidden" ? "hidden" : "held", featured: false, recut, ...stamp }
        tx.set(ref, next)
        const request: StoredRecutRequest = {
            id: recordingId,
            orgId: org,
            recorderId,
            action: RECUT_ACTION,
            serviceRecordingId: svc.id,
            recordingId,
            startSec,
            endSec,
            rev,
            requestedBy: who.uid,
            via: "app",
            createdAt: at,
            status: "open",
            expireAt: new Date(Date.parse(at) + RETENTION_MS),
        }
        tx.set(recutRef, request)
        const chapters = Array.isArray(v.chapters) ? [...v.chapters] : []
        const i = chapterIndex(chapters, reviewItemOf(recordingId, r))
        if (i >= 0) {
            chapters[i] = { ...chapters[i], atSec: startSec }
            chapters.sort((a, b) => a.atSec - b.atSec)
            tx.update(svcRef, { chapters, updatedAt: at })
        }
        return { next, wasPublic: typeof r.publicMedia === "string" }
    })
    if (!out) return NF
    // A live item's public copy is the old cut: it goes now.
    if (out.wasPublic || before.status === "live") await unpublishTwice(db, org, recordingId)
    return { ok: true, item: reviewItemOf(recordingId, out.next) }
}

// ── the leaders' queue on the Archive list ────────────────────────────────

/** This tenant's processed or released services, newest first, with how many items the last manifest held. */
export async function reviewQueue(db: Firestore, orgId: string, max = 30): Promise<ReviewQueueEntry[]> {
    const snap = await db.collection(SERVICE_RECORDINGS).where("orgId", "==", orgId).where("state", "in", ["processed", "released"]).get()
    const out: ReviewQueueEntry[] = []
    for (const d of snap.docs) {
        const s = d.data() as ServiceRecording
        if (s.orgId !== orgId || !SERVICE_RECORDING_ID_RE.test(d.id) || typeof s.eventDate !== "string") continue
        const held = num(s.counts?.held) ?? 0
        if (s.state === "released" && held === 0) continue
        out.push({ id: d.id, name: str(s.name) ?? s.eventDate, eventDate: s.eventDate, held })
    }
    return out.sort((a, b) => (a.eventDate < b.eventDate ? 1 : a.eventDate > b.eventDate ? -1 : a.id.localeCompare(b.id))).slice(0, max)
}
