import { existsSync, openSync, readSync, closeSync, statSync } from "node:fs"

import type { Logger } from "./logger"
import type { ServerApi } from "./server-api"
import { digestFile, readJson, writeJsonAtomic } from "./util/files"
import { defaultFetch, httpRequest, type FetchLike } from "./util/http"
import { SERVICE_RECORDING_ID_RE } from "./util/safe"
import { DAY, HOUR, SECOND, type Clock } from "./util/time"
import type { ServiceUploadKind, UploadTargetBody } from "./wire"

/**
 * Resumable uploads with a queue on disk. For each file: hash it (size,
 * SHA-256, CRC32C), ask the app for an upload session, send it to that
 * session in chunks (resuming from what the store already has after any
 * break or restart), then ask the app to complete it. A file is `confirmed`
 * only when upload-complete says so. The uploader never deletes a file; the
 * disk guard may, and only for confirmed files four weeks later.
 */

export const CHUNK_BYTES = 8 * 1024 * 1024 // a multiple of 256 KiB, as GCS requires
export const BACKOFF_BASE_MS = 30 * SECOND
export const BACKOFF_MAX_MS = HOUR

/** `local`: kept on this box only, never sent (the raw WAV parts of a recording that is processed here; the processed files are what go up). */
export type UploadState = "waiting" | "local" | "confirmed" | "rejected" | "discarded" | "pruned"

export interface UploadItem {
    id: string
    localId: string
    tenant: string
    kind: ServiceUploadKind
    channel?: number
    part?: number
    ext: string
    path: string
    size?: number
    sha256?: string
    crc32c?: string
    sessionUri?: string
    /** Every byte is in the store; only upload-complete is left. */
    sent?: boolean
    state: UploadState
    attempts: number
    nextAttemptAt: number
    confirmedAt?: number
    /** The object name the app gave the file, from upload-complete (the manifest names it). */
    object?: string
    lastError?: string
    /** A re-cut clip: the item it is for and the request's rev (the app gives it a new name). */
    recordingId?: string
    rev?: number
}

export type TransportAnswer = { state: "done" } | { state: "partial"; next: number } | { state: "gone" } | { state: "error"; detail: string }

/** The storage side of a resumable session (GCS JSON API semantics). */
export interface ResumableTransport {
    status(uri: string, total: number): Promise<TransportAnswer>
    put(uri: string, chunk: Buffer, start: number, total: number): Promise<TransportAnswer>
}

/** Session links come from the app; we only ever send audio to Google Cloud Storage. */
export function allowedSessionUri(uri: string): boolean {
    try {
        const u = new URL(uri)
        return u.protocol === "https:" && (u.hostname === "storage.googleapis.com" || u.hostname.endsWith(".storage.googleapis.com"))
    } catch {
        return false
    }
}

function answerOf(status: number, range: string | null): TransportAnswer {
    if (status === 200 || status === 201) return { state: "done" }
    if (status === 308) {
        const m = range ? /bytes=0-(\d+)/.exec(range) : null
        return { state: "partial", next: m ? Number(m[1]) + 1 : 0 }
    }
    if (status === 404 || status === 410) return { state: "gone" }
    return { state: "error", detail: `http_${status}` }
}

/** Every storage call has a deadline, so a dead link never leaves the uploader busy forever. */
export const STATUS_TIMEOUT_MS = 30_000
export const CHUNK_TIMEOUT_MS = 5 * 60_000
const STORAGE_ANSWER_MAX = 64 * 1024

export class HttpResumableTransport implements ResumableTransport {
    constructor(
        private readonly fetchImpl: FetchLike = defaultFetch,
        private readonly timeouts = { status: STATUS_TIMEOUT_MS, chunk: CHUNK_TIMEOUT_MS },
    ) {}

    async status(uri: string, total: number): Promise<TransportAnswer> {
        try {
            const res = await httpRequest(this.fetchImpl, uri, { method: "PUT", headers: { "content-range": `bytes */${total}`, "content-length": "0" } }, { timeoutMs: this.timeouts.status, maxBytes: STORAGE_ANSWER_MAX })
            return answerOf(res.status, res.headers.get("range"))
        } catch (err) {
            return { state: "error", detail: (err as Error).message === "timed out" ? "timeout" : "network" }
        }
    }
    async put(uri: string, chunk: Buffer, start: number, total: number): Promise<TransportAnswer> {
        try {
            const res = await httpRequest(
                this.fetchImpl,
                uri,
                { method: "PUT", headers: { "content-range": `bytes ${start}-${start + chunk.length - 1}/${total}`, "content-length": String(chunk.length) }, body: chunk },
                { timeoutMs: this.timeouts.chunk, maxBytes: STORAGE_ANSWER_MAX },
            )
            return answerOf(res.status, res.headers.get("range"))
        } catch (err) {
            return { state: "error", detail: (err as Error).message === "timed out" ? "timeout" : "network" }
        }
    }
}

export interface UploaderDeps {
    clock: Clock
    api: ServerApi
    transport: ResumableTransport
    log: Logger
    queuePath: string
    /** The server's id for a local recording, once its session is open. */
    sessionIdFor(localId: string): string | null
    /** Upload windows (stems at night, never while recording…). */
    mayUpload(item: UploadItem, now: number): boolean
    /** Checked between chunks: stop sending (a recording started). */
    shouldPause(): boolean
    allowUri?: (uri: string) => boolean
}

export function itemId(localId: string, kind: ServiceUploadKind, channel?: number, part?: number, rev?: number): string {
    const base = `${localId}:${kind}:${channel ?? "-"}:${part ?? "-"}`
    return rev !== undefined ? `${base}:r${rev}` : base
}

export class Uploader {
    items: UploadItem[]
    busy = false

    constructor(private readonly d: UploaderDeps) {
        this.items = readJson<UploadItem[]>(d.queuePath, [])
    }

    save(): void {
        writeJsonAtomic(this.d.queuePath, this.items)
    }

    enqueue(item: Omit<UploadItem, "id" | "state" | "attempts" | "nextAttemptAt">, opts: { local?: boolean } = {}): void {
        const id = itemId(item.localId, item.kind, item.channel, item.part, item.rev)
        if (this.items.some((i) => i.id === id)) return
        this.items.push({ ...item, id, state: opts.local ? "local" : "waiting", attempts: 0, nextAttemptAt: 0 })
        this.save()
    }

    /** A discarded recording (console off): nothing of it is sent. Files stay until the disk guard ages them out. */
    discard(localId: string): void {
        for (const i of this.items) if (i.localId === localId && (i.state === "waiting" || i.state === "local")) i.state = "discarded"
        this.save()
    }

    /** Admin "retry uploads": forget backoff on everything waiting. */
    retryNow(): number {
        let n = 0
        for (const i of this.items) {
            if (i.state !== "waiting") continue
            i.nextAttemptAt = 0
            i.attempts = 0
            n++
        }
        this.save()
        return n
    }

    stats(): { count: number; bytes: number } {
        const w = this.items.filter((i) => i.state === "waiting")
        return { count: w.length, bytes: w.reduce((n, i) => n + (i.size ?? safeSize(i.path)), 0) }
    }

    /** True when every file of the recording is confirmed (and there was at least one). */
    allConfirmed(localId: string): boolean {
        const mine = this.items.filter((i) => i.localId === localId)
        return mine.length > 0 && mine.every((i) => i.state === "confirmed" || i.state === "pruned" || i.state === "local")
    }

    private backoff(item: UploadItem, error: string, minDelay = 0): void {
        item.attempts += 1
        item.lastError = error
        const delay = Math.max(minDelay, Math.min(BACKOFF_BASE_MS * 2 ** (item.attempts - 1), BACKOFF_MAX_MS))
        item.nextAttemptAt = this.d.clock.now() + delay
        this.save()
    }

    private target(item: UploadItem, serviceRecordingId: string): UploadTargetBody {
        return {
            tenant: item.tenant,
            serviceRecordingId,
            kind: item.kind,
            ...(item.channel !== undefined ? { channel: item.channel } : {}),
            ...(item.part !== undefined ? { part: item.part } : {}),
            ext: item.ext,
            ...(item.recordingId !== undefined && item.rev !== undefined ? { recordingId: item.recordingId, rev: item.rev } : {}),
        }
    }

    /** The next item that may go now. */
    next(): UploadItem | null {
        const now = this.d.clock.now()
        for (const i of this.items) {
            if (i.state !== "waiting" || i.nextAttemptAt > now) continue
            if (!this.d.sessionIdFor(i.localId)) continue
            if (!this.d.mayUpload(i, now)) continue
            return i
        }
        return null
    }

    /** Works through the queue until it is empty, paused, or everything left is backing off. */
    async runOnce(maxItems = 50): Promise<void> {
        if (this.busy) return
        this.busy = true
        try {
            for (let n = 0; n < maxItems; n++) {
                if (this.d.shouldPause()) return
                const item = this.next()
                if (!item) return
                await this.uploadOne(item)
            }
        } finally {
            this.busy = false
        }
    }

    async uploadOne(item: UploadItem): Promise<void> {
        const log = this.d.log
        const sid = this.d.sessionIdFor(item.localId)
        if (!sid || !SERVICE_RECORDING_ID_RE.test(sid)) return
        if (!existsSync(item.path)) {
            log.session(item.tenant, `upload ${item.id}: file missing; kept in the queue`, "upload")
            return this.backoff(item, "file_missing", DAY)
        }
        // Hash once; again only if the file changed.
        const size = safeSize(item.path)
        if (!item.sha256 || item.size !== size) {
            const d = await digestFile(item.path)
            Object.assign(item, d)
            item.sessionUri = undefined
            item.sent = false
            this.save()
        }
        const target = this.target(item, sid)

        if (!item.sent) {
            let resumed = false
            if (!item.sessionUri) {
                const res = await this.d.api.uploadSession({ ...target, size: item.size!, sha256: item.sha256!, crc32c: item.crc32c! })
                if (res.ok) {
                    if (!(this.d.allowUri ?? allowedSessionUri)(res.data.sessionUri)) {
                        log.session(item.tenant, `upload ${item.id}: refused a session link outside Cloud Storage`, "upload")
                        return this.backoff(item, "bad_session_uri", HOUR)
                    }
                    item.sessionUri = res.data.sessionUri
                    this.save()
                } else if (res.code === "already_exists") {
                    item.sent = true // stored before; let upload-complete say so
                } else if (res.code === "not_found" || res.code === "state_locked" || res.code === "slot_taken" || res.code === "tenant_not_allowed") {
                    item.state = "rejected"
                    item.lastError = res.code
                    this.save()
                    log.session(item.tenant, `upload ${item.id}: refused by the app (${res.code}); kept on disk`, "upload")
                    return
                } else {
                    log.session(item.tenant, `upload ${item.id}: no session (${res.code})`, "upload")
                    return this.backoff(item, res.code, res.retryable ? 0 : HOUR)
                }
            } else resumed = true

            if (!item.sent) {
                const ok = await this.sendBytes(item, resumed)
                if (!ok) return
            }
        }

        const done = await this.d.api.uploadComplete(target)
        if (done.ok) {
            item.state = "confirmed"
            item.confirmedAt = this.d.clock.now()
            item.object = done.data.object
            item.lastError = undefined
            this.save()
            log.session(item.tenant, `upload ${item.id}: confirmed (${item.size} bytes)`, "upload")
            return
        }
        if (done.code === "upload_mismatch" || done.code === "upload_missing") {
            // The app threw the object away (or never saw it): start this file again.
            item.sessionUri = undefined
            item.sent = false
            item.sha256 = undefined
            log.session(item.tenant, `upload ${item.id}: ${done.code}; sending again`, "upload")
            return this.backoff(item, done.code)
        }
        if (done.code === "not_found" || done.code === "state_locked") {
            item.state = "rejected"
            item.lastError = done.code
            this.save()
            log.session(item.tenant, `upload ${item.id}: refused at completion (${done.code}); kept on disk`, "upload")
            return
        }
        log.session(item.tenant, `upload ${item.id}: completion failed (${done.code})`, "upload")
        this.backoff(item, done.code, done.retryable ? 0 : HOUR)
    }

    /** Sends whatever the store does not have yet. True when every byte is in. */
    private async sendBytes(item: UploadItem, resumed: boolean): Promise<boolean> {
        const t = this.d.transport
        const uri = item.sessionUri!
        const total = item.size!
        let offset = 0
        if (resumed) {
            const st = await t.status(uri, total)
            if (st.state === "done") return this.markSent(item)
            if (st.state === "gone") return this.sessionGone(item)
            if (st.state === "error") {
                this.backoff(item, st.detail)
                return false
            }
            offset = st.next
        }
        const fd = openSync(item.path, "r")
        let stalls = 0
        try {
            while (offset < total) {
                if (this.d.shouldPause()) return false
                const len = Math.min(CHUNK_BYTES, total - offset)
                const buf = Buffer.alloc(len)
                readSync(fd, buf, 0, len, offset)
                const ans = await t.put(uri, buf, offset, total)
                if (ans.state === "done") return this.markSent(item)
                if (ans.state === "gone") return this.sessionGone(item)
                if (ans.state === "error") {
                    this.backoff(item, ans.detail)
                    return false
                }
                if (ans.next <= offset && ++stalls > 3) {
                    this.backoff(item, "no_progress")
                    return false
                }
                offset = ans.next
            }
        } finally {
            closeSync(fd)
        }
        return this.markSent(item)
    }

    private markSent(item: UploadItem): boolean {
        item.sent = true
        this.save()
        return true
    }

    private sessionGone(item: UploadItem): boolean {
        item.sessionUri = undefined
        this.backoff(item, "session_gone")
        return false
    }
}

function safeSize(path: string): number {
    try {
        return statSync(path).size
    } catch {
        return 0
    }
}
