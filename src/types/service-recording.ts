/**
 * Service recording (2026-12-10), slice A1: the data a recorder at a site
 * writes through the device routes. Every write is server-only (Admin SDK);
 * firestore.rules gives clients read access only.
 *
 * A recorder is a SITE, not a tenant: it carries the tenants it may record
 * for. Everything it records is stamped with one tenant's `orgId`.
 */

export const RECORDER_STATUSES = ["pending", "active", "revoked"] as const
export type RecorderStatus = (typeof RECORDER_STATUSES)[number]

export interface RecorderSelfCheckItem {
    name: string
    ok: boolean
    detail?: string
}

export interface RecorderSelfCheck {
    ok: boolean
    items: RecorderSelfCheckItem[]
    /** ISO time the server received it. */
    at: string
}

/**
 * `recorders/{id}`. Holds no secret: the device token's hash lives in the
 * server-only `recorders/{id}/private/auth` (RecorderAuth).
 */
export interface Recorder {
    id: string
    name: string
    site: string
    /** Tenants this recorder may record for. No `orgId`: a recorder belongs to a site. */
    tenants: string[]
    status: RecorderStatus
    agentVersion: string | null
    lastHeartbeatAt: string | null
    lastSelfCheck: RecorderSelfCheck | null
    freeDiskBytes: number | null
    uploadQueue: { count: number; bytes: number } | null
    /** The agent's own state word ("idle", "recording", "uploading"…). */
    state: string | null
    createdAt: string
    createdBy: string
    pairedAt?: string | null
    revokedAt?: string | null
    revokedBy?: string | null
}

/** `recorders/{id}/private/auth`: server-only (rules deny every client). */
export interface RecorderAuth {
    /** SHA-256 hex of the current device token; null while pending or revoked. */
    tokenHash: string | null
    tokenIssuedAt: string | null
    /** Bumped on every new pairing code and on revoke: only the newest code redeems. */
    pairGeneration: number
}

/** `recorders/{id}/private/limits`: server-only. ISO times of session starts in the last 24 hours. */
export interface RecorderLimits {
    starts: string[]
}

/** `recorder_pairing_codes/{sha256(code)}`: server-only. */
export interface RecorderPairingCode {
    recorderId: string
    pairGeneration: number
    createdAt: string
    createdBy: string
    /** Epoch ms. */
    expiresAt: number
    used: boolean
    usedAt?: string
}

export const SERVICE_RECORDING_STATES = ["recording", "uploaded", "processed", "released", "stems_stored", "failed"] as const
export type ServiceRecordingState = (typeof SERVICE_RECORDING_STATES)[number]

export type ServiceRecordingVisibility = "public" | "members"

export interface ServiceRecordingChannel {
    number: number
    name: string
    inputId?: string
    kept: boolean
    peak?: number
}

export interface ServiceRecordingChapter {
    atSec: number
    title: string
}

/** A stored object attached to the service record (mix, master, clip, peaks, chapters). */
export interface ServiceMediaObject {
    /** Set on `extras` entries (clip, peaks, chapters). */
    kind?: ServiceUploadKind
    object: string
    size: number
    sha256: string
    crc32c: string
    ext: string
    storageClass: string
    channel?: number
    part?: number
}

/** `service_recordings/{id}`. */
export interface ServiceRecording {
    id: string
    orgId: string
    recorderId: string
    setlistId?: string
    /** YYYY-MM-DD in the tenant's zone. */
    eventDate: string
    serviceType?: string
    name: string
    startedAt: string
    endedAt?: string
    state: ServiceRecordingState
    failReason?: string
    /** Set by the server from the tenant's recordingRelease: auto → public, members → members. */
    visibility: ServiceRecordingVisibility
    /** Frozen at start. */
    channels: ServiceRecordingChannel[]
    chapters: ServiceRecordingChapter[]
    mix?: ServiceMediaObject
    master?: ServiceMediaObject
    /** Clips, peaks and chapter files. */
    extras?: ServiceMediaObject[]
    counts: { stems: number; bytes: number }
    /** Upload records (pending or complete) made for this session; capped per session. */
    uploadRecords?: number
    createdAt: string
    updatedAt: string
}

/** `service_recordings/{id}/stems/{n}`; n is `ch07` or `ch07-p002`. */
export interface ServiceRecordingStem {
    orgId: string
    channel: number
    name: string
    object: string
    size: number
    sha256: string
    crc32c: string
    storageClass: string
    part?: number
}

export const SERVICE_UPLOAD_KINDS = ["stem", "mix", "master", "clip", "peaks", "chapters"] as const
export type ServiceUploadKind = (typeof SERVICE_UPLOAD_KINDS)[number]

/** `service_recording_uploads/{id}`: the pending record for one resumable upload. Server-only. */
export interface PendingServiceUpload {
    id: string
    orgId: string
    recorderId: string
    serviceRecordingId: string
    kind: ServiceUploadKind
    channel?: number
    part?: number
    ext: string
    bucket: string
    object: string
    size: number
    sha256: string
    crc32c: string
    contentType: string
    storageClass: string
    createdAt: string
    completedAt?: string
}

/** A request from the app's Record button (next slice; always empty here). */
export interface RecorderRequest {
    id: string
    tenant: string
    kind: "start" | "stop"
    setlistId?: string
    at: string
}

/** An admin action for the agent (next slice; always empty here). */
export interface RecorderAction {
    id: string
    action: string
    at: string
}

export interface RecorderConfigResponse {
    recorderId: string
    name: string
    site: string
    tenants: Array<{ tenant: string; todayUrl: string | null }>
    requests: RecorderRequest[]
    actions: RecorderAction[]
}
