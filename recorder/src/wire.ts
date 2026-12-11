/**
 * The device contract, mirrored from the app (`src/types/service-recording.ts`
 * and the routes under `src/app/api/recorder/*`). The agent is a separate
 * package with no imports from the app, so the shapes are copied here;
 * `__tests__/wire-mirror.test.ts` fails when the closed lists drift.
 */

export const RECORDER_ACTIONS = [
    "self_check",
    "restart_audio",
    "restart_agent",
    "reboot",
    "retry_uploads",
    "reprocess",
    "update_agent",
] as const
export type RecorderActionName = (typeof RECORDER_ACTIONS)[number]

/** Refused locally while recording. */
export const DISRUPTIVE_ACTIONS: ReadonlySet<RecorderActionName> = new Set(["restart_audio", "restart_agent", "reboot", "update_agent"])
/** The server delivers these once; the agent must never run one twice. */
export const DELIVER_ONCE: ReadonlySet<RecorderActionName> = new Set(["reboot", "restart_agent", "update_agent"])

export const RECORDER_ACK_STATUSES = ["started", "done", "failed", "refused"] as const
export type RecorderAckStatus = (typeof RECORDER_ACK_STATUSES)[number]

export const RECORDER_LOG_SOURCES = ["agent", "reaper", "upload"] as const
export type RecorderLogSource = (typeof RECORDER_LOG_SOURCES)[number]

export const SERVICE_UPLOAD_KINDS = ["stem", "mix", "master", "clip", "peaks", "chapters"] as const
export type ServiceUploadKind = (typeof SERVICE_UPLOAD_KINDS)[number]

export interface RecorderRequest {
    id: string
    tenant: string
    kind: "start" | "stop"
    setlistId?: string
    name?: string
    at: string
    expiresAt: number
    /** A stop only: the other tenants whose recording the app authorised this stop against. Untrusted; the controller checks it. */
    stopFor?: string[]
}

export interface RecorderAction {
    id: string
    tenant: string
    action: RecorderActionName
    serviceRecordingId?: string
    at: string
    expiresAt: number
}

export interface RecorderConfigResponse {
    recorderId: string
    name: string
    site: string
    tenants: Array<{ tenant: string; todayUrl: string | null }>
    requests: RecorderRequest[]
    actions: RecorderAction[]
}

export interface PairResponse {
    recorderId: string
    token: string
    name: string
    site: string
    tenants: string[]
}

export interface SelfCheckItem {
    name: string
    ok: boolean
    detail?: string
}

export interface SelfCheckResult {
    ok: boolean
    items: SelfCheckItem[]
}

/** POST /api/recorder/heartbeat. The agent always sends the four recording fields. */
export interface HeartbeatBody {
    agentVersion: string
    state: string
    recording: boolean
    recordingOrgId: string | null
    nextRecordingAt: string | null
    nextRecordingOrgId: string | null
    freeDiskBytes?: number
    uploadQueue?: { count: number; bytes: number }
    selfCheck?: SelfCheckResult
}

export interface SessionChannel {
    number: number
    name: string
    kept: boolean
}

export interface SessionStartBody {
    action: "start"
    tenant: string
    sessionKey: string
    setlistId?: string
    eventDate: string
    serviceType?: string
    name: string
    startedAt: string
    channels: SessionChannel[]
}

export interface SessionUpdateBody {
    action: "update"
    tenant: string
    serviceRecordingId: string
    endedAt?: string
    state?: "uploaded" | "failed"
    failReason?: string
}

export interface UploadTargetBody {
    tenant: string
    serviceRecordingId: string
    kind: ServiceUploadKind
    channel?: number
    part?: number
    ext: string
    /** A re-cut clip (both or neither): the item and the request's rev. The app names the object. */
    recordingId?: string
    rev?: number
}

export interface UploadSessionBody extends UploadTargetBody {
    size: number
    sha256: string
    crc32c: string
}

export interface AckBody {
    kind: "request" | "action"
    id: string
    status: RecorderAckStatus
    message?: string
}

export interface LogsBody {
    source: RecorderLogSource
    lines: string[]
    tenant?: string
}

/** Server limits the agent keeps under. */
export const LOG_LINE_MAX = 400
export const LOG_LINES_PER_CALL = 200
export const LOG_BYTES_PER_CALL = 64 * 1024
export const MAX_PART = 999
export const SELF_CHECK_ITEMS_MAX = 32
export const SELF_CHECK_DETAIL_MAX = 200
export const ACK_MESSAGE_MAX = 500

// ── Re-cuts: a leader moved an item's start/end; the box cuts its clip again ──

export const RECUT_STATUSES = ["done", "failed"] as const
export type RecutReportStatus = (typeof RECUT_STATUSES)[number]
/** The app marks a re-cut failed after this many `failed` reports. */
export const RECUT_MAX_FAILURES = 5
export const MAX_RECUT_REV = 999_999

/** An open re-cut in the heartbeat answer: ids and seconds only (untrusted; `process/recut.ts` checks it). */
export interface RecorderRecut {
    recordingId: string
    serviceRecordingId: string
    startSec: number
    endSec: number
    rev: number
}

/** POST /api/recorder/recut. */
export interface RecutReportBody {
    recordingId: string
    rev: number
    status: RecutReportStatus
    message?: string
}

/** `today.json`, only the fields the agent reads. */
export interface TodayService {
    setlistId?: unknown
    name?: unknown
    serviceType?: unknown
    eventDate?: unknown
    startsAt?: unknown
}

// ── Processing: the service brief (GET) and the manifest (POST) ──────────
// Both are versioned. The brief is UNTRUSTED input to the box (`process/brief.ts`
// validates and caps it); the manifest is what the box sends once every object
// it names is uploaded and confirmed. Titles in either come only from setlist
// rows or the fixed kind words; transcript text is never in the manifest.

/** Server-side caps the box keeps to (and enforces on what it receives). */
export const BRIEF_MAX_ROWS = 200
export const BRIEF_MAX_CUES = 500
export const BRIEF_MAX_CHANNELS = 64
export const BRIEF_TITLE_MAX = 200

export const BRIEF_ROW_TYPES = ["song", "other"] as const
export type BriefRowType = (typeof BRIEF_ROW_TYPES)[number]

/** One setlist row, in the author's order. Only `song` rows are aligned to music. */
export interface BriefRow {
    trackId: string
    title: string
    type: BriefRowType
    /** Present only when the row has a chart/song record; copied to the manifest item, never guessed. */
    songId?: string
}

/** A wall-clock moment from Overlays (a liturgical cue). `kind: "prayer"` keeps a teaching from being claimed there. */
export interface BriefCue {
    /** Epoch ms (wall clock). */
    atMs: number
    momentId?: string
    title?: string
    kind?: "prayer" | "other"
}

/** GET /api/recorder/brief?service=<serviceRecordingId>. A 404 means "no brief": process without a setlist. */
export interface ServiceBrief {
    v: 1
    serviceType?: string
    /** The teaching's speaker, from the service's own record. Never guessed from audio. */
    speaker?: string
    rows: BriefRow[]
    cues?: BriefCue[]
    channels?: Array<{ number: number; name: string }>
}

export const MANIFEST_VERSION = 1 as const
export const CHAPTER_KINDS = ["song", "teaching", "other"] as const
export type ChapterKind = (typeof CHAPTER_KINDS)[number]
export const ITEM_STATUSES = ["live", "held"] as const
export type ItemStatus = (typeof ITEM_STATUSES)[number]
export const TEACHING_KINDS = ["sermon", "bnei_mitzvah", "short"] as const
export type TeachingKind = (typeof TEACHING_KINDS)[number]

/** An uploaded, confirmed object: the name the app gave it plus the digests the box computed. */
export interface ManifestObject {
    object: string
    size: number
    sha256: string
    crc32c: string
}

export interface ManifestChannel {
    number: number
    name: string
    kept: boolean
    /** Why a channel is not kept: silent for the whole service, or set not-kept in the site config. */
    droppedReason?: "silent" | "config"
    /** Highest sample peak over the service, dBFS; null when the channel had no readable audio. */
    peakDb: number | null
    /** The channel's FLAC stem (kept channels only). */
    stem?: ManifestObject
}

export interface ManifestChapter {
    atSec: number
    title: string
    kind: ChapterKind
    trackId?: string
}

export interface ManifestItem {
    kind: "song" | "teaching"
    title: string
    trackId?: string
    /** Only when the brief gave it. */
    songId?: string
    startSec: number
    endSec: number
    /** 0..1 */
    confidence: number
    status: ItemStatus
    teachingKind?: TeachingKind
    /** Teachings only, and only from the brief. */
    speaker?: string
    clip: ManifestObject
}

export interface ServiceManifest {
    v: typeof MANIFEST_VERSION
    serviceRecordingId: string
    tenant: string
    /** Wall clock, ISO. */
    startedAt: string
    endedAt: string
    loudness: {
        /** Integrated loudness of the un-normalised master, LUFS; null when it could not be measured. */
        masterLufs: number | null
        targetLufs: number
        /** The one linear gain applied to the mix and every clip. */
        mixGainDb: number
        truePeakDb: number | null
    }
    channels: ManifestChannel[]
    chapters: ManifestChapter[]
    items: ManifestItem[]
    mix: ManifestObject
    master: ManifestObject
    peaks: ManifestObject
    chaptersFile: ManifestObject
}

export interface ManifestAnswer {
    ok: true
    state?: string
}
