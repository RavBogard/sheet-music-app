import "server-only"

import { z } from "zod"

import { MAX_CHANNEL, MAX_PART, MAX_RECUT_REV, SERVICE_ITEM_ID_RE, SERVICE_RECORDING_ID_RE, targetName, type UploadTarget } from "@/lib/service-recordings/media"
import { sha256Hex } from "@/lib/service-recordings/tokens"
import { SERVICE_UPLOAD_KINDS } from "@/types/service-recording"

/**
 * Service recording: the body fields that name one upload target, shared by
 * upload-session and upload-complete. Every field is checked against a closed
 * pattern, so nothing a client sends can reach a path unescaped.
 */
export const TargetFields = {
    tenant: z.string().max(40),
    serviceRecordingId: z.string().regex(SERVICE_RECORDING_ID_RE),
    kind: z.enum(SERVICE_UPLOAD_KINDS),
    channel: z.number().int().min(1).max(MAX_CHANNEL).optional(),
    part: z.number().int().min(0).max(MAX_PART).optional(),
    ext: z.string().regex(/^[a-z0-9]{1,8}$/),
    /** A re-cut clip (both or neither): the item and the open request's rev. The server still builds the name. */
    recordingId: z.string().regex(SERVICE_ITEM_ID_RE).optional(),
    rev: z.number().int().min(1).max(MAX_RECUT_REV).optional(),
}

/** base64 of a 4-byte big-endian CRC32C, as GCS reports it. */
export const CRC32C_RE = /^[A-Za-z0-9+/]{6}==$/
export const SHA256_RE = /^[a-f0-9]{64}$/

/**
 * One pending record per target NAME (not per extension), so `ch07.wav` and
 * `ch07.flac` cannot both be in flight for the same stem.
 */
export function pendingUploadId(serviceRecordingId: string, t: Omit<UploadTarget, "ext">): string {
    return sha256Hex(`${serviceRecordingId}/${t.kind}/${targetName(t)}`).slice(0, 40)
}

/** Pending-or-complete upload records one session may hold (32 channels × parts, with room). */
export const MAX_UPLOAD_RECORDS_PER_SESSION = 4000

/** States in which a session still takes uploads. */
export const UPLOADABLE_STATES = new Set(["recording", "uploaded"])
/** States in which a session takes a re-cut clip (its items exist only once a manifest was accepted). */
export const RECUT_UPLOAD_STATES = new Set(["processed", "released"])
