import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Agent } from "../agent"
import type { AnalysisRunner } from "../process/analysis-worker"
import { Processor } from "../process/processor"
import { Recutter } from "../process/recut"
import type { ProcessRunner } from "../process/runner"
import { NoneTranscriber, type Transcriber } from "../process/transcript"
import { parseConfig, type LocalConfig } from "../config"
import { Logger } from "../logger"
import type { Platform } from "../platform"
import type { CapturedFile, ReaperDriver } from "../reaper"
import type { ApiResult, HeartbeatAnswer, ServerApi } from "../server-api"
import { FakeSoundSource } from "../sound"
import type { ResumableTransport, TransportAnswer } from "../uploader"
import { Uploader } from "../uploader"
import { sha256Hex } from "../util/safe"
import type { Clock } from "../util/time"
import type {
    AckBody,
    HeartbeatBody,
    LogsBody,
    ManifestAnswer,
    RecorderAction,
    RecorderConfigResponse,
    RecorderRecut,
    RecorderRequest,
    RecutReportBody,
    ServiceManifest,
    SessionStartBody,
    SessionUpdateBody,
    UploadSessionBody,
    UploadTargetBody,
} from "../wire"

/** Test doubles for every edge of the agent. Nothing here touches hardware or the network. */

export class FakeClock implements Clock {
    constructor(public t: number) {}
    now(): number {
        return this.t
    }
    advance(ms: number): void {
        this.t += ms
    }
}

export function tempDir(prefix = "rec-test-"): string {
    return mkdtempSync(join(tmpdir(), prefix))
}

type Ok<T> = ApiResult<T>
const ok = <T>(data: T, status = 200): Ok<T> => ({ ok: true, status, data })
const err = <T>(status: number, code: string): Ok<T> => ({ ok: false, status, code, retryable: status === 0 || status === 429 || status >= 500 })

/** An in-memory app. Mirrors the device routes' rules the agent depends on. */
export class FakeServer implements ServerApi {
    tenants: Array<{ tenant: string; todayUrl: string | null }> = [{ tenant: "crc", todayUrl: "https://crc.example/today.json" }]
    requests: RecorderRequest[] = []
    actions: RecorderAction[] = []
    todayDocs: Record<string, unknown> = {}
    heartbeats: HeartbeatBody[] = []
    sessionsStarted: SessionStartBody[] = []
    sessionUpdates: SessionUpdateBody[] = []
    acks: AckBody[] = []
    logCalls: LogsBody[] = []
    uploadSessions: UploadSessionBody[] = []
    completes: UploadTargetBody[] = []
    /** Everything the agent did, in order: "ack:<id>:<status>", "heartbeat:<recording>", "session:start"… */
    events: string[] = []
    offline = false
    /** The app's clock minus ours (negative: our clock runs fast). */
    skewMs = 0
    sessionOffline = false
    sessionRefusal: string | null = null
    now: () => number = () => Date.now()
    private sessions = new Map<string, string>()

    private gate<T>(): Ok<T> | null {
        return this.offline ? err<T>(0, "network") : null
    }

    async config(): Promise<ApiResult<RecorderConfigResponse>> {
        const g = this.gate<RecorderConfigResponse>()
        if (g) return g
        const t = this.now() + this.skewMs
        return ok({
            recorderId: "rcdr-0000000000000001",
            name: "Booth",
            site: "synagogue",
            tenants: this.tenants,
            requests: this.requests.filter((r) => r.expiresAt > t),
            actions: this.actions.filter((a) => a.expiresAt > t),
        })
    }

    async heartbeat(body: HeartbeatBody): Promise<ApiResult<HeartbeatAnswer>> {
        const g = this.gate<HeartbeatAnswer>()
        if (g) return g
        const listed = this.tenants.map((t) => t.tenant)
        for (const t of [body.recordingOrgId, body.nextRecordingOrgId]) if (typeof t === "string" && !listed.includes(t)) return err(400, "tenant_not_allowed")
        this.heartbeats.push(JSON.parse(JSON.stringify(body)))
        this.events.push(`heartbeat:${body.recording}`)
        return ok({ ok: true, at: new Date(this.now() + this.skewMs).toISOString(), recuts: body.recording ? [] : this.recuts })
    }

    /** Open re-cuts handed out in the heartbeat answer. */
    recuts: RecorderRecut[] = []
    recutReports: RecutReportBody[] = []
    recutAnswer: (b: RecutReportBody) => ApiResult<{ ok: true; status: string; stale?: boolean }> = (b) => ok({ ok: true as const, status: b.status === "done" ? "done" : "open" })
    async recut(body: RecutReportBody) {
        const g = this.gate<{ ok: true; status: string; stale?: boolean }>()
        if (g) return g
        this.recutReports.push(body)
        this.events.push(`recut:${body.recordingId}:${body.rev}:${body.status}`)
        return this.recutAnswer(body)
    }

    async startSession(body: SessionStartBody) {
        if (this.offline || this.sessionOffline) return err<{ serviceRecordingId: string; visibility: string; created: boolean }>(0, "network")
        if (this.sessionRefusal) return err<{ serviceRecordingId: string; visibility: string; created: boolean }>(403, this.sessionRefusal)
        this.sessionsStarted.push(body)
        this.events.push("session:start")
        const id = this.sessions.get(body.sessionKey) ?? `srec-${sha256Hex(body.sessionKey).slice(0, 20)}`
        const created = !this.sessions.has(body.sessionKey)
        this.sessions.set(body.sessionKey, id)
        return ok({ serviceRecordingId: id, visibility: "public", created }, created ? 201 : 200)
    }

    async updateSession(body: SessionUpdateBody) {
        const g = this.gate<{ serviceRecordingId: string; state: string }>()
        if (g) return g
        this.sessionUpdates.push(body)
        this.events.push(`session:update:${body.state ?? "end"}`)
        return ok({ serviceRecordingId: body.serviceRecordingId, state: body.state ?? "recording" })
    }

    uploadSessionAnswer: (b: UploadSessionBody) => ApiResult<{ sessionUri: string }> = (b) =>
        ok({ sessionUri: `https://storage.googleapis.com/upload/storage/v1/b/x/o?upload_id=${sha256Hex(JSON.stringify(b)).slice(0, 12)}` })
    completeAnswer: (b: UploadTargetBody) => ApiResult<{ ok: true; object: string; already?: boolean }> = (b) => ok({ ok: true as const, object: `${b.tenant}/x` })

    async uploadSession(body: UploadSessionBody) {
        const g = this.gate<{ sessionUri: string }>()
        if (g) return g
        this.uploadSessions.push(body)
        return this.uploadSessionAnswer(body)
    }

    async uploadComplete(body: UploadTargetBody) {
        const g = this.gate<{ ok: true; object: string; already?: boolean }>()
        if (g) return g
        this.completes.push(body)
        return this.completeAnswer(body)
    }

    async ack(body: AckBody) {
        const g = this.gate<{ ok: true; status: string }>()
        if (g) return g
        this.acks.push(body)
        this.events.push(`ack:${body.id}:${body.status}`)
        return ok({ ok: true as const, status: body.status })
    }

    async logs(body: LogsBody) {
        const g = this.gate<{ ok: true; stored: number; kept: number }>()
        if (g) return g
        const listed = this.tenants.map((t) => t.tenant)
        if (body.tenant !== undefined && !listed.includes(body.tenant)) return err<{ ok: true; stored: number; kept: number }>(400, "tenant_not_allowed")
        this.logCalls.push(JSON.parse(JSON.stringify(body)))
        return ok({ ok: true as const, stored: body.lines.length, kept: body.lines.length })
    }

    /** What GET /brief answers: null = 404 (no brief), a number = that HTTP status, anything else = the body. */
    briefAnswer: unknown = null
    briefCalls: string[] = []
    async brief(serviceRecordingId: string): Promise<ApiResult<unknown>> {
        const g = this.gate<unknown>()
        if (g) return g
        this.briefCalls.push(serviceRecordingId)
        if (this.briefAnswer === null) return err<unknown>(404, "not_found")
        if (typeof this.briefAnswer === "number") return err<unknown>(this.briefAnswer, `http_${this.briefAnswer}`)
        return ok(JSON.parse(JSON.stringify(this.briefAnswer)))
    }

    /** What POST /manifest answers: a status (404 = route not built yet; retryable) or 200. */
    manifestStatus = 200
    manifests: ServiceManifest[] = []
    async postManifest(body: ServiceManifest): Promise<ApiResult<ManifestAnswer>> {
        const g = this.gate<ManifestAnswer>()
        if (g) return g
        if (this.manifestStatus !== 200) {
            const r = err<ManifestAnswer>(this.manifestStatus, `http_${this.manifestStatus}`)
            return !r.ok && r.status === 404 ? { ...r, retryable: true } : r
        }
        this.manifests.push(JSON.parse(JSON.stringify(body)))
        this.events.push("manifest")
        return ok({ ok: true as const, state: "processed" })
    }

    async today(url: string) {
        const g = this.gate<unknown>()
        if (g) return g
        return url in this.todayDocs ? ok(this.todayDocs[url]) : err<unknown>(404, "not_found")
    }

    ackStatuses(id: string): string[] {
        return this.acks.filter((a) => a.id === id).map((a) => a.status)
    }
}

/** Reaper that "records" into a temp folder: files appear on record() and grow when told. */
export class FakeReaper implements ReaperDriver {
    alive = true
    recording = false
    stalled = new Set<number>()
    restarts = 0
    takes = 0
    private files: CapturedFile[] = []

    constructor(
        private readonly dir: string,
        public channels: number[],
    ) {
        mkdirSync(dir, { recursive: true })
    }

    async ping(): Promise<boolean> {
        return this.alive
    }

    async record(): Promise<void> {
        if (!this.alive) throw new Error("reaper not running")
        this.recording = true
        this.takes++
        this.files = this.channels.map((ch) => {
            const path = join(this.dir, `ch${String(ch).padStart(2, "0")}-take${this.takes}.wav`)
            writeFileSync(path, Buffer.alloc(16, ch))
            return { channel: ch, path, size: 16 }
        })
    }

    /** Writes more audio to every armed file that is not stalled. */
    grow(bytes = 64): void {
        if (!this.recording) return
        for (const f of this.files) {
            if (this.stalled.has(f.channel)) continue
            appendFileSync(f.path, Buffer.alloc(bytes, f.channel))
            f.size += bytes
        }
    }

    async stop(): Promise<void> {
        this.recording = false
    }

    async takeFiles(): Promise<CapturedFile[]> {
        return this.files.map((f) => ({ ...f }))
    }

    async restart(): Promise<void> {
        this.restarts++
        this.recording = false
        this.stalled.clear()
    }

    async close(): Promise<void> {}
}

export class FakePlatform implements Platform {
    free: number | null = 500e9
    mains: boolean | null = true
    boot = 1_000
    reboots = 0
    exits = 0
    kills = 0
    events: string[] = []
    async freeDiskBytes() {
        return this.free
    }
    async onMains() {
        return this.mains
    }
    async killReaper() {
        this.kills++
    }
    secureOk = true
    secured: string[] = []
    secureFile(path: string) {
        this.secured.push(path)
        return this.secureOk
    }
    async reboot() {
        this.reboots++
        this.events.push("reboot")
    }
    bootTime() {
        return this.boot
    }
    exitForRestart() {
        this.exits++
        this.events.push("exit")
    }
}

/** A resumable upload store: keeps bytes per session URI. */
export class FakeTransport implements ResumableTransport {
    stored = new Map<string, Buffer>()
    puts = 0
    failNextPut = false
    gone = new Set<string>()
    async status(uri: string, total: number): Promise<TransportAnswer> {
        if (this.gone.has(uri)) return { state: "gone" }
        const have = this.stored.get(uri)?.length ?? 0
        return have >= total ? { state: "done" } : { state: "partial", next: have }
    }
    async put(uri: string, chunk: Buffer, start: number, total: number): Promise<TransportAnswer> {
        this.puts++
        if (this.gone.has(uri)) return { state: "gone" }
        if (this.failNextPut) {
            this.failNextPut = false
            return { state: "error", detail: "network" }
        }
        const have = this.stored.get(uri) ?? Buffer.alloc(0)
        if (start !== have.length) return { state: "partial", next: have.length }
        const next = Buffer.concat([have, chunk])
        this.stored.set(uri, next)
        return next.length >= total ? { state: "done" } : { state: "partial", next: next.length }
    }
}

export function testConfig(dataDir: string, over: Record<string, unknown> = {}): LocalConfig {
    return parseConfig({
        serverUrl: "https://app.example",
        siteName: "Test booth",
        timeZone: "America/Chicago",
        sound: { device: "Fake 4", channelCount: 4 },
        channels: [
            { number: 1, name: "Lectern", expectSignal: true },
            { number: 2, name: "Piano" },
            { number: 3, name: "Room", kept: false },
            { number: 4, name: "Mix" },
        ],
        trigger: "both",
        reaper: { captureDir: join(dataDir, "capture"), exePath: "reaper.exe", projectPath: "service.rpp" },
        dataDir,
        stemsAnytime: true,
        autoUpdate: false,
        ...over,
    })
}

export interface Rig {
    clock: FakeClock
    server: FakeServer
    reaper: FakeReaper
    sound: FakeSoundSource
    platform: FakePlatform
    transport: FakeTransport
    log: Logger
    uploader: Uploader
    processor: Processor | null
    recutter: Recutter | null
    agent: Agent
    config: LocalConfig
    /** A fresh agent on the same disk (a restart). */
    restart(): Rig
}

export function makeRig(opts: { start?: number; dataDir?: string; config?: Record<string, unknown>; server?: FakeServer; version?: string; runner?: ProcessRunner; transcriber?: Transcriber; analysisRunner?: AnalysisRunner } = {}): Rig {
    const dataDir = opts.dataDir ?? tempDir()
    const clock = new FakeClock(opts.start ?? Date.parse("2026-12-11T20:00:00Z"))
    const server = opts.server ?? new FakeServer()
    server.now = () => clock.now()
    const config = testConfig(dataDir, opts.config)
    const reaper = new FakeReaper(config.reaper.captureDir, config.channels.map((c) => c.number))
    const sound = new FakeSoundSource("Fake 4", 4, 0.2)
    const platform = new FakePlatform()
    const transport = new FakeTransport()
    const log = new Logger(clock, join(dataDir, "logs"))
    let agent: Agent | null = null
    const uploader = new Uploader({
        clock,
        api: server,
        transport,
        log,
        queuePath: join(dataDir, "uploads.json"),
        sessionIdFor: (id) => agent?.sessionIdFor(id) ?? null,
        mayUpload: (item, now) => agent?.mayUpload(item.kind, now) ?? false,
        shouldPause: () => !!agent?.active(),
    })
    const processor = opts.runner && config.process ? new Processor({ config, clock, api: server, runner: opts.runner, platform, log, uploader, transcriber: opts.transcriber ?? new NoneTranscriber(), mayRun: () => agent?.mayProcess() ?? false, analysisRunner: opts.analysisRunner }) : null
    const recutter = opts.runner && config.process ? new Recutter({ config, clock, api: server, runner: opts.runner, log, uploader, localFor: (id) => agent?.recutSourceFor(id) ?? null, mayRun: () => agent?.mayRecut() ?? false }) : null
    agent = new Agent({ config, clock, api: server, reaper, sound, platform, log, uploader, processor, recutter, updater: null, version: opts.version ?? "1.0.0", installDir: null })
    const rig: Rig = {
        clock,
        server,
        reaper,
        sound,
        platform,
        transport,
        log,
        uploader,
        processor,
        recutter,
        agent,
        config,
        restart: () => makeRig({ ...opts, start: clock.now(), dataDir, server }),
    }
    return rig
}

export function startRequest(id: string, tenant: string, at: number, extra: Partial<RecorderRequest> = {}): RecorderRequest {
    return { id, tenant, kind: "start", at: new Date(at).toISOString(), expiresAt: at + 120_000, ...extra }
}

export function stopRequest(id: string, tenant: string, at: number, extra: Partial<RecorderRequest> = {}): RecorderRequest {
    return { id, tenant, kind: "stop", at: new Date(at).toISOString(), expiresAt: at + 120_000, ...extra }
}

export function action(id: string, name: RecorderAction["action"], at: number, tenant = "crc"): RecorderAction {
    return { id, tenant, action: name, at: new Date(at).toISOString(), expiresAt: at + 600_000 }
}

/** Item ids the server would mint. */
export const rq = (n: number) => `rq-${n.toString(16).padStart(16, "0")}`
export const ra = (n: number) => `ra-${n.toString(16).padStart(16, "0")}`
