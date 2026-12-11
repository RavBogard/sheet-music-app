import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs"
import { join } from "node:path"

import type { LocalConfig } from "../config"
import type { Logger } from "../logger"
import type { ServerApi } from "../server-api"
import { itemId, type Uploader } from "../uploader"
import { isInside, isPlainFile, readJson, writeJsonAtomic } from "../util/files"
import { LOCAL_ID_RE, SERVICE_ITEM_ID_RE, SERVICE_RECORDING_ID_RE, TENANT_RE } from "../util/safe"
import { HOUR, MINUTE, type Clock } from "../util/time"
import { MAX_PART, MAX_RECUT_REV, type RecutReportStatus } from "../wire"
import { clipArgs } from "./ffmpeg"
import type { ProcessRunner } from "./runner"

/**
 * Re-cuts. A leader moved an item's start/end on the review screen; the app
 * hands the open request out in the heartbeat answer (ids, seconds, rev). This
 * cuts the clip again from the service's own master on this box, with the same
 * ffmpeg arguments, gain and format as the first cut (`clipArgs`, the gain the
 * encode step chose), queues it with the uploader as a clip carrying the item
 * and rev (the app gives it a new object name), and reports `done` with the rev.
 *
 * Rules: never while a recording runs or one is due within 15 minutes, never
 * while processing runs, one at a time; `yield()` stops ffmpeg at once and the
 * job is redone later. Everything from the app is checked against closed
 * patterns and numbers before use; paths are built from the local recording id
 * and numbers only. Only the master, the encode step's gain and the levels
 * step's length are read; no transcript. When the master is gone (the disk
 * guard removes it four weeks after its upload) the box reports
 * `source_not_on_disk` and never makes audio up. Jobs live in `recuts.json`,
 * so a restart resumes: a cut file is reused, the uploader's queue resumes
 * the upload (same item id, never a second upload), a pending report is sent.
 */

export const RECUT_EVERY_MS = 10 * 1000
/** No re-cut starts when a recording is due within this. */
export const RECUT_QUIET_BEFORE_MS = 15 * MINUTE
/** Longest clip the box will cut. */
export const MAX_RECUT_SEC = 12 * 3600
/** The app's boundaries are whole seconds rounded inside the service: this much past the master's end is allowed (and trimmed). */
const END_SLACK_SEC = 1
const MAX_JOBS = 50
const CUT_TRIES = 3
const CUT_TIMEOUT_MS = 30 * MINUTE
const REPORT_RETRY_MS = 5 * MINUTE
const REPORT_RETRY_MAX_MS = 6 * HOUR

/** Fixed words: the only messages the box ever sends about a re-cut. */
export const RECUT_FAILURES = ["source_not_on_disk", "invalid_bounds", "cut_failed", "upload_refused", "upload_missing"] as const
export type RecutFailure = (typeof RECUT_FAILURES)[number]

export interface RecutJob {
    recordingId: string
    serviceRecordingId: string
    startSec: number
    endSec: number
    rev: number
    /** The item's number within its service (its clip's part). */
    item: number
    stage: "cut" | "upload" | "report"
    localId?: string
    tenant?: string
    result?: RecutReportStatus
    message?: RecutFailure
    cutTries?: number
    reportTries?: number
    nextAt: number
}

interface RecutFile {
    v: 1
    jobs: RecutJob[]
}

export interface RecutterDeps {
    config: LocalConfig
    clock: Clock
    api: ServerApi
    runner: ProcessRunner
    log: Logger
    uploader: Uploader
    /** The local recording whose processing posted this service's manifest, or null. */
    localFor(serviceRecordingId: string): { localId: string; tenant: string } | null
    /** False while recording, a recording is due within 15 minutes, processing runs, or the machine restarts. */
    mayRun(): boolean
}

/** One request from the heartbeat answer, checked; null when anything is off. */
export function parseRecut(raw: unknown): Omit<RecutJob, "stage" | "nextAt"> | null {
    if (!raw || typeof raw !== "object") return null
    const r = raw as Record<string, unknown>
    const { recordingId, serviceRecordingId, startSec, endSec, rev } = r
    if (typeof serviceRecordingId !== "string" || !SERVICE_RECORDING_ID_RE.test(serviceRecordingId)) return null
    if (typeof recordingId !== "string" || !SERVICE_ITEM_ID_RE.test(recordingId) || !recordingId.startsWith(`${serviceRecordingId}-i`)) return null
    const item = Number(recordingId.slice(serviceRecordingId.length + 2))
    if (!Number.isInteger(item) || item < 1 || item > MAX_PART) return null
    if (typeof rev !== "number" || !Number.isInteger(rev) || rev < 1 || rev > MAX_RECUT_REV) return null
    if (!boundsOk(startSec, endSec)) return null
    return { recordingId, serviceRecordingId, startSec: startSec as number, endSec: endSec as number, rev, item }
}

/** Finite, 0 <= start < end, at most MAX_RECUT_SEC long, and (when known) inside the source. */
export function boundsOk(startSec: unknown, endSec: unknown, sourceSec?: number): boolean {
    if (typeof startSec !== "number" || typeof endSec !== "number" || !Number.isFinite(startSec) || !Number.isFinite(endSec)) return false
    if (!(startSec >= 0 && startSec < endSec && endSec - startSec <= MAX_RECUT_SEC)) return false
    if (sourceSec !== undefined && !(Number.isFinite(sourceSec) && startSec < sourceSec && endSec <= sourceSec + END_SLACK_SEC)) return false
    return true
}

class Failed extends Error {
    constructor(readonly why: RecutFailure) {
        super(why)
    }
}

export class Recutter {
    busy = false
    private abort: AbortController | null = null
    private running: RecutJob | null = null
    private readonly path: string
    private jobs: RecutJob[]

    constructor(private readonly d: RecutterDeps) {
        this.path = join(d.config.dataDir, "recuts.json")
        const f = readJson<Partial<RecutFile>>(this.path, {})
        // Re-checked on load: the file is ours, but nothing in it is trusted further than a request from the app.
        this.jobs = (Array.isArray(f.jobs) ? f.jobs : []).filter((j) => {
            const p = parseRecut(j)
            return p !== null && p.item === j.item && ["cut", "upload", "report"].includes(j.stage)
        })
    }

    get pending(): readonly RecutJob[] {
        return this.jobs
    }

    private save(): void {
        writeJsonAtomic(this.path, { v: 1, jobs: this.jobs } satisfies RecutFile)
    }

    /** A recording is starting (or re-cuts may not run now): stop ffmpeg at once; the job is redone later. */
    yield(): void {
        this.abort?.abort()
    }

    /** Requests from a heartbeat answer. A newer rev of an item replaces the older job; the same or an older rev is ignored. */
    offer(raw: unknown): void {
        if (!Array.isArray(raw)) return
        let changed = false
        for (const r of raw.slice(0, MAX_JOBS)) {
            const p = parseRecut(r)
            if (!p) continue
            const i = this.jobs.findIndex((j) => j.recordingId === p.recordingId)
            if (i >= 0 && this.jobs[i].rev >= p.rev) continue
            const job: RecutJob = { ...p, stage: "cut", nextAt: 0 }
            if (i >= 0) {
                if (this.busy && this.jobs[i] === this.running) this.yield()
                this.removeCut(this.jobs[i])
                this.jobs[i] = job
            } else if (this.jobs.length < MAX_JOBS) this.jobs.push(job)
            else continue
            changed = true
        }
        if (changed) this.save()
    }

    /** Works on the first job that is due, if re-cuts may run now. Resolves when that step is over. */
    async tick(): Promise<void> {
        if (this.busy) {
            if (!this.d.mayRun()) this.yield()
            return
        }
        if (!this.d.mayRun()) return
        const now = this.d.clock.now()
        const job = this.jobs.find((j) => j.nextAt <= now)
        if (!job) return
        this.busy = true
        this.running = job
        const ac = new AbortController()
        this.abort = ac
        try {
            await this.step(job, ac.signal)
        } finally {
            this.busy = false
            this.running = null
            this.abort = null
        }
    }

    private finish(job: RecutJob, result: RecutReportStatus, message?: RecutFailure): void {
        job.stage = "report"
        job.result = result
        if (message) job.message = message
        else delete job.message
        job.nextAt = 0
        if (result === "failed") this.removeCut(job)
        this.save()
    }

    /** A cut file nobody will take (refused, failed or replaced by a newer edit) is removed, so re-cuts never pile up on disk. */
    private removeCut(job: RecutJob): void {
        if (!job.localId || !LOCAL_ID_RE.test(job.localId)) return
        const root = join(this.d.config.dataDir, "recordings")
        const name = `${String(job.item).padStart(3, "0")}-r${job.rev}.mp3`
        const dir = join(root, job.localId, "process", "recuts")
        if (!isInside(dir, root)) return
        try {
            rmSync(join(dir, name), { force: true })
            rmSync(join(dir, `.tmp-${name}`), { force: true })
        } catch {
            // In use (an upload still has it open): the next failure or replacement tries again.
        }
    }

    private drop(job: RecutJob): void {
        this.jobs = this.jobs.filter((j) => j !== job)
        this.save()
    }

    private async step(job: RecutJob, signal: AbortSignal): Promise<void> {
        if (job.stage === "cut") {
            try {
                await this.cut(job, signal)
            } catch (err) {
                if (signal.aborted) return
                if (err instanceof Failed) {
                    this.d.log.machine(`re-cut of item ${job.item} (rev ${job.rev}) failed: ${err.why}`)
                    return this.finish(job, "failed", err.why)
                }
                job.cutTries = (job.cutTries ?? 0) + 1
                if (job.cutTries >= CUT_TRIES) {
                    this.d.log.machine(`re-cut of item ${job.item} (rev ${job.rev}) failed: cut_failed`)
                    return this.finish(job, "failed", "cut_failed")
                }
                job.nextAt = this.d.clock.now() + REPORT_RETRY_MS
                this.save()
            }
            return
        }
        if (job.stage === "upload") {
            if (!job.localId || !LOCAL_ID_RE.test(job.localId)) {
                job.stage = "cut"
                return this.save()
            }
            const it = this.d.uploader.items.find((i) => i.id === itemId(job.localId as string, "clip", undefined, job.item, job.rev))
            if (!it) {
                // The queue lost it (restored from a backup): cut (or reuse the cut file) and queue it again.
                job.stage = "cut"
                return this.save()
            }
            if (it.state === "confirmed") return this.finish(job, "done")
            if (it.state === "rejected" || it.state === "discarded") return this.finish(job, "failed", "upload_refused")
            // Still going: the uploader resumes and retries it on its own.
            job.nextAt = this.d.clock.now() + RECUT_EVERY_MS
            return
        }
        await this.report(job)
    }

    private async cut(job: RecutJob, signal: AbortSignal): Promise<void> {
        const local = this.d.localFor(job.serviceRecordingId)
        if (!local || !LOCAL_ID_RE.test(local.localId) || !TENANT_RE.test(local.tenant)) throw new Failed("source_not_on_disk")
        const root = join(this.d.config.dataDir, "recordings")
        const dir = join(root, local.localId, "process")
        const master = join(dir, "master.flac")
        if (!isPlainFile(master) || !isInside(master, root)) throw new Failed("source_not_on_disk")
        const gainDb = readJson<{ gainDb?: unknown }>(join(dir, "step-encode.json"), {}).gainDb
        const sourceSec = readJson<{ durationSec?: unknown }>(join(dir, "step-levels.json"), {}).durationSec
        if (typeof gainDb !== "number" || !Number.isFinite(gainDb) || typeof sourceSec !== "number" || !Number.isFinite(sourceSec) || sourceSec <= 0) {
            throw new Failed("source_not_on_disk")
        }
        if (!boundsOk(job.startSec, job.endSec, sourceSec)) throw new Failed("invalid_bounds")
        const outDir = join(dir, "recuts")
        mkdirSync(outDir, { recursive: true })
        const out = join(outDir, `${String(job.item).padStart(3, "0")}-r${job.rev}.mp3`)
        if (!isInside(outDir, root)) throw new Failed("source_not_on_disk")
        if (!isPlainFile(out)) {
            rmSync(out, { force: true })
            const tmp = join(outDir, `.tmp-${String(job.item).padStart(3, "0")}-r${job.rev}.mp3`)
            rmSync(tmp, { force: true })
            const dur = Math.max(1, Math.min(job.endSec, sourceSec) - job.startSec)
            const res = await this.d.runner.run(this.d.config.process!.ffmpegPath, clipArgs(master, job.startSec, dur, gainDb, tmp), { timeoutMs: CUT_TIMEOUT_MS, signal })
            if (res.aborted || signal.aborted) {
                rmSync(tmp, { force: true })
                return
            }
            if (res.code !== 0 || !existsSync(tmp)) {
                rmSync(tmp, { force: true })
                throw new Error("ffmpeg failed")
            }
            renameSync(tmp, out)
        }
        job.localId = local.localId
        job.tenant = local.tenant
        this.d.uploader.enqueue({ localId: local.localId, tenant: local.tenant, kind: "clip", part: job.item, ext: "mp3", path: out, recordingId: job.recordingId, rev: job.rev })
        job.stage = "upload"
        job.nextAt = 0
        this.save()
        this.d.log.session(local.tenant, `re-cut of item ${job.item} (rev ${job.rev}) is cut; uploading`)
    }

    private async report(job: RecutJob): Promise<void> {
        const res = await this.d.api.recut({ recordingId: job.recordingId, rev: job.rev, status: job.result ?? "failed", ...(job.message ? { message: job.message } : {}) })
        if (res.ok) {
            const tenant = job.tenant && TENANT_RE.test(job.tenant) ? job.tenant : null
            const line = `re-cut of item ${job.item} (rev ${job.rev}) reported ${job.result}${res.data?.stale ? " (a newer edit replaced it)" : ""}`
            if (tenant) this.d.log.session(tenant, line)
            else this.d.log.machine(line)
            return this.drop(job)
        }
        if (job.result === "done" && res.code === "upload_missing") {
            // The app does not see the clip: say so, which it counts towards giving up, rather than repeat `done`.
            return this.finish(job, "failed", "upload_missing")
        }
        if (!res.retryable) {
            this.d.log.machine(`re-cut of item ${job.item} (rev ${job.rev}): the app refused the report (${res.code})`)
            return this.drop(job)
        }
        const n = (job.reportTries = (job.reportTries ?? 0) + 1)
        job.nextAt = this.d.clock.now() + Math.min(REPORT_RETRY_MS * 2 ** (n - 1), REPORT_RETRY_MAX_MS)
        this.save()
    }
}
