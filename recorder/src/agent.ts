import { mkdirSync, rmSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

import { finishPending, handleAction, type AckOutcome, type PendingFinish, type ReprocessRefusal } from "./actions"
import type { LocalConfig } from "./config"
import { decide, nextRecording, selfChecksDue, type ActiveRecording, type Origin, type StartDecision, type StopReason } from "./controller"
import { pruneLogs, pruneUploads } from "./disk-guard"
import type { Logger } from "./logger"
import type { Platform } from "./platform"
import type { CapturedFile, ReaperDriver } from "./reaper"
import { mergeSchedule, parseToday, type ScheduleCacheEntry, type ScheduledService } from "./schedule"
import { diskNeeded, runSelfCheck } from "./self-check"
import type { ServerApi } from "./server-api"
import { SILENCE_PEAK, type SoundSource } from "./sound"
import type { ProcessJob, Processor } from "./process/processor"
import { RECUT_EVERY_MS, RECUT_QUIET_BEFORE_MS, type Recutter } from "./process/recut"
import { mayUploadNow } from "./upload-policy"
import type { Uploader } from "./uploader"
import type { Updater } from "./updater"
import { markHealthy } from "./updater"
import { isInside, isPlainFile, isRealDir, moveCaptured, readJson, writeJsonAtomic } from "./util/files"
import { ITEM_ID_RE, LOCAL_ID_RE, SERVICE_RECORDING_ID_RE, SERVICE_TYPE_RE, SETLIST_ID_RE, TENANT_RE, cleanName, newLocalId, sessionKeyFor } from "./util/safe"
import { DAY, HOUR, MINUTE, SECOND, clockOffset, localDate, type Clock } from "./util/time"
import { FileWatchdog, WATCHDOG_INTERVAL_MS } from "./watchdog"
import { MAX_PART, type AckBody, type HeartbeatBody, type RecorderAction, type RecorderAckStatus, type RecorderRequest, type SelfCheckResult } from "./wire"

/**
 * The agent: a loop of short ticks (one a second in service) that polls the
 * app, reads the schedule, runs the controller's decisions, splits files every
 * 15 minutes, watches the files, keeps sessions in step with the app, sends
 * heartbeats and logs, and keeps the uploader going. Every piece of hardware
 * and every network call is behind an interface, so tests drive it with fakes
 * and a fake clock.
 */

export const SPLIT_EVERY_MS = 15 * MINUTE
export const HEARTBEAT_EVERY_MS = 30 * SECOND
/** The app allows 6 heartbeats a minute; this keeps us at 5 or fewer. */
export const HEARTBEAT_MIN_GAP_MS = 12 * SECOND
export const CONFIG_EVERY_BUTTON_MS = 15 * SECOND
export const CONFIG_EVERY_MS = 60 * SECOND
export const SCHEDULE_EVERY_MS = 15 * MINUTE
export const LOGS_EVERY_MS = 20 * SECOND
export const DISK_EVERY_MS = 10 * MINUTE
export const UPDATE_EVERY_MS = 6 * HOUR
export const SESSION_RETRY_MS = 60 * SECOND
/** No automatic update this close to the next recording. */
export const UPDATE_QUIET_BEFORE_MS = 2 * HOUR
/** Disruptive admin actions are refused this close to the next recording (the app's own busy window). */
export const ACTION_QUIET_BEFORE_MS = 30 * MINUTE
export const PENDING_CHECK_EVERY_MS = 60 * SECOND
export const PROCESS_EVERY_MS = 30 * SECOND
export const KEEP_UNKEPT_RECORDINGS_MS = 28 * DAY

export interface LocalRecording {
    localId: string
    tenant: string
    origin: Origin
    sessionKey: string
    name: string
    setlistId?: string
    serviceType?: string
    eventDate: string
    startedAt: number
    endedAt?: number
    stopReason?: StopReason | "abandoned"
    serviceRecordingId?: string
    /** The app refused the session for good (code). */
    sessionRefused?: string
    lastSessionTry?: number
    part: number
    partStartedAt: number
    /** Levels were readable at least once during the recording. */
    levelsKnown: boolean
    /** Some channel carried signal at least once. */
    signalSeen: boolean
    outcome?: "kept" | "console_off" | "abandoned"
    endSent?: boolean
    uploadedSent?: boolean
    /** After-the-service processing finished: manifest sent, stems only (no board mix), or given up. */
    processed?: "posted" | "stems_only" | "failed"
    /** The disk guard removed this (discarded or abandoned) recording's folder. */
    pruned?: boolean
}

interface Sidecar {
    localId: string
    tenant: string
    /** Data only: never used in a path. */
    name: string
    sessionKey: string
    serviceRecordingId?: string
    startedAt: string
    endedAt?: string
    outcome?: string
    splits: Array<{ part: number; startedAt: string; endedAt: string; files: Array<{ channel: number; file: string; bytes: number }> }>
    gaps: Array<{ from: string; to: string; reason: string }>
}

export interface AgentState {
    tenants: string[]
    todayUrls: Record<string, string | null>
    handled: Record<string, number>
    done: Record<string, number>
    fired: Record<string, number>
    pendingFinish: PendingFinish[]
    acks: AckBody[]
    recordings: LocalRecording[]
    active: string | null
    scheduleCache: Record<string, ScheduleCacheEntry>
}

const emptyState = (): AgentState => ({
    tenants: [],
    todayUrls: {},
    handled: {},
    done: {},
    fired: {},
    pendingFinish: [],
    acks: [],
    recordings: [],
    active: null,
    scheduleCache: {},
})

export interface AgentDeps {
    config: LocalConfig
    clock: Clock
    api: ServerApi
    reaper: ReaperDriver
    sound: SoundSource
    platform: Platform
    log: Logger
    uploader: Uploader
    /** After-the-service processing; absent or null when the site has no `process` config. */
    processor?: Processor | null
    /** Re-cuts a leader asked for on the review screen; absent or null without processing. */
    recutter?: Recutter | null
    updater: Updater | null
    version: string
    installDir: string | null
}

export class Agent {
    state: AgentState
    private readonly statePath: string
    private last: Record<string, number> = {}
    private hbDirty = true
    private pendingSelfCheck: SelfCheckResult | null = null
    private lastSelfCheck: SelfCheckResult | null = null
    /** The offset applied to our clock (median of the last three heartbeats, clamped to ±10 min). */
    clockOffsetMs: number | null = null
    /** What the heartbeats measured, before the clamp (the self-check judges this). */
    clockMeasuredMs: number | null = null
    private offsetSamples: number[] = []
    private clockWarned = false
    private allSilentSince: number | null = null
    private watchdog: FileWatchdog
    private healthyMarked = false
    private paired = true
    private started = false
    /** Windows was asked to restart: stay up, start nothing new. */
    rebooting = false

    constructor(private readonly d: AgentDeps) {
        this.statePath = join(d.config.dataDir, "state.json")
        this.state = { ...emptyState(), ...readJson<Partial<AgentState>>(this.statePath, {}) }
        this.watchdog = new FileWatchdog(d.config.channels.map((c) => c.number))
    }

    // ── helpers ──────────────────────────────────────────────────────────

    private now(): number {
        return this.d.clock.now()
    }

    save(): void {
        writeJsonAtomic(this.statePath, this.state)
    }

    private due(name: string, every: number): boolean {
        const now = this.now()
        const last = this.last[name]
        if (last !== undefined && now - last < every) return false
        this.last[name] = now
        return true
    }

    active(): LocalRecording | null {
        return this.state.active ? (this.state.recordings.find((r) => r.localId === this.state.active) ?? null) : null
    }

    /** Recording as the app may be told: a session is open for it. */
    isReportedRecording(): boolean {
        const a = this.active()
        return !!(a && a.serviceRecordingId)
    }

    private recDir(r: LocalRecording): string {
        return join(this.d.config.dataDir, "recordings", r.localId)
    }

    private sidecarPath(r: LocalRecording): string {
        return join(this.recDir(r), "recording.json")
    }

    private updateSidecar(r: LocalRecording, f: (s: Sidecar) => void): void {
        const path = this.sidecarPath(r)
        const s = readJson<Sidecar>(path, {
            localId: r.localId,
            tenant: r.tenant,
            name: r.name,
            sessionKey: r.sessionKey,
            startedAt: new Date(r.startedAt).toISOString(),
            splits: [],
            gaps: [],
        })
        f(s)
        if (r.serviceRecordingId) s.serviceRecordingId = r.serviceRecordingId
        writeJsonAtomic(path, s)
    }

    private schedule(): ScheduledService[] {
        return mergeSchedule(this.state.scheduleCache, this.state.tenants)
    }

    private doneSet(): Set<string> {
        return new Set(Object.keys(this.state.done))
    }

    private controllerActive(): ActiveRecording | null {
        const a = this.active()
        return a ? { localId: a.localId, tenant: a.tenant, origin: a.origin, startedAt: a.startedAt } : null
    }

    next(): { at: number; tenant: string } | null {
        return nextRecording({
            now: this.now(),
            trigger: this.d.config.trigger,
            tenants: this.state.tenants,
            schedule: this.schedule(),
            done: this.doneSet(),
            active: this.controllerActive(),
        })
    }

    private markHandled(id: string): void {
        this.state.handled[id] = this.now()
        this.save()
    }

    /** Ack straight away. */
    async ackNow(kind: "request" | "action", id: string, status: RecorderAckStatus, message: string): Promise<AckOutcome> {
        const res = await this.d.api.ack({ kind, id, status, message })
        if (res.ok) return "ok"
        if (res.retryable) return "retry"
        this.d.log.machine(`ack ${kind} ${id} ${status} refused by the app (${res.code})`)
        return "refused"
    }

    /** Ack through the outbox: retried until the app answers. Order is kept. */
    private queueAck(kind: "request" | "action", id: string, status: RecorderAckStatus, message: string): void {
        this.state.acks.push({ kind, id, status, message })
        this.save()
    }

    private async flushAcks(): Promise<void> {
        while (this.state.acks.length) {
            const a = this.state.acks[0]
            const out = await this.ackNow(a.kind, a.id, a.status, a.message ?? "")
            if (out === "retry") return
            this.state.acks.shift()
            this.save()
        }
    }

    // ── the loop ─────────────────────────────────────────────────────────

    /** Once, before the first tick: report on actions the last run began, resume a recording. */
    async start(): Promise<void> {
        this.started = true
        const log = this.d.log
        log.machine(`agent ${this.d.version} starting at site ${this.d.config.siteName}`)
        if (this.state.pendingFinish.length) {
            this.state.pendingFinish = await finishPending(this.state.pendingFinish, {
                ack: (id, status, message) => this.ackNow("action", id, status, message),
                version: this.d.version,
                bootTime: () => this.d.platform.bootTime(),
                now: () => this.now(),
                log,
            })
            this.save()
        }
        const a = this.active()
        if (a) {
            // The agent stopped mid-recording (crash, power cut): what was written stays; record into a new part.
            log.session(a.tenant, `resuming recording ${a.localId} after a restart`)
            const files = await this.d.reaper.takeFiles(a.partStartedAt).catch(() => [])
            this.collectPart(a, files, this.now())
            this.updateSidecar(a, (s) => s.gaps.push({ from: new Date(a.partStartedAt).toISOString(), to: new Date(this.now()).toISOString(), reason: "agent restart" }))
            await this.d.reaper.record().catch((err) => log.session(a.tenant, `reaper record failed: ${(err as Error).message}`, "reaper"))
            a.part = Math.min(a.part + 1, MAX_PART)
            a.partStartedAt = this.now()
            this.save()
        }
        await this.runSelfCheck("startup")
        // Measure the clock against the app's before the first decision about item expiry.
        this.last.heartbeat = this.now()
        await this.heartbeat()
    }

    /** Our clock corrected to the app's (judges item expiry). */
    serverNow(): number {
        return this.now() + (this.clockOffsetMs ?? 0)
    }

    /** Why a disruptive action must wait now, or null. */
    busyReason(): string | null {
        if (this.active()) return "recording in progress"
        const next = this.next()
        if (next && next.at - this.now() < ACTION_QUIET_BEFORE_MS) return "a scheduled recording starts within 30 minutes"
        return null
    }

    private async checkPending(): Promise<void> {
        if (!this.state.pendingFinish.length) {
            this.rebooting = false
            return
        }
        this.state.pendingFinish = await finishPending(this.state.pendingFinish, {
            ack: (id, status, message) => this.ackNow("action", id, status, message),
            version: this.d.version,
            bootTime: () => this.d.platform.bootTime(),
            now: () => this.now(),
            log: this.d.log,
        })
        if (!this.state.pendingFinish.some((p) => p.action === "reboot")) this.rebooting = false
        this.save()
    }

    async tick(): Promise<void> {
        if (!this.started) await this.start()
        const cfg = this.d.config
        const configEvery = cfg.trigger === "schedule" ? CONFIG_EVERY_MS : CONFIG_EVERY_BUTTON_MS
        let requests: RecorderRequest[] = []
        let actions: RecorderAction[] = []
        if (this.due("config", configEvery)) {
            const got = await this.pollConfig()
            requests = got.requests
            actions = got.actions
        }
        if (this.due("schedule", SCHEDULE_EVERY_MS)) await this.pollSchedules()
        if (this.due("pending", PENDING_CHECK_EVERY_MS)) await this.checkPending()
        await this.sampleLevels()
        await this.control(requests)
        for (const a of [...actions].sort((x, y) => x.at.localeCompare(y.at))) await this.runAction(a)
        await this.splitIfDue()
        if (this.active() && this.due("watchdog", WATCHDOG_INTERVAL_MS)) await this.checkFiles()
        await this.reconcileSessions()
        await this.scheduledSelfChecks()
        await this.flushAcks()
        const hbAge = this.now() - (this.last.heartbeat ?? -Infinity)
        if (hbAge >= HEARTBEAT_EVERY_MS || (this.hbDirty && hbAge >= HEARTBEAT_MIN_GAP_MS)) {
            this.last.heartbeat = this.now()
            await this.heartbeat()
        }
        if (this.due("logs", LOGS_EVERY_MS)) await this.d.log.flush(this.d.api)
        if (this.due("disk", DISK_EVERY_MS)) await this.diskGuard()
        this.kickUploader()
        if (this.due("process", PROCESS_EVERY_MS)) this.kickProcessor()
        if (this.due("recut", RECUT_EVERY_MS)) this.kickRecutter()
        if (this.d.updater && cfg.autoUpdate && this.due("update", UPDATE_EVERY_MS)) await this.autoUpdate()
    }

    // ── config and schedule ──────────────────────────────────────────────

    async pollConfig(): Promise<{ requests: RecorderRequest[]; actions: RecorderAction[] }> {
        const res = await this.d.api.config()
        if (!res.ok) {
            if (res.status === 401 && this.paired) {
                this.paired = false
                this.d.log.machine("the app refused the device token: pair this recorder again")
            } else if (res.status !== 401) this.d.log.machine(`config poll failed (${res.code})`)
            return { requests: [], actions: [] }
        }
        this.paired = true
        const tenants = (res.data.tenants ?? []).filter((t) => typeof t?.tenant === "string" && TENANT_RE.test(t.tenant))
        this.state.tenants = tenants.map((t) => t.tenant)
        this.state.todayUrls = Object.fromEntries(tenants.map((t) => [t.tenant, typeof t.todayUrl === "string" ? t.todayUrl : null]))
        const fresh = <T extends { id: string }>(xs: T[] | undefined) => (xs ?? []).filter((x) => typeof x?.id === "string" && ITEM_ID_RE.test(x.id) && !(x.id in this.state.handled))
        this.save()
        return { requests: fresh(res.data.requests), actions: fresh(res.data.actions) }
    }

    async pollSchedules(): Promise<void> {
        for (const tenant of this.state.tenants) {
            const url = this.state.todayUrls[tenant]
            if (!url) continue
            const res = await this.d.api.today(url)
            if (res.ok) {
                this.state.scheduleCache[tenant] = { tenant, fetchedAt: this.now(), services: parseToday(tenant, res.data) }
            } else if (res.status === 404) {
                // Not emitted yet, or the feed is off: an empty schedule, not an error.
                this.state.scheduleCache[tenant] = { tenant, fetchedAt: this.now(), services: [] }
            } else {
                this.d.log.machine(`schedule for a tenant could not be read (${res.code}); using the cached copy`)
            }
        }
        for (const t of Object.keys(this.state.scheduleCache)) if (!this.state.tenants.includes(t)) delete this.state.scheduleCache[t]
        // Forget old marks.
        const cutoff = this.now() - 7 * DAY
        for (const m of [this.state.done, this.state.fired, this.state.handled]) for (const [k, v] of Object.entries(m)) if (v < cutoff) delete m[k]
        this.save()
    }

    // ── levels, control, start and stop ──────────────────────────────────

    private async sampleLevels(): Promise<void> {
        const a = this.active()
        if (!a) {
            this.allSilentSince = null
            return
        }
        const levels = await this.d.sound.levels().catch(() => null)
        if (!levels) {
            this.allSilentSince = null
            return
        }
        a.levelsKnown = true
        const channels = this.d.config.channels.map((c) => c.number)
        const loud = channels.some((n) => (levels[n - 1] ?? 0) >= SILENCE_PEAK)
        if (loud) {
            if (!a.signalSeen) this.d.log.session(a.tenant, "signal present")
            a.signalSeen = true
            this.allSilentSince = null
        } else if (this.allSilentSince === null) this.allSilentSince = this.now()
    }

    async control(requests: RecorderRequest[]): Promise<void> {
        const decisions = decide({
            now: this.now(),
            serverNow: this.serverNow(),
            trigger: this.d.config.trigger,
            tenants: this.state.tenants,
            schedule: this.schedule(),
            done: this.doneSet(),
            active: this.controllerActive(),
            allSilentSince: this.allSilentSince,
            requests,
        })
        // Every request id is remembered before anything is done about it.
        for (const r of requests) this.state.handled[r.id] = this.now()
        if (requests.length) this.save()
        for (const dcs of decisions) {
            if (dcs.type === "stop") await this.endRecording(dcs.reason)
            else if (dcs.type === "start") {
                if (!this.rebooting) await this.beginRecording(dcs)
                else if (dcs.origin.type === "request") this.queueAck("request", dcs.origin.requestId, "failed", "The machine is restarting.")
                // A scheduled start waits: after the restart the window is still open.
            }
            else if (dcs.type === "ack") this.queueAck("request", dcs.id, dcs.status, dcs.message)
            else if (dcs.type === "skip") {
                this.state.done[dcs.key] = this.now()
                const s = this.schedule().find((x) => x.key === dcs.key)
                // Tagged for the skipped service's tenant: never name the tenant whose recording is running.
                const why = dcs.reason === "in_use" ? "recorder in use" : dcs.reason
                if (s) this.d.log.session(s.tenant, `scheduled service not recorded (${why})`)
                this.save()
            }
        }
    }

    async beginRecording(dcs: StartDecision): Promise<void> {
        // Processing and re-cuts never compete with a recording: stop their running child now; the step is redone later.
        this.d.processor?.yield()
        this.d.recutter?.yield()
        const now = this.now()
        const cfg = this.d.config
        const eventDate = dcs.eventDate ?? localDate(now, cfg.timeZone)
        const rec: LocalRecording = {
            localId: newLocalId(now),
            tenant: dcs.tenant,
            origin: dcs.origin,
            sessionKey: dcs.origin.type === "schedule" ? sessionKeyFor("sch", dcs.origin.key) : sessionKeyFor("req", dcs.origin.requestId),
            name: cleanName(dcs.name, `Recording ${eventDate}`),
            ...(dcs.setlistId && SETLIST_ID_RE.test(dcs.setlistId) ? { setlistId: dcs.setlistId } : {}),
            ...(dcs.serviceType && SERVICE_TYPE_RE.test(dcs.serviceType) ? { serviceType: dcs.serviceType } : {}),
            eventDate,
            startedAt: now,
            part: 0,
            partStartedAt: now,
            levelsKnown: false,
            signalSeen: false,
        }
        if (dcs.origin.type === "schedule") this.state.done[dcs.origin.key] = now
        this.state.recordings.push(rec)
        this.state.active = rec.localId
        try {
            mkdirSync(this.recDir(rec), { recursive: true })
            this.save()
            this.updateSidecar(rec, () => undefined)
        } catch (err) {
            // Disk full or unwritable: we could not remember this recording, so it did not start.
            this.state.recordings = this.state.recordings.filter((r) => r !== rec)
            this.state.active = null
            this.d.log.session(rec.tenant, `recording could not start: ${(err as Error).message}`)
            if (dcs.origin.type === "request") this.queueAck("request", dcs.origin.requestId, "failed", "Could not start: the recorder cannot write to its disk.")
            this.hbDirty = true
            try {
                this.save()
            } catch {
                /* the outbox ack is retried from memory; the start never happened */
            }
            return
        }
        this.allSilentSince = null
        this.watchdog.reset()
        this.d.log.session(rec.tenant, `recording ${rec.localId} started (${dcs.origin.type})`)
        // Audio first: capture starts even if the app cannot be reached.
        await this.d.reaper.record().catch((err) => this.d.log.session(rec.tenant, `reaper record failed: ${(err as Error).message}`, "reaper"))
        if (dcs.origin.type === "request") this.queueAck("request", dcs.origin.requestId, "started", "Recording.")
        await this.openSession(rec)
        this.hbDirty = true
    }

    /** POST session start. Until it succeeds the heartbeat does not say "recording". */
    async openSession(rec: LocalRecording): Promise<void> {
        rec.lastSessionTry = this.now()
        const cfg = this.d.config
        const body = {
            action: "start" as const,
            tenant: rec.tenant,
            sessionKey: rec.sessionKey,
            ...(rec.setlistId ? { setlistId: rec.setlistId } : {}),
            eventDate: rec.eventDate,
            ...(rec.serviceType ? { serviceType: rec.serviceType } : {}),
            name: rec.name,
            startedAt: new Date(rec.startedAt).toISOString(),
            channels: cfg.channels.map((c) => ({ number: c.number, name: c.name, kept: c.kept })),
        }
        let res = await this.d.api.startSession(body)
        if (!res.ok && res.code === "setlist_not_found" && rec.setlistId) {
            rec.setlistId = undefined
            const { setlistId: _drop, ...rest } = body as typeof body & { setlistId?: string }
            res = await this.d.api.startSession(rest)
        }
        if (res.ok && SERVICE_RECORDING_ID_RE.test(res.data.serviceRecordingId)) {
            rec.serviceRecordingId = res.data.serviceRecordingId
            this.d.log.session(rec.tenant, `session open: ${rec.serviceRecordingId}`)
            this.updateSidecar(rec, () => undefined)
            this.hbDirty = true
        } else if (!res.ok && !res.retryable) {
            rec.sessionRefused = res.code
            this.d.log.session(rec.tenant, `the app refused the session (${res.code}); stopping. The files stay on this machine, never uploaded, until the disk needs the space (then oldest first)`)
            if (this.state.active === rec.localId) await this.endRecording("abandoned")
        } else {
            this.d.log.session(rec.tenant, `session not open yet (${res.ok ? "bad answer" : res.code}); recording locally and retrying`)
        }
        this.save()
    }

    async endRecording(reason: StopReason | "abandoned"): Promise<void> {
        const rec = this.active()
        if (!rec) return
        const now = this.now()
        await this.d.reaper.stop().catch((err) => this.d.log.session(rec.tenant, `reaper stop failed: ${(err as Error).message}`, "reaper"))
        const files = await this.d.reaper.takeFiles(rec.partStartedAt).catch(() => [] as CapturedFile[])
        const consoleOff = reason !== "abandoned" && rec.levelsKnown && !rec.signalSeen
        rec.outcome = reason === "abandoned" ? "abandoned" : consoleOff ? "console_off" : "kept"
        this.collectPart(rec, files, now)
        rec.endedAt = now
        rec.stopReason = reason
        if (rec.outcome !== "kept") this.d.uploader.discard(rec.localId)
        this.state.active = null
        this.allSilentSince = null
        this.save()
        this.updateSidecar(rec, (s) => {
            s.endedAt = new Date(now).toISOString()
            s.outcome = rec.outcome
        })
        this.d.log.session(rec.tenant, `recording ${rec.localId} stopped (${reason})${consoleOff ? ": console was off, discarded" : ""}`)
        if (rec.origin.type === "request") {
            const msg = rec.outcome === "console_off" ? "Ended: console was off; discarded." : rec.outcome === "abandoned" ? `Ended: the app refused the session (${rec.sessionRefused}).` : `Ended (${reason}).`
            this.queueAck("request", rec.origin.requestId, rec.outcome === "kept" ? "done" : "failed", msg)
        }
        this.hbDirty = true
        await this.reconcileOne(rec)
    }

    /** Moves a finished take's files into the recording's folder under our own names; queues stems. */
    private collectPart(rec: LocalRecording, files: CapturedFile[], endedAt: number): void {
        const partDir = join(this.recDir(rec), `p${String(rec.part).padStart(3, "0")}`)
        mkdirSync(partDir, { recursive: true })
        const moved: Array<{ channel: number; file: string; bytes: number }> = []
        const byNumber = new Map(this.d.config.channels.map((c) => [c.number, c]))
        const root = join(this.d.config.dataDir, "recordings")
        const capture = resolve(this.d.config.reaper.captureDir)
        // capture\ is writable by `recorder`: touch nothing in it unless it is a real folder, not a link or junction.
        const captureOk = isRealDir(capture)
        if (!captureOk && files.length) this.d.log.machine("error: the capture folder is not a plain folder (a link or junction?); not moving or deleting anything in it")
        for (const f of captureOk ? files : []) {
            if (resolve(dirname(f.path)) !== capture) continue
            // Checked again for every file, right before touching it: the folder could be swapped for a junction mid-loop.
            if (!isRealDir(capture)) {
                this.d.log.machine("error: the capture folder stopped being a plain folder while collecting; stopped")
                break
            }
            // Only plain files: never follow or move a link Reaper's folder might hold.
            if (!isPlainFile(f.path)) {
                this.d.log.session(rec.tenant, `skipped a capture file that is not a plain file (channel ${f.channel})`)
                continue
            }
            if (!byNumber.has(f.channel)) {
                // A channel this site does not record: never let it pile up in the capture folder.
                rmSync(f.path, { force: true })
                continue
            }
            const name = `ch${String(f.channel).padStart(2, "0")}.wav`
            const dest = join(partDir, name)
            const how = moveCaptured(f.path, dest, (p) => this.d.platform.secureFile(p))
            if (how !== "moved") {
                this.d.log.session(rec.tenant, `could not move ${name} of part ${rec.part} (${how === "not_plain" ? "not a plain file" : "move or checked copy failed"}); skipped`)
                continue
            }
            if (!isPlainFile(dest) || !isInside(dest, root)) {
                this.d.log.session(rec.tenant, `moved ${name} of part ${rec.part} is not a plain file under recordings; removed`)
                rmSync(dest, { force: true })
                continue
            }
            moved.push({ channel: f.channel, file: `p${String(rec.part).padStart(3, "0")}/${name}`, bytes: f.size })
            if (byNumber.get(f.channel)!.kept && rec.outcome !== "console_off" && rec.outcome !== "abandoned") {
                // With processing set up on this box, the raw parts stay here ("local", never sent): the processed FLAC stems go up instead.
                this.d.uploader.enqueue({ localId: rec.localId, tenant: rec.tenant, kind: "stem", channel: f.channel, part: rec.part, ext: "wav", path: dest }, { local: !!this.d.config.process })
            }
        }
        this.updateSidecar(rec, (s) =>
            s.splits.push({ part: rec.part, startedAt: new Date(rec.partStartedAt).toISOString(), endedAt: new Date(endedAt).toISOString(), files: moved }),
        )
    }

    async splitIfDue(): Promise<void> {
        const rec = this.active()
        if (!rec || this.now() - rec.partStartedAt < SPLIT_EVERY_MS) return
        const now = this.now()
        await this.d.reaper.stop().catch(() => undefined)
        const files = await this.d.reaper.takeFiles(rec.partStartedAt).catch(() => [] as CapturedFile[])
        await this.d.reaper.record().catch((err) => this.d.log.session(rec.tenant, `reaper record failed at split: ${(err as Error).message}`, "reaper"))
        this.collectPart(rec, files, now)
        rec.part = Math.min(rec.part + 1, MAX_PART)
        rec.partStartedAt = now
        this.watchdog.reset()
        this.save()
        this.d.log.session(rec.tenant, `new files: part ${rec.part}`)
    }

    async checkFiles(): Promise<void> {
        const rec = this.active()
        if (!rec) return
        const files = await this.d.reaper.takeFiles(rec.partStartedAt).catch(() => [] as CapturedFile[])
        const v = this.watchdog.check(files)
        if (v.result === "ok") return
        const which = v.stalled.map((n) => `ch${n}`).join(", ")
        if (v.result === "fail") {
            this.d.log.session(rec.tenant, `files not growing: ${which}`, "reaper")
            return
        }
        const gapFrom = this.now()
        this.d.log.session(rec.tenant, `files stalled twice (${which}): restarting Reaper`, "reaper")
        await this.d.reaper.restart().catch((err) => this.d.log.session(rec.tenant, `reaper restart failed: ${(err as Error).message}`, "reaper"))
        const old = await this.d.reaper.takeFiles(rec.partStartedAt).catch(() => [] as CapturedFile[])
        this.collectPart(rec, old, gapFrom)
        let up = false
        for (let i = 0; i < 15 && !up; i++) up = await this.d.reaper.ping(2000).catch(() => false)
        await this.d.reaper.record().catch(() => undefined)
        const gapTo = this.now()
        rec.part = Math.min(rec.part + 1, MAX_PART)
        rec.partStartedAt = gapTo
        this.watchdog.reset()
        this.updateSidecar(rec, (s) => s.gaps.push({ from: new Date(gapFrom).toISOString(), to: new Date(gapTo).toISOString(), reason: "watchdog restart" }))
        this.save()
        this.d.log.session(rec.tenant, `recording again after a gap of ${Math.round((gapTo - gapFrom) / 1000)} s${up ? "" : " (Reaper did not answer)"}`, "reaper")
    }

    // ── sessions with the app ────────────────────────────────────────────

    private async reconcileSessions(): Promise<void> {
        for (const rec of this.state.recordings) await this.reconcileOne(rec)
    }

    private async reconcileOne(rec: LocalRecording): Promise<void> {
        if (rec.sessionRefused) return
        if (!rec.serviceRecordingId) {
            if (rec.outcome === "abandoned") return
            if (this.now() - (rec.lastSessionTry ?? 0) < SESSION_RETRY_MS) return
            await this.openSession(rec)
            if (!rec.serviceRecordingId) return
        }
        const sid = rec.serviceRecordingId
        if (rec.endedAt !== undefined && !rec.endSent) {
            const body =
                rec.outcome === "console_off"
                    ? { action: "update" as const, tenant: rec.tenant, serviceRecordingId: sid, endedAt: new Date(rec.endedAt).toISOString(), state: "failed" as const, failReason: "console was off" }
                    : { action: "update" as const, tenant: rec.tenant, serviceRecordingId: sid, endedAt: new Date(rec.endedAt).toISOString() }
            const res = await this.d.api.updateSession(body)
            if (res.ok || !res.retryable) {
                rec.endSent = true
                if (!res.ok) this.d.log.session(rec.tenant, `session end not recorded (${res.code})`)
                this.save()
            }
        }
        // With processing on this box the raw parts are never uploaded: "uploaded" means the processed files are confirmed.
        const processedOk = !this.d.config.process || rec.processed === "posted" || rec.processed === "stems_only"
        if (rec.outcome === "kept" && rec.endSent && !rec.uploadedSent && processedOk && this.d.uploader.allConfirmed(rec.localId)) {
            const res = await this.d.api.updateSession({ action: "update", tenant: rec.tenant, serviceRecordingId: sid, state: "uploaded" })
            if (res.ok || !res.retryable) {
                rec.uploadedSent = true
                this.d.log.session(rec.tenant, res.ok ? `every file of ${rec.localId} is uploaded` : `could not mark uploaded (${res.code})`, "upload")
                this.save()
            }
        }
    }

    // ── self-check, heartbeat ────────────────────────────────────────────

    async runSelfCheck(why: string): Promise<SelfCheckResult> {
        const r = await runSelfCheck({
            config: this.d.config,
            sound: this.d.sound,
            reaper: this.d.reaper,
            platform: this.d.platform,
            clockOffsetMs: this.clockMeasuredMs,
            recording: !!this.active(),
            heldRefused: this.heldRefused().length,
        })
        this.pendingSelfCheck = r
        this.lastSelfCheck = r
        this.hbDirty = true
        const bad = r.items.filter((i) => !i.ok).map((i) => i.name)
        this.d.log.machine(`self-check (${why}): ${r.ok ? "ok" : `problems: ${bad.join(", ")}`}`)
        return r
    }

    private async scheduledSelfChecks(): Promise<void> {
        const due = selfChecksDue(
            { now: this.now(), trigger: this.d.config.trigger, tenants: this.state.tenants, schedule: this.schedule(), done: this.doneSet() },
            new Set(Object.keys(this.state.fired)),
        )
        if (!due.length) return
        for (const m of due) this.state.fired[m] = this.now()
        this.save()
        await this.runSelfCheck("before a service")
    }

    heartbeatBody(): HeartbeatBody {
        const a = this.active()
        const recording = !!(a && a.serviceRecordingId)
        const next = this.next()
        const stats = this.d.uploader.stats()
        return {
            agentVersion: this.d.version,
            state: recording ? "recording" : a ? "capturing" : this.d.uploader.busy ? "uploading" : "idle",
            recording,
            // Never "recording" without its owner: the app would forget whose recording it is.
            recordingOrgId: recording ? a!.tenant : null,
            nextRecordingAt: next ? new Date(next.at).toISOString() : null,
            nextRecordingOrgId: next ? next.tenant : null,
            uploadQueue: stats,
        }
    }

    async heartbeat(): Promise<void> {
        const body = this.heartbeatBody()
        const free = await this.d.platform.freeDiskBytes(this.d.config.dataDir)
        if (free !== null) body.freeDiskBytes = Math.max(0, Math.floor(free))
        const sc = this.pendingSelfCheck
        if (sc) body.selfCheck = sc
        const sent = this.now()
        const res = await this.d.api.heartbeat(body)
        const got = this.now()
        if (!res.ok) {
            this.d.log.machine(`heartbeat failed (${res.code})`)
            return
        }
        this.hbDirty = false
        if (sc === this.pendingSelfCheck) this.pendingSelfCheck = null
        // Untrusted: the recutter checks every id and number. Never collected while recording.
        if (!this.active()) this.d.recutter?.offer(res.data?.recuts)
        const serverAt = Date.parse(res.data?.at ?? "")
        if (Number.isFinite(serverAt)) {
            this.offsetSamples = [...this.offsetSamples, serverAt - (sent + got) / 2].slice(-3)
            const o = clockOffset(this.offsetSamples)!
            this.clockOffsetMs = o.applied
            this.clockMeasuredMs = o.measured
            if (o.beyond && !this.clockWarned) {
                this.d.log.machine(`clock warning: this machine is ${Math.round(o.measured / 1000)} s off the app's clock; correcting by at most 10 minutes. Fix the Windows clock.`)
                this.hbDirty = true
            }
            this.clockWarned = o.beyond
        }
        if (!this.healthyMarked && this.d.installDir) {
            markHealthy(this.d.installDir, this.d.version)
            this.healthyMarked = true
        }
    }

    // ── actions, uploads, disk, updates ──────────────────────────────────

    async runAction(a: RecorderAction): Promise<string> {
        return handleAction(a, {
            now: () => this.now(),
            log: this.d.log,
            version: this.d.version,
            serverNow: () => this.serverNow(),
            busy: () => this.busyReason(),
            markRebooting: () => {
                this.rebooting = true
                this.d.log.machine("Windows is restarting this machine; starting nothing new")
            },
            tenants: () => this.state.tenants,
            isHandled: (id) => id in this.state.handled,
            markHandled: (id) => this.markHandled(id),
            ack: (id, status, message) => this.ackNow("action", id, status, message),
            selfCheck: () => this.runSelfCheck("asked from the app"),
            restartAudio: async () => {
                await this.d.reaper.restart()
                for (let i = 0; i < 15; i++) if (await this.d.reaper.ping(2000).catch(() => false)) return
                throw new Error("Reaper did not answer after the restart")
            },
            retryUploads: () => this.d.uploader.retryNow(),
            reprocess: (tenant, id) => this.reprocess(tenant, id),
            prepareUpdate: async () => (this.d.updater ? this.d.updater.prepare() : { kind: "error", message: "updates are not set up on this machine" }),
            installUpdate: (p) => this.d.updater!.install(p),
            addPendingFinish: (p) => {
                this.state.pendingFinish.push(p)
                this.save()
            },
            removePendingFinish: (id) => {
                this.state.pendingFinish = this.state.pendingFinish.filter((p) => p.id !== id)
                this.save()
            },
            bootTime: () => this.d.platform.bootTime(),
            reboot: () => this.d.platform.reboot(),
            exitForRestart: () => this.d.platform.exitForRestart(),
        })
    }

    mayUpload = (kind: Parameters<typeof mayUploadNow>[0], now: number): boolean => {
        const next = this.next()
        return mayUploadNow(kind, now, {
            recording: !!this.active(),
            nextRecordingAt: next ? next.at : null,
            timeZone: this.d.config.timeZone,
            window: this.d.config.stemUploadWindow,
            stemsAnytime: this.d.config.stemsAnytime,
        })
    }

    sessionIdFor = (localId: string): string | null => this.state.recordings.find((r) => r.localId === localId)?.serviceRecordingId ?? null

    private kickUploader(): void {
        const up = this.d.uploader
        if (up.busy || this.active()) return
        void up.runOnce().catch((err) => this.d.log.machine(`uploader stopped: ${(err as Error).message}`, "upload"))
    }

    /** Processing may run: no recording, and not in the quiet half hour before the next one (the upload rule). */
    mayProcess = (): boolean => !this.active() && !this.rebooting && !this.d.recutter?.busy && this.mayUpload("mix", this.now())

    /** A re-cut may run: no recording, none due within 15 minutes, no processing running, not restarting. */
    mayRecut = (): boolean => {
        if (this.active() || this.rebooting || this.d.processor?.busy) return false
        const next = this.next()
        return !(next && next.at - this.now() < RECUT_QUIET_BEFORE_MS)
    }

    /** The local recording whose processing posted this service's manifest (its master is the re-cut source). */
    recutSourceFor = (serviceRecordingId: string): { localId: string; tenant: string } | null => {
        const r = this.state.recordings.find((x) => x.serviceRecordingId === serviceRecordingId && x.processed === "posted" && !x.pruned && LOCAL_ID_RE.test(x.localId))
        return r ? { localId: r.localId, tenant: r.tenant } : null
    }

    private kickRecutter(): void {
        const r = this.d.recutter
        if (!r) return
        if (!this.mayRecut()) {
            r.yield()
            return
        }
        if (r.busy) return
        void r.tick().catch((err) => this.d.log.machine(`re-cut stopped: ${(err as Error).message.slice(0, 160)}`))
    }

    private kickProcessor(): void {
        const p = this.d.processor
        if (!p) return
        // Not now (recording, the quiet half hour before one, a reboot): stop a running child at once, every tick.
        if (!this.mayProcess()) {
            p.yield()
            return
        }
        if (p.busy) return
        // The first recording that is not backing off: one that waits (manifest retry, stems in the night window) must not hold up the others.
        const rec = this.state.recordings.find((r) => r.outcome === "kept" && r.endSent && r.serviceRecordingId && r.endedAt !== undefined && !r.processed && !r.pruned && !p.isWaiting(r.localId))
        if (!rec) return
        const job: ProcessJob = {
            localId: rec.localId,
            tenant: rec.tenant,
            serviceRecordingId: rec.serviceRecordingId!,
            eventDate: rec.eventDate,
            ...(rec.serviceType ? { serviceType: rec.serviceType } : {}),
            startedAt: rec.startedAt,
            endedAt: rec.endedAt!,
        }
        void p
            .run(job)
            .then((outcome) => {
                if (!outcome) return
                rec.processed = outcome
                this.save()
            })
            .catch((err) => this.d.log.machine(`processing stopped: ${(err as Error).message.slice(0, 160)}`))
    }

    /**
     * The `reprocess` action: a kept recording this box made for `tenant`, finished and
     * closed out, whose raw parts are all still on disk, goes back to the processing
     * queue (`kickProcessor` runs the usual pipeline and posts the manifest through the
     * usual route). Refused with a fixed code otherwise.
     */
    reprocess(tenant: string, serviceRecordingId: unknown): "queued" | ReprocessRefusal {
        const p = this.d.processor
        if (!p || !this.d.config.process) return "processing_off"
        if (typeof serviceRecordingId !== "string" || !SERVICE_RECORDING_ID_RE.test(serviceRecordingId)) return "not_this_recorder"
        const rec = this.state.recordings.find((r) => r.serviceRecordingId === serviceRecordingId && r.tenant === tenant)
        if (!rec) return "not_this_recorder"
        if (this.active()) return "recording_in_progress"
        if (rec.outcome !== "kept" || !rec.endSent || rec.endedAt === undefined) return "not_processable"
        if (rec.pruned || !LOCAL_ID_RE.test(rec.localId) || !this.rawPartsOnDisk(rec)) return "local_files_gone"
        if (p.busy && p.runningLocalId === rec.localId) return "processing_busy"
        p.resetForReprocess(rec.localId)
        delete rec.processed
        this.save()
        this.d.log.session(rec.tenant, `recording ${rec.localId} queued to be processed again`)
        return "queued"
    }

    /** Every raw part the recording's sidecar lists is still a plain file in its folder (and there is at least one). */
    private rawPartsOnDisk(rec: LocalRecording): boolean {
        const dir = this.recDir(rec)
        if (!isRealDir(dir)) return false
        const side = readJson<{ splits?: Array<{ files?: Array<{ file?: unknown }> }> } | null>(join(dir, "recording.json"), null)
        const files = (side?.splits ?? []).flatMap((s) => s.files ?? []).map((f) => f.file)
        if (!files.length) return false
        return files.every((f) => typeof f === "string" && /^p\d{3}\/ch\d{2}\.wav$/.test(f) && isInside(join(dir, f), dir) && isPlainFile(join(dir, f)))
    }

    /** Recordings the app refused (never uploaded): held until the disk needs the space. */
    heldRefused(): LocalRecording[] {
        return this.state.recordings.filter((r) => r.outcome === "abandoned" && !r.pruned)
    }

    private async diskGuard(): Promise<void> {
        const discardedAt = (localId: string) => {
            const r = this.state.recordings.find((x) => x.localId === localId)
            return r && r.outcome === "console_off" && r.endedAt !== undefined ? r.endedAt : null
        }
        // Raw parts kept on this box are still read by processing: they go four weeks after the end, but never before processing has finished.
        const endedAtOf = (localId: string) => {
            const r = this.state.recordings.find((x) => x.localId === localId)
            return r && r.processed ? (r.endedAt ?? null) : null
        }
        const res = pruneUploads(this.d.uploader.items, this.now(), discardedAt, endedAtOf)
        if (res.files) {
            this.d.uploader.save()
            this.d.log.machine(`disk guard removed ${res.files} uploaded file(s) older than four weeks (${Math.round(res.bytes / 1e6)} MB)`)
        }
        pruneLogs(join(this.d.config.dataDir, "logs"), this.now())
        // "Console was off" discards: the whole folder goes after four weeks.
        let removed = 0
        for (const r of this.state.recordings) {
            if (r.pruned || r.outcome !== "console_off" || r.endedAt === undefined) continue
            if (this.now() - r.endedAt < KEEP_UNKEPT_RECORDINGS_MS || !LOCAL_ID_RE.test(r.localId)) continue
            rmSync(this.recDir(r), { recursive: true, force: true })
            r.pruned = true
            removed++
        }
        if (removed) {
            this.save()
            this.d.log.machine(`disk guard removed ${removed} "console was off" recording(s) older than four weeks`)
        }
        // Refused recordings are not removed by age: only when the disk needs the space, oldest first.
        const need = diskNeeded(this.d.config)
        const held = this.heldRefused().sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt))
        for (const r of held) {
            const free = await this.d.platform.freeDiskBytes(this.d.config.dataDir)
            if (free === null || free >= need) break
            if (!LOCAL_ID_RE.test(r.localId)) continue
            rmSync(this.recDir(r), { recursive: true, force: true })
            r.pruned = true
            this.save()
            this.d.log.session(r.tenant, `disk guard removed refused recording ${r.sessionKey} (never uploaded) to free disk space, oldest first`)
        }
    }

    private async autoUpdate(): Promise<void> {
        const next = this.next()
        if (this.active() || (next && next.at - this.now() < UPDATE_QUIET_BEFORE_MS)) return
        const p = await this.d.updater!.prepare()
        if (p.kind === "error") this.d.log.machine(`update check: ${p.message}`)
        if (p.kind !== "ready") return
        this.d.updater!.install(p)
        this.d.log.machine(`installed ${p.version}; restarting`)
        await this.d.log.flush(this.d.api)
        this.d.platform.exitForRestart()
    }
}
