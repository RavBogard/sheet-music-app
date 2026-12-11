import { defaultFetch, httpRequest, TooLargeError, type FetchLike } from "./util/http"
import { SERVICE_RECORDING_ID_RE } from "./util/safe"
import type {
    AckBody,
    HeartbeatBody,
    LogsBody,
    ManifestAnswer,
    PairResponse,
    RecorderConfigResponse,
    RecorderRecut,
    RecutReportBody,
    ServiceManifest,
    SessionStartBody,
    SessionUpdateBody,
    UploadSessionBody,
    UploadTargetBody,
} from "./wire"

/**
 * The agent's only way to the app. Outbound HTTPS calls to the device routes;
 * nothing listens. The device token goes only in the Authorization header and
 * never into an error, a log line or a message.
 */

export type ApiResult<T> =
    | { ok: true; status: number; data: T }
    | {
          ok: false
          /** 0 when the call never got an answer (network, timeout). */
          status: number
          /** The server's error code (`invalid_token`, `already_exists`…), or `network`. */
          code: string
          /** Worth trying again later: no answer, 429 or 5xx. */
          retryable: boolean
      }

export interface HeartbeatAnswer {
    ok: boolean
    /** Server time (ISO, ms precision); used for the clock check. */
    at: string
    /** Open re-cuts for this recorder (untrusted: checked before use). Absent from an older app. */
    recuts?: RecorderRecut[]
}

export interface ServerApi {
    config(): Promise<ApiResult<RecorderConfigResponse>>
    heartbeat(body: HeartbeatBody): Promise<ApiResult<HeartbeatAnswer>>
    startSession(body: SessionStartBody): Promise<ApiResult<{ serviceRecordingId: string; visibility: string; created: boolean }>>
    updateSession(body: SessionUpdateBody): Promise<ApiResult<{ serviceRecordingId: string; state: string }>>
    uploadSession(body: UploadSessionBody): Promise<ApiResult<{ sessionUri: string }>>
    uploadComplete(body: UploadTargetBody): Promise<ApiResult<{ ok: true; object: string; already?: boolean }>>
    ack(body: AckBody): Promise<ApiResult<{ ok: true; status: string }>>
    /** POST /api/recorder/recut: a re-cut is done (its clip uploaded) or failed. `stale` = a newer edit replaced it. */
    recut(body: RecutReportBody): Promise<ApiResult<{ ok: true; status: string; stale?: boolean; already?: boolean }>>
    logs(body: LogsBody): Promise<ApiResult<{ ok: true; stored: number; kept: number }>>
    /** GET /api/recorder/brief?service=<id>. 404 = no brief (process without a setlist). The body is untrusted: `process/brief.ts` validates it. */
    brief(serviceRecordingId: string): Promise<ApiResult<unknown>>
    /** POST /api/recorder/manifest. 404 (route not deployed yet) is `retryable` here: try again later with backoff. */
    postManifest(body: ServiceManifest): Promise<ApiResult<ManifestAnswer>>
    /** Public today.json of one tenant (no token sent). */
    today(url: string): Promise<ApiResult<unknown>>
}

export type { FetchLike } from "./util/http"

const MAX_ANSWER = 512 * 1024
export const PAIR_TIMEOUT_MS = 30_000

function failure<T>(status: number, code: string): ApiResult<T> {
    return { ok: false, status, code, retryable: status === 0 || status === 429 || status >= 500 }
}

/** Plain http to localhost only for a local test server, and only with this flag set. Never in production. */
export const allowLocalHttpForTests = () => process.env.CR_RECORDER_TEST_ALLOW_HTTP === "1"

/** The public schedule may only come from an https URL. */
export function safeTodayUrl(raw: string, allowLocalHttp = false): string | null {
    try {
        const u = new URL(raw)
        const local = u.hostname === "localhost" || u.hostname === "127.0.0.1"
        if (u.protocol !== "https:" && !(allowLocalHttp && local && u.protocol === "http:")) return null
        if (u.username || u.password) return null
        return u.toString()
    } catch {
        return null
    }
}

export class HttpServerApi implements ServerApi {
    constructor(
        private readonly baseUrl: string,
        private readonly token: () => string | null,
        private readonly agentVersion: string,
        private readonly fetchImpl: FetchLike = defaultFetch,
        private readonly timeoutMs = 30_000,
        private readonly allowLocalHttp = false,
    ) {}

    private async call<T>(method: "GET" | "POST", path: string, body?: unknown, auth = true): Promise<ApiResult<T>> {
        const headers: Record<string, string> = { "user-agent": `centralreform-recorder/${this.agentVersion}` }
        if (auth) {
            const t = this.token()
            if (!t) return failure(401, "not_paired")
            headers.authorization = `Bearer ${t}`
        }
        if (body !== undefined) headers["content-type"] = "application/json"
        return this.request<T>(method, path.startsWith("http") ? path : `${this.baseUrl}${path}`, headers, body)
    }

    private async request<T>(method: string, url: string, headers: Record<string, string>, body?: unknown): Promise<ApiResult<T>> {
        let res
        try {
            res = await httpRequest(this.fetchImpl, url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: "error" }, { timeoutMs: this.timeoutMs, maxBytes: MAX_ANSWER })
        } catch (err) {
            return err instanceof TooLargeError ? failure(0, "answer_too_large") : failure(0, "network")
        }
        {
            const text = res.body.toString("utf8")
            let data: unknown = null
            try {
                data = text ? JSON.parse(text) : null
            } catch {
                data = null
            }
            if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, data: data as T }
            const code = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `http_${res.status}`
            return failure(res.status, code.slice(0, 64))
        }
    }

    config() {
        return this.call<RecorderConfigResponse>("GET", "/api/recorder/config")
    }
    heartbeat(body: HeartbeatBody) {
        return this.call<HeartbeatAnswer>("POST", "/api/recorder/heartbeat", body)
    }
    startSession(body: SessionStartBody) {
        return this.call<{ serviceRecordingId: string; visibility: string; created: boolean }>("POST", "/api/recorder/session", body)
    }
    updateSession(body: SessionUpdateBody) {
        return this.call<{ serviceRecordingId: string; state: string }>("POST", "/api/recorder/session", body)
    }
    uploadSession(body: UploadSessionBody) {
        return this.call<{ sessionUri: string }>("POST", "/api/recorder/upload-session", body)
    }
    uploadComplete(body: UploadTargetBody) {
        return this.call<{ ok: true; object: string; already?: boolean }>("POST", "/api/recorder/upload-complete", body)
    }
    ack(body: AckBody) {
        return this.call<{ ok: true; status: string }>("POST", "/api/recorder/ack", body)
    }
    recut(body: RecutReportBody) {
        return this.call<{ ok: true; status: string; stale?: boolean; already?: boolean }>("POST", "/api/recorder/recut", body)
    }
    logs(body: LogsBody) {
        return this.call<{ ok: true; stored: number; kept: number }>("POST", "/api/recorder/logs", body)
    }
    brief(serviceRecordingId: string) {
        if (!SERVICE_RECORDING_ID_RE.test(serviceRecordingId)) return Promise.resolve(failure<unknown>(400, "bad_id"))
        return this.call<unknown>("GET", `/api/recorder/brief?service=${encodeURIComponent(serviceRecordingId)}`)
    }
    async postManifest(body: ServiceManifest) {
        const res = await this.call<ManifestAnswer>("POST", "/api/recorder/manifest", body)
        // The route may not be deployed yet: "not found" means try again later, not failed.
        if (!res.ok && res.status === 404) return { ...res, retryable: true }
        return res
    }
    today(url: string) {
        const safe = safeTodayUrl(url, this.allowLocalHttp)
        if (!safe) return Promise.resolve(failure<unknown>(400, "bad_url"))
        // No token on the public schedule: it may be on another tenant's host.
        return this.request<unknown>("GET", safe, { "user-agent": `centralreform-recorder/${this.agentVersion}` })
    }
}

/** Exchanges a one-time pairing code for the device token. No token is sent. */
export async function redeemPairingCode(baseUrl: string, code: string, fetchImpl: FetchLike = defaultFetch): Promise<ApiResult<PairResponse>> {
    try {
        const res = await httpRequest(
            fetchImpl,
            `${baseUrl}/api/recorder/pair`,
            { method: "POST", headers: { "content-type": "application/json", "user-agent": "centralreform-recorder" }, body: JSON.stringify({ code }), redirect: "error" },
            { timeoutMs: PAIR_TIMEOUT_MS, maxBytes: 16 * 1024 },
        )
        let data: any = null
        try {
            data = JSON.parse(res.body.toString("utf8"))
        } catch {
            data = null
        }
        if (res.status === 200 && data && typeof data.token === "string") return { ok: true, status: 200, data: data as PairResponse }
        return failure(res.status, typeof data?.error === "string" ? data.error.slice(0, 64) : `http_${res.status}`)
    } catch {
        return failure(0, "network")
    }
}
