import type {
    AckBody,
    HeartbeatBody,
    LogsBody,
    PairResponse,
    RecorderConfigResponse,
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
}

export interface ServerApi {
    config(): Promise<ApiResult<RecorderConfigResponse>>
    heartbeat(body: HeartbeatBody): Promise<ApiResult<HeartbeatAnswer>>
    startSession(body: SessionStartBody): Promise<ApiResult<{ serviceRecordingId: string; visibility: string; created: boolean }>>
    updateSession(body: SessionUpdateBody): Promise<ApiResult<{ serviceRecordingId: string; state: string }>>
    uploadSession(body: UploadSessionBody): Promise<ApiResult<{ sessionUri: string }>>
    uploadComplete(body: UploadTargetBody): Promise<ApiResult<{ ok: true; object: string; already?: boolean }>>
    ack(body: AckBody): Promise<ApiResult<{ ok: true; status: string }>>
    logs(body: LogsBody): Promise<ApiResult<{ ok: true; stored: number; kept: number }>>
    /** Public today.json of one tenant (no token sent). */
    today(url: string): Promise<ApiResult<unknown>>
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{
    status: number
    text(): Promise<string>
}>

const MAX_ANSWER = 512 * 1024

function failure<T>(status: number, code: string): ApiResult<T> {
    return { ok: false, status, code, retryable: status === 0 || status === 429 || status >= 500 }
}

/** The public schedule may only come from an https URL (plain http only for a local test server). */
export function safeTodayUrl(raw: string): string | null {
    try {
        const u = new URL(raw)
        const local = u.hostname === "localhost" || u.hostname === "127.0.0.1"
        if (u.protocol !== "https:" && !(local && u.protocol === "http:")) return null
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
        private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
        private readonly timeoutMs = 30_000,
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
        const ctl = new AbortController()
        const timer = setTimeout(() => ctl.abort(), this.timeoutMs)
        try {
            const res = await this.fetchImpl(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: ctl.signal })
            const text = await res.text()
            if (text.length > MAX_ANSWER) return failure(res.status, "answer_too_large")
            let data: unknown = null
            try {
                data = text ? JSON.parse(text) : null
            } catch {
                data = null
            }
            if (res.status >= 200 && res.status < 300) return { ok: true, status: res.status, data: data as T }
            const code = data && typeof data === "object" && typeof (data as { error?: unknown }).error === "string" ? (data as { error: string }).error : `http_${res.status}`
            return failure(res.status, code.slice(0, 64))
        } catch {
            return failure(0, "network")
        } finally {
            clearTimeout(timer)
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
    logs(body: LogsBody) {
        return this.call<{ ok: true; stored: number; kept: number }>("POST", "/api/recorder/logs", body)
    }
    today(url: string) {
        const safe = safeTodayUrl(url)
        if (!safe) return Promise.resolve(failure<unknown>(400, "bad_url"))
        // No token on the public schedule: it may be on another tenant's host.
        return this.request<unknown>("GET", safe, { "user-agent": `centralreform-recorder/${this.agentVersion}` })
    }
}

/** Exchanges a one-time pairing code for the device token. No token is sent. */
export async function redeemPairingCode(baseUrl: string, code: string, fetchImpl: FetchLike = fetch as unknown as FetchLike): Promise<ApiResult<PairResponse>> {
    try {
        const res = await fetchImpl(`${baseUrl}/api/recorder/pair`, {
            method: "POST",
            headers: { "content-type": "application/json", "user-agent": "centralreform-recorder" },
            body: JSON.stringify({ code }),
        })
        const text = await res.text()
        let data: any = null
        try {
            data = JSON.parse(text)
        } catch {
            data = null
        }
        if (res.status === 200 && data && typeof data.token === "string") return { ok: true, status: 200, data: data as PairResponse }
        return failure(res.status, typeof data?.error === "string" ? data.error.slice(0, 64) : `http_${res.status}`)
    } catch {
        return failure(0, "network")
    }
}
