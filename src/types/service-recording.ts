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
    /** From the heartbeat (slice A2a): the agent says it is recording now. */
    recording?: boolean | null
    /** From the heartbeat: when the agent will next start recording (ISO). */
    nextRecordingAt?: string | null
    /** Set and cleared by the recorder-watch cron. */
    alert?: RecorderAlert | null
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

/**
 * `recorders/{id}/private/control`: server-only. Read and written by every
 * transaction that creates a start, stop or action, so control of a recorder
 * is serialised. Also holds which tenant the heartbeat says a recording is
 * for (never on the client-readable recorder doc).
 */
export interface RecorderControl {
    seq?: number
    updatedAt?: string
    /** From the heartbeat: the tenant the recording in progress is for (one of `tenants`). */
    recordingOrgId?: string | null
    /** From the heartbeat: the tenant the next scheduled recording is for (one of `tenants`). */
    nextRecordingOrgId?: string | null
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
    /** From the manifest: why a channel is not kept. */
    droppedReason?: "silent" | "config"
}

export interface ServiceRecordingChapter {
    atSec: number
    title: string
    /** What the chapter is; absent reads as a song. */
    kind?: "song" | "teaching" | "other"
    /** The setlist row (tracks/{id}) this chapter is. */
    trackId?: string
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
    /**
     * The released mix's public name (`<id>.<ext>`, see media.ts), set by the
     * release step when it copies the mix to the public bucket. The archive
     * links it as `/media/<name>`; absent means no audio is public yet.
     */
    publicMix?: string
    /** Clips, peaks and chapter files. */
    extras?: ServiceMediaObject[]
    /** `live` / `held`: items of the last manifest (slice C2). */
    counts: { stems: number; bytes: number; live?: number; held?: number }
    /** From the manifest (slice C2). */
    loudness?: { masterLufs: number | null; targetLufs: number; mixGainDb: number; truePeakDb: number | null }
    /** Bumped on every accepted manifest; the release step links only against the one it read. */
    manifestSeq?: number
    manifestAt?: string
    releasedAt?: string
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
    /** A re-cut clip (slice E): the item and the request's rev it was cut for. */
    recordingId?: string
    rev?: number
}

/**
 * Slice A2a: what people can ask a recorder to do. A recorder only makes
 * outbound calls, so a request or action is a server-only document under
 * `recorders/{id}` that the recorder collects on its next config poll and
 * acknowledges. Nothing free-form ever reaches it: every item is a word from
 * a closed list plus ids the server checked.
 */
export const RECORD_REQUEST_KINDS = ["start", "stop"] as const
export type RecordRequestKind = (typeof RECORD_REQUEST_KINDS)[number]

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

/** Actions refused while the recorder records or is about to, unless `override`. */
export const DISRUPTIVE_ACTIONS: ReadonlySet<RecorderActionName> = new Set(["restart_audio", "restart_agent", "reboot", "update_agent"])

/** `open` until the recorder acks it; `expired` when nobody collected it in time (set by the watch cron). */
export const RECORDER_ITEM_STATUSES = ["open", "started", "done", "failed", "refused", "expired"] as const
export type RecorderItemStatus = (typeof RECORDER_ITEM_STATUSES)[number]

/** What a recorder may report back on an item. */
export const RECORDER_ACK_STATUSES = ["started", "done", "failed", "refused"] as const
export type RecorderAckStatus = (typeof RECORDER_ACK_STATUSES)[number]

/** `recorders/{id}/requests/{requestId}`: server-only. */
export interface StoredRecordRequest {
    id: string
    orgId: string
    recorderId: string
    kind: RecordRequestKind
    setlistId?: string
    name?: string
    requestedBy: string
    via: "app" | "mcp"
    createdAt: string
    /** Epoch ms: an uncollected request never starts a recording after this. */
    expiresAt: number
    status: RecorderItemStatus
    ackedAt?: string
    message?: string
    /** Tenants whose recording a cross-tenant stop was authorised against at creation. */
    stopFor?: string[]
    /** First and last delivery to the recorder (ISO), and how many times. */
    deliveredAt?: string
    lastDeliveredAt?: string
    deliveries?: number
    /** Firestore TTL field (180 days); the lead enables the TTL policy. */
    expireAt?: Date
}

/** `recorders/{id}/actions/{actionId}`: server-only. */
export interface StoredRecorderAction {
    id: string
    orgId: string
    recorderId: string
    action: RecorderActionName
    serviceRecordingId?: string
    /** True only when an override was needed and accepted at creation. */
    override: boolean
    /** The tenants the accepted override covered; delivery re-checks against them. */
    overrideFor?: string[]
    requestedBy: string
    via: "app" | "mcp"
    createdAt: string
    /** Epoch ms. */
    expiresAt: number
    status: RecorderItemStatus
    ackedAt?: string
    message?: string
    deliveredAt?: string
    lastDeliveredAt?: string
    deliveries?: number
    /** Firestore TTL field (180 days); the lead enables the TTL policy. */
    expireAt?: Date
}

/**
 * Slice D2: a leader changed an item's boundaries on the review screen, so the
 * recorder that cut it must cut the clip again. `recorders/{id}/recuts/{recordingId}`,
 * server-only (the rules' default deny). One document per item: a newer edit
 * replaces an open one and bumps `rev`. The only action is `recut`; the rest
 * are ids and seconds the server checked. The recorder collects open ones in
 * its heartbeat answer, cuts the clip again from its own master, uploads it
 * under a new name carrying `rev`, and reports through /api/recorder/recut.
 */
export const RECUT_ACTION = "recut" as const

export interface StoredRecutRequest {
    id: string
    orgId: string
    recorderId: string
    action: typeof RECUT_ACTION
    serviceRecordingId: string
    recordingId: string
    startSec: number
    endSec: number
    /** Bumped on every new edit of the same item; an ack names the rev it cut. */
    rev: number
    requestedBy: string
    via: "app" | "mcp"
    createdAt: string
    /** open until the recorder reports `done`; `failed` after RECUT_MAX_FAILURES failures. */
    status: RecorderItemStatus
    /** Failures the recorder reported for this rev, the last one's time and (redacted, capped) message. */
    failures?: number
    lastFailedAt?: string
    message?: string
    doneAt?: string
    /** Firestore TTL field (180 days); the lead enables the TTL policy. */
    expireAt?: Date
}

/** On a service item (`recordings/{id}.recut`): a re-cut is waiting; the item stays held until it lands. */
export interface RecordingRecut {
    status: "pending"
    startSec: number
    endSec: number
    rev: number
    requestedAt: string
    /** The recorder gave up on this rev (RECUT_MAX_FAILURES failures); a new edit starts a new rev. */
    failed?: boolean
}

/** Re-cuts a recorder may report on, and how many times it may fail one before it is marked failed. */
export const RECUT_MAX_FAILURES = 5
export const RECUT_STATUSES = ["done", "failed"] as const
export type RecutReportStatus = (typeof RECUT_STATUSES)[number]

/** An open re-cut as the recorder receives it (heartbeat answer): ids and seconds only. */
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

/** POST /api/recorder/heartbeat answer. */
export interface RecorderHeartbeatAnswer {
    ok: true
    at: string
    /** Open re-cuts for this recorder, oldest first, at most RECUTS_PER_HEARTBEAT. Empty while it says it is recording. */
    recuts: RecorderRecut[]
}

/** `recorders/{id}/audit/{auditId}`: server-only. One row per thing asked, refused, acked or expired. */
export interface RecorderAuditRecord {
    id: string
    orgId: string
    recorderId: string
    at: string
    event: "requested" | "refused" | "acked" | "expired"
    item: "request" | "action" | "recut"
    itemId?: string
    /** start / stop, or the action name. */
    what: string
    /** A uid, or "recorder" for an ack, or "watch" for an expiry. */
    by: string
    status?: RecorderItemStatus
    override?: boolean
    reason?: string
    message?: string
    /** On a row written under the tenant whose recording another tenant's member stopped or overrode: that member's host tenant. */
    actingFrom?: string
    /** Firestore TTL field (180 days); the lead enables the TTL policy. */
    expireAt?: Date
}

export const RECORDER_LOG_SOURCES = ["agent", "reaper", "upload"] as const
export type RecorderLogSource = (typeof RECORDER_LOG_SOURCES)[number]

/** One stored log line; `tenant` when the recorder tagged it as about that tenant's session. */
export interface RecorderLogLine {
    text: string
    tenant?: string
}

/** `recorders/{id}/logs/{source}`: server-only. The newest lines, oldest first. `lines` is not indexed. */
export interface RecorderLogDoc {
    source: RecorderLogSource
    lines: RecorderLogLine[]
    updatedAt: string
}

/** Set by the recorder-watch cron near a service. */
export interface RecorderAlert {
    kind: "stale_heartbeat" | "self_check_failed"
    since: string
}

/** A start or stop request as the recorder receives it. */
export interface RecorderRequest {
    id: string
    tenant: string
    kind: RecordRequestKind
    setlistId?: string
    name?: string
    at: string
    expiresAt: number
    /**
     * Device delivery only, on a stop: the other tenants whose recording this
     * stop was authorised against (from the stored `stopFor`, limited to the
     * recorder's tenants). Never in a leader's or MCP view.
     */
    stopFor?: string[]
}

/** An admin action as the recorder receives it. */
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

/** What a person of a tenant sees of a recorder. Never the token hash, never another tenant's ids, names or requests. */
export interface RecorderSummary {
    id: string
    name: string
    site: string
    status: Recorder["status"]
    agentVersion: string | null
    lastHeartbeatAt: string | null
    lastSelfCheck: Recorder["lastSelfCheck"]
    freeDiskBytes: number | null
    uploadQueue: Recorder["uploadQueue"]
    recording: boolean | null
    nextRecordingAt: string | null
    alert: Recorder["alert"] | null
    /** Whether the recording now / the next one is the caller's tenant's (null when unknown or none). */
    recordingIsYours: boolean | null
    nextRecordingIsYours: boolean | null
}

/**
 * `recordings/{id}/private/media` (slice C2): the clip's private object. Server
 * only (the rules' deny-all fallback covers every subcollection of a
 * recording), so a member reading the recording never sees a storage name.
 */
export interface RecordingPrivateMedia {
    orgId: string
    serviceRecordingId: string
    object: string
    size: number
    sha256: string
    crc32c: string
    ext: string
    /** A re-cut clip's length in seconds (its end minus its start). */
    durationSec?: number
}

/**
 * `service_recordings/{id}/private/release` (slice C2): the public names the
 * release step chose, written BEFORE any copy so a retried copy reuses the
 * same name. A name is linked (publicMix / publicMedia) only after every copy
 * of that release succeeded. Server only.
 */
export interface ServiceRecordingReleasePlan {
    orgId: string
    mix?: { name: string; sha256: string }
    items: Record<string, { name: string; sha256: string }>
    /**
     * Public names no doc links any more whose delete has not succeeded yet
     * (an unpublish whose delete failed, a re-cut mix). The next release run
     * deletes them.
     */
    orphans?: string[]
    /** The release run that last claimed the plan; an older run that finds another id here is superseded. */
    runId?: string
    updatedAt: string
}
