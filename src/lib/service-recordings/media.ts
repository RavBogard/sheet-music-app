import type { ServiceUploadKind } from "@/types/service-recording"

/**
 * Service recording: where uploaded objects go and what each kind may be.
 * Pure (no firebase): the device routes and their tests share it.
 *
 * The object path is built here from validated ids only. A client never sends
 * a path: `<orgId>/service/<serviceRecordingId>/<kind>/<name>.<ext>`.
 */

export const SERVICE_RECORDING_ID_RE = /^srec-[a-f0-9]{20}$/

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
}

export type TargetProblem = "bad_ext" | "channel_required" | "channel_not_allowed" | "part_required" | "part_not_allowed"

/** Checks a target against its kind's rules; null when it is fine. */
export function targetProblem(t: UploadTarget): TargetProblem | null {
    const p = KIND_POLICY[t.kind]
    if (!Object.prototype.hasOwnProperty.call(p.exts, t.ext)) return "bad_ext"
    if (p.channel === "required" && t.channel === undefined) return "channel_required"
    if (p.channel === "forbidden" && t.channel !== undefined) return "channel_not_allowed"
    if (p.part === "required" && t.part === undefined) return "part_required"
    if (p.part === "forbidden" && t.part !== undefined) return "part_not_allowed"
    return null
}

const pad = (n: number, w: number) => String(n).padStart(w, "0")

/** The file's name within its kind: `ch07`, `ch07-p002`, `mix`, `clip-p003`. Also the stem doc id. */
export function targetName(t: Omit<UploadTarget, "ext">): string {
    const base = t.channel !== undefined ? `ch${pad(t.channel, 2)}` : t.kind
    return t.part !== undefined ? `${base}-p${pad(t.part, 3)}` : base
}

/** Only ever called with a stored orgId and a regex-checked session id. */
export function objectPath(orgId: string, serviceRecordingId: string, t: UploadTarget): string {
    return `${orgId}/service/${serviceRecordingId}/${t.kind}/${targetName(t)}.${t.ext}`
}

export function contentTypeFor(t: UploadTarget): string {
    return KIND_POLICY[t.kind].exts[t.ext]
}
