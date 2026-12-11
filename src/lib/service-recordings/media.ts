import type { ServiceUploadKind } from "@/types/service-recording"

/**
 * Service recording: where uploaded objects go and what each kind may be.
 * Pure (no firebase): the device routes and their tests share it.
 *
 * The object path is built here from validated ids only. A client never sends
 * a path: `<orgId>/service/<serviceRecordingId>/<kind>/<name>.<ext>`.
 */

export const SERVICE_RECORDING_ID_RE = /^srec-[a-f0-9]{20}$/
/** A service item (`recordings/{id}`): `<serviceRecordingId>-i<nnn>`, item nnn of that service. */
export const SERVICE_ITEM_ID_RE = /^srec-[a-f0-9]{20}-i\d{3}$/
/** The highest re-cut rev a name may carry. */
export const MAX_RECUT_REV = 999_999

/** Item nnn of `serviceRecordingId` (its clip's part), or null when `recordingId` is not an item of that service. */
export function serviceItemNumber(serviceRecordingId: string, recordingId: string): number | null {
    if (!SERVICE_RECORDING_ID_RE.test(serviceRecordingId) || !SERVICE_ITEM_ID_RE.test(recordingId)) return null
    if (!recordingId.startsWith(`${serviceRecordingId}-i`)) return null
    const n = Number(recordingId.slice(serviceRecordingId.length + 2))
    return Number.isInteger(n) && n >= 1 ? n : null
}

const GiB = 1024 * 1024 * 1024
const MiB = 1024 * 1024

interface KindPolicy {
    exts: Record<string, string>
    maxBytes: number
    /** Stems and masters are kept cold from the first byte. */
    storageClass: "COLDLINE" | "STANDARD"
    channel: "required" | "optional" | "forbidden"
    part: "required" | "optional" | "forbidden"
}

const WAV = "audio/wav"
const FLAC = "audio/flac"

/** 4 GiB is the WAV format's own ceiling; a longer take is split into parts. */
export const KIND_POLICY: Record<ServiceUploadKind, KindPolicy> = {
    stem: { exts: { wav: WAV, flac: FLAC }, maxBytes: 4 * GiB, storageClass: "COLDLINE", channel: "required", part: "optional" },
    master: { exts: { wav: WAV, flac: FLAC }, maxBytes: 4 * GiB, storageClass: "COLDLINE", channel: "forbidden", part: "forbidden" },
    mix: {
        exts: { wav: WAV, flac: FLAC, mp3: "audio/mpeg", m4a: "audio/mp4" },
        maxBytes: 4 * GiB,
        storageClass: "STANDARD",
        channel: "forbidden",
        part: "forbidden",
    },
    clip: { exts: { mp3: "audio/mpeg", m4a: "audio/mp4", wav: WAV }, maxBytes: 512 * MiB, storageClass: "STANDARD", channel: "forbidden", part: "required" },
    peaks: { exts: { json: "application/json", dat: "application/octet-stream" }, maxBytes: 64 * MiB, storageClass: "STANDARD", channel: "optional", part: "forbidden" },
    chapters: { exts: { json: "application/json", txt: "text/plain" }, maxBytes: 1 * MiB, storageClass: "STANDARD", channel: "forbidden", part: "forbidden" },
}

export const MAX_CHANNEL = 64
export const MAX_PART = 999

export interface UploadTarget {
    kind: ServiceUploadKind
    channel?: number
    part?: number
    ext: string
    /** A re-cut clip: the request's rev, so a re-cut gets a NEW name and never overwrites the first cut. */
    rev?: number
}

export type TargetProblem = "bad_ext" | "channel_required" | "channel_not_allowed" | "part_required" | "part_not_allowed" | "rev_not_allowed"

/** Checks a target against its kind's rules; null when it is fine. */
export function targetProblem(t: UploadTarget): TargetProblem | null {
    const p = KIND_POLICY[t.kind]
    if (!Object.prototype.hasOwnProperty.call(p.exts, t.ext)) return "bad_ext"
    if (p.channel === "required" && t.channel === undefined) return "channel_required"
    if (p.channel === "forbidden" && t.channel !== undefined) return "channel_not_allowed"
    if (p.part === "required" && t.part === undefined) return "part_required"
    if (p.part === "forbidden" && t.part !== undefined) return "part_not_allowed"
    if (t.rev !== undefined && (t.kind !== "clip" || !Number.isInteger(t.rev) || t.rev < 1 || t.rev > MAX_RECUT_REV)) return "rev_not_allowed"
    return null
}

const pad = (n: number, w: number) => String(n).padStart(w, "0")

/** The file's name within its kind: `ch07`, `ch07-p002`, `mix`, `clip-p003`, a re-cut `clip-p003-r002`. Also the stem doc id. */
export function targetName(t: Omit<UploadTarget, "ext">): string {
    const base = t.channel !== undefined ? `ch${pad(t.channel, 2)}` : t.kind
    const named = t.part !== undefined ? `${base}-p${pad(t.part, 3)}` : base
    return t.rev !== undefined ? `${named}-r${pad(t.rev, 3)}` : named
}

/** Only ever called with a stored orgId and a regex-checked session id. */
export function objectPath(orgId: string, serviceRecordingId: string, t: UploadTarget): string {
    return `${orgId}/service/${serviceRecordingId}/${t.kind}/${targetName(t)}.${t.ext}`
}

export function contentTypeFor(t: UploadTarget): string {
    return KIND_POLICY[t.kind].exts[t.ext]
}

// ── public media links: centralreform.live/media/<id>.<ext> ────────────────

/** A released object's public name (carries a content hash). Lowercase, digits, dash, underscore. */
export const PUBLIC_MEDIA_ID_RE = /^[a-z0-9][a-z0-9_-]{5,127}$/
export const PUBLIC_MEDIA_EXTS: ReadonlySet<string> = new Set(["mp3", "m4a", "json", "txt", "dat"])
/** Google Cloud Storage bucket naming (dots allowed only between labels; no scheme, no slash, no port). */
export const GCS_BUCKET_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/

/** `<id>.<ext>` split and checked; null when either part fails. */
export function parsePublicMediaName(file: string): { id: string; ext: string } | null {
    const dot = file.lastIndexOf(".")
    if (dot < 1) return null
    const id = file.slice(0, dot)
    const ext = file.slice(dot + 1)
    return PUBLIC_MEDIA_ID_RE.test(id) && PUBLIC_MEDIA_EXTS.has(ext) ? { id, ext } : null
}

export const PUBLIC_MEDIA_HOST = "https://storage.googleapis.com"

/**
 * The one place a public link becomes a bucket URL. The host is fixed; only a
 * validated bucket name and a validated `<id>.<ext>` are placed in the path, so
 * the result can never point anywhere else. Null when anything fails.
 */
export function publicMediaUrl(bucket: string | null | undefined, file: string): string | null {
    const b = (bucket ?? "").trim().replace(/^gs:\/\//, "")
    if (!GCS_BUCKET_RE.test(b) || b.includes("..")) return null
    const p = parsePublicMediaName(file)
    return p ? `${PUBLIC_MEDIA_HOST}/${b}/${p.id}.${p.ext}` : null
}

/** Bytes read from the start of an object to check what it is. */
export const AUDIO_HEAD_BYTES = 12

/**
 * Whether `head` (the first bytes of an object) is what its extension says
 * (slice C2, before anything is copied to the public bucket): an MP3 starts
 * with an ID3 tag or an MPEG frame sync; an M4A has `ftyp` at offset 4.
 */
const M4A_BRANDS: ReadonlySet<string> = new Set(["M4A ", "M4B ", "isom", "iso2", "mp41", "mp42"])

export function audioHeadMatches(ext: string, head: Uint8Array): boolean {
    if (ext === "mp3") {
        if (head.length >= 3 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) return true // "ID3"
        return head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0
    }
    if (ext === "m4a") {
        if (head.length < 12 || head[4] !== 0x66 || head[5] !== 0x74 || head[6] !== 0x79 || head[7] !== 0x70) return false // "ftyp"
        const brand = String.fromCharCode(head[8], head[9], head[10], head[11])
        return M4A_BRANDS.has(brand)
    }
    return false
}
