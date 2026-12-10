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

/** `today.json`, only the fields the agent reads. */
export interface TodayService {
    setlistId?: unknown
    name?: unknown
    serviceType?: unknown
    eventDate?: unknown
    startsAt?: unknown
}
