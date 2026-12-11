import "server-only"

import type { Firestore } from "firebase-admin/firestore"
import { z } from "zod"

import { S as ARCHIVE_WORDS } from "@/lib/archive/ui-strings"
import { releaseRuleOnFor } from "@/lib/org/config-code"
import { cleanTitle, loadServiceSetlist, type ServiceSetlist } from "@/lib/service-recordings/brief"
import { MAX_CHANNEL, SERVICE_ITEM_ID_RE, SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { logger } from "@/lib/logger"
import { unpublishItem } from "@/lib/service-recordings/release"
import { SERVICE_RECORDINGS, STEMS, humanEdited, nowIso, recordingPrivateRef } from "@/lib/service-recordings/store"
import { CRC32C_RE, SHA256_RE } from "@/lib/service-recordings/upload"
import type {
    Recorder,
    RecordingPrivateMedia,
    ServiceMediaObject,
    ServiceRecording,
    ServiceRecordingChannel,
    ServiceRecordingChapter,
    ServiceRecordingState,
    ServiceUploadKind,
} from "@/types/service-recording"
import {
    CHAPTER_KINDS,
    ITEM_STATUSES,
    MANIFEST_VERSION,
    TEACHING_KINDS,
    type ManifestObject,
    type ServiceManifest,
} from "@/types/service-recording-wire"

/**
 * Service recording C2: the manifest the box posts once every object it names
 * is uploaded and confirmed. Validated whole and strictly; every object it
 * names must be one the server itself recorded as confirmed for THIS service,
 * of the expected kind (matched on stored name, size, SHA-256 and CRC32C), so
 * a path in the body is never trusted. Track and song ids survive only when
 * they are on the service's own setlist. Everything is written in one
 * transaction, with deterministic ids, so a repeat yields the same records
 * and a corrected manifest replaces only the items no person has edited.
 */

export const MANIFEST_MAX_BODY = 256 * 1024
export const MANIFEST_MAX_ITEMS = 100
export const MANIFEST_MAX_CHAPTERS = 500
/** A service is never longer than this. */
export const MANIFEST_MAX_SERVICE_SEC = 12 * 60 * 60
/** Rounding room at the end of a service (chapter marks are whole seconds). */
const END_SLACK_SEC = 1

const GiB = 1024 * 1024 * 1024
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/
/** `<tenant>/service/<srec id>/<kind>/<name>.<ext>`, the only shape objectPath() makes. */
const OBJECT_RE = /^[a-z0-9-]{2,40}\/service\/srec-[a-f0-9]{20}\/(?:stem|mix|master|clip|peaks|chapters)\/[a-z0-9-]{1,24}\.[a-z0-9]{1,8}$/
const isoTime = z
    .string()
    .max(40)
    .refine((s) => Number.isFinite(Date.parse(s)), "iso time")

const MObject = z
    .object({
        object: z.string().max(200).regex(OBJECT_RE),
        size: z.number().int().min(1).max(4 * GiB),
        sha256: z.string().regex(SHA256_RE),
        crc32c: z.string().regex(CRC32C_RE),
    })
    .strict()

const sec = z.number().finite().min(0).max(MANIFEST_MAX_SERVICE_SEC)
const db_ = (lo: number, hi: number) => z.number().finite().min(lo).max(hi)
const title = z.string().max(200)

const Channel = z
    .object({
        number: z.number().int().min(1).max(MAX_CHANNEL),
        name: z.string().max(40),
        kept: z.boolean(),
        droppedReason: z.enum(["silent", "config"]).optional(),
        peakDb: db_(-200, 20).nullable(),
        stem: MObject.optional(),
    })
    .strict()
    .refine((c) => (c.kept ? c.stem !== undefined && c.droppedReason === undefined : c.stem === undefined), "stem iff kept")

const Chapter = z
    .object({
        atSec: sec,
        title,
        kind: z.enum(CHAPTER_KINDS),
        trackId: z.string().regex(ID_RE).optional(),
    })
    .strict()

const Item = z
    .object({
        kind: z.enum(["song", "teaching"]),
        title,
        trackId: z.string().regex(ID_RE).optional(),
        songId: z.string().regex(ID_RE).optional(),
        startSec: sec,
        endSec: sec,
        confidence: z.number().finite().min(0).max(1),
        status: z.enum(ITEM_STATUSES),
        teachingKind: z.enum(TEACHING_KINDS).optional(),
        speaker: z.string().max(80).optional(),
        clip: MObject,
    })
    .strict()
    .refine((i) => i.startSec < i.endSec, "start before end")
    .refine((i) => (i.kind === "teaching" ? i.teachingKind !== undefined : i.teachingKind === undefined && i.speaker === undefined), "teaching fields")

export const ManifestBody = z
    .object({
        v: z.literal(MANIFEST_VERSION),
        serviceRecordingId: z.string().regex(SERVICE_RECORDING_ID_RE),
        tenant: z.string().max(40),
        startedAt: isoTime,
        endedAt: isoTime,
        loudness: z
            .object({
                masterLufs: db_(-100, 10).nullable(),
                targetLufs: db_(-70, 0),
                mixGainDb: db_(-60, 60),
                truePeakDb: db_(-100, 20).nullable(),
            })
            .strict(),
        channels: z.array(Channel).max(MAX_CHANNEL),
        chapters: z.array(Chapter).max(MANIFEST_MAX_CHAPTERS),
        items: z.array(Item).max(MANIFEST_MAX_ITEMS),
        mix: MObject,
        master: MObject,
        peaks: MObject,
        chaptersFile: MObject,
    })
    .strict()
    .superRefine((m, ctx) => {
        const bad = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message })
        const dur = (Date.parse(m.endedAt) - Date.parse(m.startedAt)) / 1000
        if (!(dur > 0) || dur > MANIFEST_MAX_SERVICE_SEC) return bad("service length")
        const end = dur + END_SLACK_SEC
        if (new Set(m.channels.map((c) => c.number)).size !== m.channels.length) bad("channel numbers repeat")
        for (let i = 0; i < m.chapters.length; i++) {
            if (m.chapters[i].atSec > end) bad("chapter after the end")
            if (i > 0 && m.chapters[i].atSec < m.chapters[i - 1].atSec) bad("chapters out of order")
        }
        for (let i = 0; i < m.items.length; i++) {
            if (m.items[i].endSec > end) bad("item after the end")
            if (i > 0 && m.items[i].startSec < m.items[i - 1].startSec) bad("items out of order")
        }
        const objects = [m.mix, m.master, m.peaks, m.chaptersFile, ...m.items.map((i) => i.clip), ...m.channels.flatMap((c) => (c.stem ? [c.stem] : []))]
        if (new Set(objects.map((o) => o.object)).size !== objects.length) bad("an object is named twice")
        for (const o of objects) if (!o.object.includes(`/service/${m.serviceRecordingId}/`)) bad("object of another service")
    })

export type ParsedManifest = z.infer<typeof ManifestBody>

/** States from which a manifest is taken (the box posts before it marks the session uploaded). */
const MANIFEST_STATES: ReadonlySet<ServiceRecordingState> = new Set(["recording", "uploaded", "processed", "released"])

/** The deterministic id of item `index` (0-based) of a service. */
export function serviceItemId(serviceRecordingId: string, index: number): string {
    return `${serviceRecordingId}-i${String(index + 1).padStart(3, "0")}`
}
export { SERVICE_ITEM_ID_RE }

export function serviceItemIngestKey(serviceRecordingId: string, index: number): string {
    return `svc:${serviceRecordingId}:${index + 1}`
}

export { humanEdited, recordingPrivateRef }

/**
 * Words the box may write itself. Free text from the box is never stored: an
 * item or chapter that matches no setlist row gets a fixed word, unless its
 * title is one of the box's own fixed patterns (a teaching: its kind word and
 * the service date, as recorder/src/process/analysis.ts writes it; a gap
 * chapter: "Music" or "Spoken").
 */
const TEACHING_WORD: Record<string, string> = { sermon: "Sermon", bnei_mitzvah: "B'nei Mitzvah speech", short: "Short teaching" }
const GAP_CHAPTER_TITLES: ReadonlySet<string> = new Set(["Music", "Spoken"])
const CHAPTER_WORD: Record<string, string> = { song: ARCHIVE_WORDS.untitledTake, teaching: ARCHIVE_WORDS.untitledTeaching, other: "Chapter" }

/** The box's teaching title when it is exactly `<kind word> <service date>` (optionally ` (n)`), else null. */
function boxTeachingTitle(title: string, eventDate: string, teachingKind?: string): string | null {
    const t = cleanTitle(title)
    const words = teachingKind ? [TEACHING_WORD[teachingKind]] : Object.values(TEACHING_WORD)
    for (const w of words) {
        if (!w) continue
        const rest = t.startsWith(`${w} `) ? t.slice(w.length + 1) : null
        if (rest !== null && /^\d{4}-\d{2}-\d{2}(?: \([1-9]\d?\))?$/.test(rest) && rest.slice(0, 10) === eventDate) return t
    }
    return null
}

function sameObject(stored: ServiceMediaObject | undefined, m: ManifestObject): boolean {
    return !!stored && stored.object === m.object && stored.size === m.size && stored.sha256 === m.sha256 && stored.crc32c === m.crc32c
}

function kindPrefix(svc: ServiceRecording, kind: ServiceUploadKind): string {
    return `${svc.orgId}/service/${svc.id}/${kind}/`
}

/** The stored record of a confirmed upload of `kind` that is exactly `m`, or null. */
function confirmedExtra(svc: ServiceRecording, kind: "clip" | "peaks" | "chapters", m: ManifestObject): ServiceMediaObject | null {
    if (!m.object.startsWith(kindPrefix(svc, kind))) return null
    return (svc.extras ?? []).find((e) => e.kind === kind && sameObject(e, m)) ?? null
}

export type ManifestOutcome =
    | { ok: true; serviceRecordingId: string; seq: number; written: number; keptEdited: number; removed: number }
    | { ok: false; error: string; status: number }

const refuse = (error: string, status: number): ManifestOutcome => ({ ok: false, error, status })

interface Plan {
    items: Array<{ id: string; doc: Record<string, unknown>; media: RecordingPrivateMedia }>
    chapters: ServiceRecordingChapter[]
    channels: ServiceRecordingChannel[]
}

/**
 * A kept (person-edited) item keeps its chapter too: the mark the box sent for it takes the item's
 * stored title, row and start, so a second manifest never puts the box's word back in the player.
 */
function keepEditedChapter(chapters: ServiceRecordingChapter[], boxDoc: Record<string, unknown>, prev: Record<string, unknown>): void {
    const boxStart = (boxDoc.source as { startSec?: unknown } | undefined)?.startSec
    if (typeof boxStart !== "number" || typeof prev.title !== "string" || !prev.title) return
    const teaching = boxDoc.kind === "teaching"
    let best = -1
    let gap = Infinity
    chapters.forEach((c, i) => {
        const kind = c.kind ?? "song"
        if (teaching ? kind !== "teaching" : kind === "teaching" || kind === "other") return
        const d = Math.abs(c.atSec - boxStart)
        if (d <= 2 && d < gap) {
            gap = d
            best = i
        }
    })
    if (best < 0) return
    const { trackId: _was, ...rest } = chapters[best]
    void _was
    const start = (prev.source as { startSec?: unknown } | undefined)?.startSec
    chapters[best] = {
        ...rest,
        title: prev.title,
        ...(typeof prev.trackId === "string" && prev.trackId ? { trackId: prev.trackId } : {}),
        ...(typeof start === "number" ? { atSec: start } : {}),
    }
}

function planRecords(svc: ServiceRecording, m: ParsedManifest, setlist: ServiceSetlist, clips: ServiceMediaObject[], forceHeld: boolean, recorderId: string): Plan {
    const songIds = new Set(setlist.rows.flatMap((r) => (r.songId ? [r.songId] : [])))
    const items = m.items.map((it, i) => {
        const row = it.trackId ? setlist.byTrack.get(it.trackId) : undefined
        let songId: string | undefined
        if (it.songId) songId = row ? (row.songId === it.songId ? it.songId : undefined) : songIds.has(it.songId) ? it.songId : undefined
        const speaker = it.kind === "teaching" && it.speaker && setlist.rabbi && cleanTitle(it.speaker, 80) === setlist.rabbi ? setlist.rabbi : undefined
        // No setlist row: the box's title is never kept (a teaching keeps only its fixed pattern), and the item is held.
        const boxTitle = row ? null : it.kind === "teaching" ? boxTeachingTitle(it.title, svc.eventDate, it.teachingKind) : null
        const unmatched = !row && boxTitle === null
        const clip = clips[i]
        const id = serviceItemId(svc.id, i)
        const doc: Record<string, unknown> = {
            orgId: svc.orgId,
            kind: it.kind,
            title: row?.title ?? boxTitle ?? (it.kind === "teaching" ? ARCHIVE_WORDS.untitledTeaching : ARCHIVE_WORDS.untitledTake),
            serviceRecordingId: svc.id,
            ...(row ? { trackId: row.trackId } : {}),
            ...(songId ? { songId } : {}),
            status: forceHeld || unmatched ? "held" : it.status,
            featured: false,
            source: { startSec: it.startSec, endSec: it.endSec, serviceDate: svc.eventDate, confidence: it.confidence },
            ingestKey: serviceItemIngestKey(svc.id, i),
            ...(it.kind === "teaching" && it.teachingKind ? { teachingKind: it.teachingKind } : {}),
            ...(speaker ? { speaker } : {}),
            createdBy: `recorder:${recorderId}`,
        }
        const media: RecordingPrivateMedia = {
            orgId: svc.orgId,
            serviceRecordingId: svc.id,
            object: clip.object,
            size: clip.size,
            sha256: clip.sha256,
            crc32c: clip.crc32c,
            ext: clip.ext,
        }
        return { id, doc, media }
    })
    const chapters: ServiceRecordingChapter[] = m.chapters.map((c) => {
        const row = c.trackId ? setlist.byTrack.get(c.trackId) : undefined
        const own = cleanTitle(c.title)
        const boxWord = c.kind === "teaching" ? boxTeachingTitle(own, svc.eventDate) : c.kind === "other" && GAP_CHAPTER_TITLES.has(own) ? own : null
        const t = row?.title ?? boxWord ?? CHAPTER_WORD[c.kind]
        return { atSec: c.atSec, title: t, kind: c.kind, ...(row ? { trackId: row.trackId } : {}) }
    })
    const frozen = new Map((svc.channels ?? []).map((c) => [c.number, c]))
    const channels: ServiceRecordingChannel[] = m.channels.map((c) => {
        const was = frozen.get(c.number)
        return {
            number: c.number,
            // The frozen name, else a fixed word: the box's own name is never stored.
            name: was?.name || `Channel ${c.number}`,
            ...(was?.inputId ? { inputId: was.inputId } : {}),
            kept: c.kept,
            ...(c.peakDb !== null ? { peak: c.peakDb } : {}),
            ...(c.droppedReason ? { droppedReason: c.droppedReason } : {}),
        }
    })
    return { items, chapters, channels }
}

/**
 * Validates `m` against the stored service and writes it. Does not release:
 * the caller runs releaseServiceRecording afterwards.
 */
export async function acceptManifest(db: Firestore, recorder: Recorder, m: ParsedManifest): Promise<ManifestOutcome> {
    const ref = db.collection(SERVICE_RECORDINGS).doc(m.serviceRecordingId)
    const snap = await ref.get()
    const svc = snap.exists ? ({ ...(snap.data() as ServiceRecording), id: m.serviceRecordingId }) : null
    if (!svc || svc.recorderId !== recorder.id || svc.orgId !== m.tenant) return refuse("not_found", 404)
    if (!MANIFEST_STATES.has(svc.state)) return refuse("state_locked", 409)

    // Every object: one the server recorded as confirmed for THIS service, of the expected kind.
    if (!m.mix.object.startsWith(kindPrefix(svc, "mix")) || !sameObject(svc.mix, m.mix)) return refuse("unknown_object", 422)
    if (!m.master.object.startsWith(kindPrefix(svc, "master")) || !sameObject(svc.master, m.master)) return refuse("unknown_object", 422)
    if (!confirmedExtra(svc, "peaks", m.peaks) || !confirmedExtra(svc, "chapters", m.chaptersFile)) return refuse("unknown_object", 422)
    const clips: ServiceMediaObject[] = []
    for (const it of m.items) {
        const c = confirmedExtra(svc, "clip", it.clip)
        if (!c) return refuse("unknown_object", 422)
        clips.push(c)
    }
    const kept = m.channels.filter((c) => c.stem)
    if (kept.length) {
        const stems = await ref.collection(STEMS).get()
        const stored = stems.docs.map((d) => d.data() as { orgId?: unknown; channel?: unknown } & ServiceMediaObject)
        for (const c of kept) {
            const s = c.stem!
            if (!s.object.startsWith(kindPrefix(svc, "stem"))) return refuse("unknown_object", 422)
            if (!stored.some((x) => x.orgId === svc.orgId && x.channel === c.number && sameObject(x, s))) return refuse("unknown_object", 422)
        }
    }

    const setlist = await loadServiceSetlist(db, svc)
    const forceHeld = !releaseRuleOnFor(svc.orgId)
    const plan = planRecords(svc, m, setlist, clips, forceHeld, recorder.id)
    const newIds = new Set(plan.items.map((p) => p.id))
    const at = nowIso()

    const outcome = await db.runTransaction(async (tx) => {
        const freshSnap = await tx.get(ref)
        const fresh = freshSnap.exists ? (freshSnap.data() as ServiceRecording) : null
        if (!fresh || fresh.recorderId !== recorder.id || fresh.orgId !== m.tenant) return { outcome: refuse("not_found", 404), unpublish: [] as string[] }
        if (!MANIFEST_STATES.has(fresh.state)) return { outcome: refuse("state_locked", 409), unpublish: [] as string[] }
        const existingSnap = await tx.get(db.collection("recordings").where("serviceRecordingId", "==", svc.id))
        const existing = new Map<string, Record<string, unknown>>()
        for (const d of existingSnap.docs) existing.set(d.id, d.data() as Record<string, unknown>)
        // A manifest with no items for a service that already has items is refused, never applied.
        const ours = [...existing.values()].some((d) => d.orgId === svc.orgId)
        if (plan.items.length === 0 && ours) return { outcome: refuse("empty_manifest", 409), unpublish: [] as string[] }

        const unpublish: string[] = []
        let written = 0
        let keptEdited = 0
        let removed = 0
        let live = 0
        let held = 0
        const chapters = plan.chapters.map((c) => ({ ...c }))
        for (const p of plan.items) {
            const prev = existing.get(p.id)
            if (prev && (prev.orgId !== svc.orgId || humanEdited(prev))) {
                // A person's change (or a row that is not ours) is never overwritten.
                if (prev.orgId === svc.orgId) keepEditedChapter(chapters, p.doc, prev)
                keptEdited++
                if (prev.status === "live") live++
                else held++
                continue
            }
            tx.set(db.collection("recordings").doc(p.id), { ...p.doc, createdAt: typeof prev?.createdAt === "string" ? prev.createdAt : at, updatedAt: at })
            tx.set(recordingPrivateRef(db, p.id), p.media)
            if (typeof prev?.publicMedia === "string" && p.doc.status !== "live") unpublish.push(p.id)
            written++
            if (p.doc.status === "live") live++
            else held++
        }
        // Items of an earlier manifest that this one no longer names: never deleted. They are held (and
        // unpublished below) unless a person edited them; then they are left as they are.
        for (const [id, prev] of existing) {
            if (newIds.has(id) || prev.orgId !== svc.orgId || humanEdited(prev)) continue
            if (typeof prev.ingestKey !== "string" || !prev.ingestKey.startsWith(`svc:${svc.id}:`)) continue
            if (prev.status !== "held" || prev.featured === true) {
                tx.set(db.collection("recordings").doc(id), { ...prev, status: "held", featured: false, updatedAt: at })
            }
            if (typeof prev.publicMedia === "string") unpublish.push(id)
            removed++
            held++
        }
        const seq = (typeof fresh.manifestSeq === "number" ? fresh.manifestSeq : 0) + 1
        const counts = fresh.counts ?? { stems: 0, bytes: 0 }
        tx.update(ref, {
            state: "processed",
            channels: plan.channels,
            chapters: chapters.sort((a, b) => a.atSec - b.atSec),
            loudness: { ...m.loudness },
            counts: { stems: counts.stems ?? 0, bytes: counts.bytes ?? 0, live, held },
            manifestSeq: seq,
            manifestAt: at,
            updatedAt: at,
        })
        return { outcome: { ok: true as const, serviceRecordingId: svc.id, seq, written, keptEdited, removed }, unpublish }
    })
    // Every item this manifest took off `live`: its public copy goes (publicMedia, plan, object).
    // One failure must not leave the rest public.
    for (const id of outcome.unpublish) {
        try {
            await unpublishItem(db, svc.orgId, id)
        } catch {
            logger.warn("[service-recording] manifest: a held item was not unpublished; tried again on the next manifest", { code: "manifest_unpublish_failed", serviceRecordingId: svc.id })
        }
    }
    return outcome.outcome
}
