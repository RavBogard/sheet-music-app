/**
 * Service recording C2: the processing contract between the box and the app.
 *
 * COPIED from the recorder agent's `recorder/src/wire.ts` (ServiceBrief,
 * BriefRow, BriefCue, ManifestObject, ManifestChannel, ManifestChapter,
 * ManifestItem, ServiceManifest and their caps and closed lists). The agent is a
 * separate package and the app never imports from it; change both together.
 *
 * GET /api/recorder/brief answers a ServiceBrief; POST /api/recorder/manifest
 * takes a ServiceManifest. The server validates the manifest strictly
 * (src/lib/service-recordings/manifest.ts) and trusts none of its paths.
 */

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
    /** Present only when the row has a chart/song record. */
    songId?: string
}

/** A wall-clock moment from Overlays (a liturgical cue). */
export interface BriefCue {
    /** Epoch ms (wall clock). */
    atMs: number
    momentId?: string
    title?: string
    kind?: "prayer" | "other"
}

export interface ServiceBrief {
    v: 1
    serviceType?: string
    /** The teaching's speaker, from the service's own record (the setlist's "Led by"). */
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
    droppedReason?: "silent" | "config"
    /** dBFS; null when the channel had no readable audio. */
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
    songId?: string
    startSec: number
    endSec: number
    /** 0..1 */
    confidence: number
    status: ItemStatus
    teachingKind?: TeachingKind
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
        masterLufs: number | null
        targetLufs: number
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
