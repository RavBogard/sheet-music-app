import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join } from "node:path"

import type { LocalConfig, ProcessConfig } from "../config"
import type { Logger } from "../logger"
import type { Platform } from "../platform"
import type { ServerApi } from "../server-api"
import { itemId, type Uploader, type UploadItem } from "../uploader"
import { isInside, isPlainFile, readJson, writeJsonAtomic } from "../util/files"
import { HOUR, MINUTE, type Clock } from "../util/time"
import { MANIFEST_VERSION, type BriefCue, type ManifestChannel, type ManifestObject, type ServiceBrief, type ServiceManifest, type ServiceUploadKind } from "../wire"
import type { AnalysisResult, TranscriptSegment } from "./analysis"
import { analyseInProcess, type AnalysisRunner } from "./analysis-worker"
import { parseBrief, parseCues } from "./brief"
import { chapterMetadata, clipArgs, loudnessArgs, masterArgs, mixArgs, mixGainFor, parseLoudness, stemArgs, transcriptInputArgs, type FilterSink, type Segment } from "./ffmpeg"
import type { ProcessRunner } from "./runner"
import { safeErrorMessage } from "./safe-error"
import type { Transcriber } from "./transcript"
import { Aborted, readLevels, readWavInfo } from "./wav"

/**
 * What happens after a recording ends (DESIGN section 7): levels, stems, master, brief,
 * transcript, analysis, encodes, manifest. Resumable: each step writes its result
 * file last (`step-<name>.json`) and is skipped when that file exists; outputs are
 * written under a temporary name and renamed, so a crash mid-step redoes only that
 * step. Never runs while a recording is active, and `yield()` stops the running child
 * at once when one starts. Every external program is spawned with an argument array.
 */

export const FFMPEG_TIMEOUT_MS = 2 * HOUR
export const LOUDNESS_TIMEOUT_MS = 30 * MINUTE
export const RETRY_BASE_MS = 5 * MINUTE
/** A gap between two parts longer than this is a clock jump, not a pause. */
export const MAX_PART_GAP_SEC = 6 * 3600
/** No service is longer than a day; a longer timeline is refused before anything is sized from it. */
export const MAX_SERVICE_SEC = 24 * 3600
export const RETRY_MAX_MS = 6 * HOUR
/** The brief is waited for this long when the app cannot be reached; then processing goes on without a setlist. */
export const BRIEF_WAIT_MS = 6 * HOUR
const STEM_COMPRESSION_RATIO = 0.65
const MAX_CLIPS = 500

export interface ProcessJob {
    localId: string
    tenant: string
    serviceRecordingId: string
    eventDate: string
    serviceType?: string
    startedAt: number
    endedAt: number
}

export type ProcessOutcome = "posted" | "stems_only" | "failed" | null

export interface ProcessorDeps {
    config: LocalConfig
    clock: Clock
    api: ServerApi
    runner: ProcessRunner
    platform: Platform
    log: Logger
    uploader: Uploader
    transcriber: Transcriber
    /** False while a recording is active or about to start. */
    mayRun(): boolean
    /** Where `analyse` runs: a worker thread in the agent, in-process in unit tests. */
    analysisRunner?: AnalysisRunner
}

class Deferred extends Error {
    constructor(
        readonly why: string,
        readonly waitMs: number,
        readonly countsAsAttempt = false,
    ) {
        super(why)
    }
}

interface StepStatus {
    attempts: number
    nextAttemptAt: number
    lastError?: string
}

interface Status {
    steps: Record<string, StepStatus>
    briefFirstTriedAt?: number
    manifestTries?: number
    failed?: { step: string; at: number }
    posted?: boolean
    note?: string
}

interface PartPlan {
    part: number
    offsetSec: number
    durSec: number
    /** Channel number -> path of that channel's WAV for this part. */
    files: Record<number, string>
}

interface LevelsFile {
    v: 1
    durationSec: number
    startedAtMs: number
    parts: PartPlan[]
    /** Per configured channel; rmsDb per second of the service timeline (-120 where there is no audio). */
    channels: Array<{ number: number; peakDb: number | null; rmsDb: number[] }>
    /** Board mix peaks, 0..1000 per quarter second (max of left and right); null without a board mix. */
    peaks4: number[] | null
}

interface StemsFile {
    v: 1
    channels: Array<{ number: number; name: string; kept: boolean; droppedReason?: "silent" | "config"; peakDb: number | null; file?: string }>
}

interface MasterFile {
    v: 1
    lufs: number | null
    truePeakDb: number | null
}

interface BriefFile {
    v: 1
    source: "server" | "none"
    brief: ServiceBrief | null
    cues: BriefCue[]
}

interface TranscriptFile {
    v: 1
    engine: string
    /** Stays in this folder: never uploaded, logged or put in the manifest. */
    segments: TranscriptSegment[] | null
}

interface AnalysisFile extends AnalysisResult {
    v: 1
    durationSec: number
}

interface EncodeFile {
    v: 1
    gainDb: number
    clips: Array<{ index: number; itemIndex: number }>
}

interface Ctx {
    job: ProcessJob
    dir: string
    status: Status
    signal: AbortSignal
    saveStatus: () => void
}

const RE_PART_FILE = /^p\d{3}\/ch\d{2}\.wav$/
const pad2 = (n: number) => String(n).padStart(2, "0")

export class Processor {
    busy = false
    /** The recording being worked on while `busy`. */
    runningLocalId: string | null = null
    private abort: AbortController | null = null
    /** Per recording: do not look at it again before this time (nothing can have changed). */
    private readonly sleepUntil = new Map<string, number>()

    constructor(private readonly d: ProcessorDeps) {}

    /** A recording started (or processing may not run now): stop the child that is running; the step is redone later. */
    yield(): void {
        this.abort?.abort()
    }

    /** True while this recording is backing off (a retry time that has not come): the next recording may go first. */
    isWaiting(localId: string): boolean {
        return (this.sleepUntil.get(localId) ?? 0) > this.d.clock.now()
    }

    get cfg(): ProcessConfig {
        return this.d.config.process!
    }

    workDir(job: ProcessJob): string {
        return join(this.recDir(job), "process")
    }

    private recDir(job: ProcessJob): string {
        return join(this.d.config.dataDir, "recordings", job.localId)
    }

    /** Works through the job as far as it can now. Resolves with the final outcome, or null when it is not finished. */
    async run(job: ProcessJob): Promise<ProcessOutcome> {
        if (this.busy || !this.d.config.process) return null
        if ((this.sleepUntil.get(job.localId) ?? 0) > this.d.clock.now()) return null
        this.busy = true
        this.runningLocalId = job.localId
        const ac = new AbortController()
        this.abort = ac
        try {
            return await this.runSteps(job, ac.signal)
        } catch (err) {
            if (err instanceof Aborted) return null
            this.d.log.session(job.tenant, `processing ${job.localId} stopped: ${safeErrorMessage(err)}`)
            // Back off, so one broken recording neither fills the log nor holds up the ones behind it.
            this.sleepUntil.set(job.localId, this.d.clock.now() + RETRY_BASE_MS)
            return null
        } finally {
            this.busy = false
            this.runningLocalId = null
            this.abort = null
        }
    }

    /**
     * The `reprocess` action: clears what ended the last run (gave up, posted, back-off,
     * the manifest step's result) so the same pipeline runs again from its first
     * unfinished step and posts the manifest again. Finished steps keep their outputs:
     * the app's objects are write-once, so a remade clip or mix could not be uploaded
     * over the one the manifest already names. The caller makes sure this recording is
     * not being processed now.
     */
    resetForReprocess(localId: string): void {
        const dir = join(this.d.config.dataDir, "recordings", localId, "process")
        this.sleepUntil.delete(localId)
        if (!existsSync(dir)) return
        const statusPath = join(dir, "status.json")
        const status = readJson<Status>(statusPath, { steps: {} })
        delete status.failed
        delete status.posted
        delete status.manifestTries
        status.steps = {}
        writeJsonAtomic(statusPath, status)
        rmSync(join(dir, "step-manifest.json"), { force: true })
    }

    // ── the sequence ─────────────────────────────────────────────────────

    private async runSteps(job: ProcessJob, signal: AbortSignal): Promise<ProcessOutcome> {
        const dir = this.workDir(job)
        mkdirSync(dir, { recursive: true })
        const statusPath = join(dir, "status.json")
        const status = readJson<Status>(statusPath, { steps: {} })
        if (status.failed) return "failed"
        if (status.posted) return "posted"
        const ctx: Ctx = { job, dir, status, signal, saveStatus: () => writeJsonAtomic(statusPath, status) }
        const cfg = this.cfg
        const stop = (): ProcessOutcome => (status.failed ? "failed" : null)

        const levels = await this.step(ctx, "levels", false, () => this.levelsStep(job, signal))
        if (!levels) return stop()
        const stems = await this.step(ctx, "stems", false, () => this.stemsStep(job, dir, levels, signal))
        if (!stems) return stop()
        if (!cfg.boardMix) {
            status.note = "no_board_mix"
            ctx.saveStatus()
            this.d.log.session(job.tenant, `processing ${job.localId}: no board mix is set; stems only (no master, mix, clips or manifest)`)
            return "stems_only"
        }
        const master = await this.step(ctx, "master", false, () => this.masterStep(job, dir, levels, signal))
        if (!master) return stop()
        const brief = await this.step(ctx, "brief", true, () => this.briefStep(job, dir, status))
        if (!brief) return stop()
        const transcript = await this.step(ctx, "transcript", true, () => this.transcriptStep(dir, levels, signal))
        if (!transcript) return stop()
        const analysis = await this.step(ctx, "analysis", false, () => this.analysisStep(job, levels, brief, transcript, signal))
        if (!analysis) return stop()
        const encode = await this.step(ctx, "encode", false, () => this.encodeStep(job, dir, levels, master, analysis, signal))
        if (!encode) return stop()
        const sent = await this.step(ctx, "manifest", false, () => this.manifestStep(job, dir, stems, master, analysis, encode, status))
        if (!sent) return stop()
        status.posted = true
        ctx.saveStatus()
        this.d.log.session(job.tenant, `processing ${job.localId}: manifest sent`)
        return "posted"
    }

    /**
     * Runs one step unless its result file exists. Returns the result, or null to stop here
     * (waiting, deferred, aborted or failed). `optional` steps give up after `maxAttempts`
     * and the sequence goes on without them.
     */
    private async step<T>(ctx: Ctx, name: string, optional: boolean, fn: () => Promise<T>): Promise<T | null> {
        const resultPath = join(ctx.dir, `step-${name}.json`)
        const done = readJson<T | null>(resultPath, null)
        if (done) return done
        if (ctx.signal.aborted || !this.d.mayRun()) return null
        const st = (ctx.status.steps[name] ??= { attempts: 0, nextAttemptAt: 0 })
        if (st.nextAttemptAt > this.d.clock.now()) {
            this.sleepUntil.set(ctx.job.localId, st.nextAttemptAt)
            return null
        }
        try {
            const result = await fn()
            writeJsonAtomic(resultPath, result)
            delete ctx.status.steps[name]
            ctx.saveStatus()
            return result
        } catch (err) {
            if (err instanceof Aborted || ctx.signal.aborted) return null
            if (err instanceof Deferred) {
                st.nextAttemptAt = this.d.clock.now() + err.waitMs
                this.sleepUntil.set(ctx.job.localId, st.nextAttemptAt)
                if (err.countsAsAttempt) {
                    st.attempts++
                    if (st.attempts >= this.cfg.maxAttempts) {
                        ctx.status.failed = { step: name, at: this.d.clock.now() }
                        this.d.log.session(ctx.job.tenant, `processing ${ctx.job.localId}: step ${name} gave up after ${st.attempts} tries (${err.why})`)
                    }
                }
                ctx.saveStatus()
                return null
            }
            st.attempts++
            st.lastError = safeErrorMessage(err)
            st.nextAttemptAt = this.d.clock.now() + Math.min(RETRY_BASE_MS * 2 ** (st.attempts - 1), RETRY_MAX_MS)
            this.sleepUntil.set(ctx.job.localId, st.nextAttemptAt)
            this.d.log.session(ctx.job.tenant, `processing ${ctx.job.localId}: step ${name} failed (${st.lastError}); try ${st.attempts} of ${this.cfg.maxAttempts}`)
            if (st.attempts >= this.cfg.maxAttempts) {
                if (optional) {
                    // Go on without it.
                    const fallback = (name === "brief" ? { v: 1, source: "none", brief: null, cues: [] } : { v: 1, engine: "none", segments: null }) as unknown as T
                    writeJsonAtomic(resultPath, fallback)
                    delete ctx.status.steps[name]
                    ctx.saveStatus()
                    return fallback
                }
                ctx.status.failed = { step: name, at: this.d.clock.now() }
                this.d.log.session(ctx.job.tenant, `processing ${ctx.job.localId}: step ${name} gave up; nothing more will run for it`)
            }
            ctx.saveStatus()
            return null
        }
    }

    // ── helpers ──────────────────────────────────────────────────────────

    private async ffmpeg(args: string[], signal: AbortSignal, timeoutMs = FFMPEG_TIMEOUT_MS): Promise<string> {
        const res = await this.d.runner.run(this.cfg.ffmpegPath, args, { timeoutMs, signal })
        if (res.aborted) throw new Aborted("aborted")
        // Only the exit status is reported: ffmpeg's text could carry a path or a name.
        if (res.code !== 0) throw new Error(res.timedOut ? "ffmpeg timed out" : `ffmpeg exited with ${res.code}`)
        return res.stderr
    }

    /** Writes through a temporary name in the same folder, then renames: only whole files ever have the final name. */
    private async produce(final: string, signal: AbortSignal, make: (tmp: string) => Promise<void>): Promise<void> {
        const tmp = join(dirname(final), `.tmp-${basename(final)}`)
        rmSync(tmp, { force: true })
        await make(tmp)
        if (signal.aborted) throw new Aborted("aborted")
        renameSync(tmp, final)
    }

    private async needSpace(bytes: number): Promise<void> {
        const free = await this.d.platform.freeDiskBytes(this.d.config.dataDir)
        if (free !== null && free < bytes + this.cfg.minFreeBytes) throw new Deferred(`not enough free disk (${Math.round(free / 1e9)} GB)`, 30 * MINUTE)
    }

    private enqueue(job: ProcessJob, kind: ServiceUploadKind, ext: string, path: string, channel?: number, part?: number): void {
        this.d.uploader.enqueue({ localId: job.localId, tenant: job.tenant, kind, ...(channel !== undefined ? { channel } : {}), ...(part !== undefined ? { part } : {}), ext, path })
    }

    private segments(levels: LevelsFile, channel: number): Segment[] {
        const segs: Segment[] = []
        let at = 0
        for (const p of levels.parts) {
            const gap = p.offsetSec - at
            if (gap > 0.05) segs.push({ silenceSec: gap })
            const f = p.files[channel]
            segs.push(f ? { file: f } : { silenceSec: p.durSec })
            at = p.offsetSec + p.durSec
        }
        return segs
    }

    /** Filter graphs go to a file in the work folder (`-filter_complex_script`): a long service has a graph too long for a Windows command line. */
    private sink(dir: string): FilterSink {
        return (filter) => {
            const path = join(dir, "filter-graph.txt")
            writeFileSync(path, filter)
            return ["-filter_complex_script", path]
        }
    }

    private channelName(n: number): string {
        return this.d.config.channels.find((c) => c.number === n)?.name ?? `Ch ${n}`
    }

    private rawBytes(levels: LevelsFile, channels: number[]): number {
        return channels.reduce((n, ch) => n + levels.parts.reduce((m, p) => m + (p.files[ch] ? dataBytes(p.files[ch]) : 0), 0), 0)
    }

    // ── 1. levels ────────────────────────────────────────────────────────

    private async levelsStep(job: ProcessJob, signal: AbortSignal): Promise<LevelsFile> {
        const rec = this.recDir(job)
        const side = readJson<{ splits?: Array<{ part: number; startedAt: string; endedAt: string; files: Array<{ channel: number; file: string }> }> }>(join(rec, "recording.json"), {})
        const splits = (side.splits ?? []).slice().sort((a, b) => a.part - b.part)
        const parts: PartPlan[] = []
        let at = 0
        let firstWall: number | null = null
        for (const s of splits) {
            const files: Record<number, string> = {}
            for (const f of s.files ?? []) {
                const p = join(rec, f.file)
                if (!RE_PART_FILE.test(f.file) || !isInside(p, rec) || !isPlainFile(p)) continue
                files[f.channel] = p
            }
            let dur = 0
            for (const p of Object.values(files)) {
                try {
                    dur = readWavInfo(p).seconds
                    break
                } catch {
                    /* try the next channel's file */
                }
            }
            if (dur <= 0) continue
            // Each part sits where its own wall-clock start puts it, relative to the first part's start; the gaps
            // (a watchdog restart) stay as silence. Never earlier than the end of the part before it.
            const wallStart = Date.parse(s.startedAt)
            if (Number.isFinite(wallStart)) {
                if (firstWall === null) firstWall = wallStart
                // A clock jump (time sync, a dead clock battery) must not stretch the timeline: a gap over six hours is ignored.
                const want = (wallStart - firstWall) / 1000
                if (want - at <= MAX_PART_GAP_SEC) at = Math.max(at, want)
            }
            parts.push({ part: s.part, offsetSec: at, durSec: dur, files })
            at += dur
        }
        if (!parts.length) throw new Error("no readable audio parts")
        const durationSec = Math.ceil(at)
        if (durationSec > MAX_SERVICE_SEC) throw new Error("no readable audio parts")
        const mix = this.cfg.boardMix
        const out: LevelsFile = { v: 1, durationSec, startedAtMs: firstWall ?? job.startedAt, parts, channels: [], peaks4: mix ? new Array<number>(durationSec * 4).fill(0) : null }
        for (const c of this.d.config.channels) {
            const rms = new Array<number>(durationSec).fill(-120)
            let peak: number | null = null
            for (const p of parts) {
                const f = p.files[c.number]
                if (!f) continue
                if (signal.aborted) throw new Aborted("aborted")
                const lv = readLevels(f, { wantPeaks4: !!mix && mix.includes(c.number), signal })
                const o0 = Math.round(p.offsetSec)
                lv.rmsDb.forEach((v, i) => {
                    if (o0 + i < durationSec) rms[o0 + i] = v
                })
                for (const v of lv.peakDb) if (peak === null || v > peak) peak = v
                if (lv.peaks4 && out.peaks4) {
                    const q0 = Math.round(p.offsetSec * 4)
                    lv.peaks4.forEach((v, i) => {
                        if (q0 + i < out.peaks4!.length && v > out.peaks4![q0 + i]) out.peaks4![q0 + i] = v
                    })
                }
                await new Promise((r) => setImmediate(r))
            }
            out.channels.push({ number: c.number, peakDb: peak, rmsDb: rms })
        }
        return out
    }

    // ── 2. stems ─────────────────────────────────────────────────────────

    private async stemsStep(job: ProcessJob, dir: string, levels: LevelsFile, signal: AbortSignal): Promise<StemsFile> {
        const stemDir = join(dir, "stems")
        mkdirSync(stemDir, { recursive: true })
        const out: StemsFile = { v: 1, channels: [] }
        for (const c of this.d.config.channels) {
            const peakDb = levels.channels.find((x) => x.number === c.number)?.peakDb ?? null
            const silent = peakDb === null || peakDb < this.cfg.silenceDb
            const row: StemsFile["channels"][number] = { number: c.number, name: c.name, kept: false, peakDb }
            if (!c.kept) row.droppedReason = "config"
            else if (silent) row.droppedReason = "silent"
            else {
                row.kept = true
                row.file = join(stemDir, `ch${pad2(c.number)}.flac`)
            }
            out.channels.push(row)
        }
        const missing = out.channels.filter((r) => r.kept && !existsSync(r.file!))
        if (missing.length) await this.needSpace(this.rawBytes(levels, missing.map((r) => r.number)) * STEM_COMPRESSION_RATIO)
        for (const r of missing) {
            if (signal.aborted) throw new Aborted("aborted")
            await this.produce(r.file!, signal, async (tmp) => {
                await this.ffmpeg(stemArgs(this.segments(levels, r.number), this.d.config.sound.sampleRate, tmp, this.sink(dir)), signal)
            })
        }
        for (const r of out.channels) if (r.kept) this.enqueue(job, "stem", "flac", r.file!, r.number)
        return out
    }

    // ── 3. master ────────────────────────────────────────────────────────

    private async masterStep(job: ProcessJob, dir: string, levels: LevelsFile, signal: AbortSignal): Promise<MasterFile> {
        const [l, r] = this.cfg.boardMix!
        const file = join(dir, "master.flac")
        if (!existsSync(file)) {
            await this.needSpace(this.rawBytes(levels, [l, r]) * STEM_COMPRESSION_RATIO)
            await this.produce(file, signal, async (tmp) => {
                await this.ffmpeg(masterArgs(this.segments(levels, l), this.segments(levels, r), this.d.config.sound.sampleRate, tmp, this.sink(dir)), signal)
            })
        }
        // Measured, not normalised: the master keeps the board's own level.
        const m = parseLoudness(await this.ffmpeg(loudnessArgs(file), signal, LOUDNESS_TIMEOUT_MS))
        this.enqueue(job, "master", "flac", file)
        return { v: 1, lufs: m.lufs, truePeakDb: m.truePeakDb }
    }

    // ── 4. brief ─────────────────────────────────────────────────────────

    private async briefStep(job: ProcessJob, dir: string, status: Status): Promise<BriefFile> {
        const local = parseCues(readJson<unknown>(join(dir, "cues.json"), []))
        const first = (status.briefFirstTriedAt ??= this.d.clock.now())
        const res = await this.d.api.brief(job.serviceRecordingId)
        let brief: ServiceBrief | null = null
        let source: BriefFile["source"] = "none"
        if (res.ok) {
            brief = parseBrief(res.data)
            if (brief) source = "server"
            else this.d.log.session(job.tenant, `processing ${job.localId}: the brief was not usable; going on without a setlist`)
        } else if (res.retryable) {
            if (this.d.clock.now() - first < BRIEF_WAIT_MS) throw new Deferred(`brief not reachable (${res.code})`, 10 * MINUTE)
            this.d.log.session(job.tenant, `processing ${job.localId}: no brief after waiting; going on without a setlist`)
        } else if (res.status !== 404) {
            this.d.log.session(job.tenant, `processing ${job.localId}: the app refused the brief (${res.code}); going on without a setlist`)
        }
        const cues = [...(brief?.cues ?? []), ...local].sort((a, b) => a.atMs - b.atMs)
        return { v: 1, source, brief, cues }
    }

    // ── 5. transcript ────────────────────────────────────────────────────

    private async transcriptStep(dir: string, levels: LevelsFile, signal: AbortSignal): Promise<TranscriptFile> {
        const t = this.d.transcriber
        const chans = [...new Set([...this.cfg.vocalChannels, ...this.cfg.lecternChannels])]
        if (t.name === "none" || !chans.length) return { v: 1, engine: "none", segments: null }
        const wav = join(dir, "transcript-input.wav")
        const outBase = join(dir, "whisper-out")
        await this.needSpace(levels.durationSec * 32_000)
        try {
            await this.produce(wav, signal, async (tmp) => {
                await this.ffmpeg(transcriptInputArgs(chans.map((c) => this.segments(levels, c)), this.d.config.sound.sampleRate, tmp, this.sink(dir)), signal)
            })
            const segments = await t.transcribe(wav, outBase, signal)
            return { v: 1, engine: t.name, segments }
        } finally {
            // The 16 kHz input is only an intermediate; the transcript lives in the step result: neither of these stays.
            rmSync(wav, { force: true })
            rmSync(`${outBase}.json`, { force: true })
        }
    }

    // ── 6. analysis ──────────────────────────────────────────────────────

    private async analysisStep(job: ProcessJob, levels: LevelsFile, brief: BriefFile, transcript: TranscriptFile, signal: AbortSignal): Promise<AnalysisFile> {
        const cfg = this.cfg
        const all = this.d.config.channels.map((c) => c.number)
        const listed = new Set([...cfg.vocalChannels, ...cfg.lecternChannels, ...(cfg.boardMix ?? [])])
        const band = cfg.bandChannels.length ? cfg.bandChannels : all.filter((n) => !listed.has(n))
        const serviceType = brief.brief?.serviceType ?? job.serviceType
        const b: ServiceBrief | null = brief.brief ? { ...brief.brief, ...(serviceType ? { serviceType } : {}) } : serviceType ? { v: 1, serviceType, rows: [] } : null
        const run = this.d.analysisRunner ?? analyseInProcess
        const result = await run(
            {
            durationSec: levels.durationSec,
            // Cue times are wall clock; the timeline starts at the first part's start.
            startedAtMs: levels.startedAtMs,
            eventDate: job.eventDate,
            levels: new Map(levels.channels.map((c) => [c.number, c.rmsDb])),
            cfg: { activeDb: cfg.activeDb, bandChannels: band, vocalChannels: cfg.vocalChannels, lecternChannels: cfg.lecternChannels, liveMin: cfg.liveMin, teachingMinSec: cfg.teachingMinSec, shortTeachingMinSec: cfg.shortTeachingMinSec },
            brief: b,
            cues: brief.cues,
            transcript: transcript.segments,
            briefPresent: brief.brief !== null,
            },
            { timeoutMs: cfg.analysisTimeoutMs, signal },
        )
        return { v: 1, durationSec: levels.durationSec, ...result }
    }

    // ── 7. encode ────────────────────────────────────────────────────────

    private async encodeStep(job: ProcessJob, dir: string, levels: LevelsFile, master: MasterFile, analysis: AnalysisFile, signal: AbortSignal): Promise<EncodeFile> {
        const masterFile = join(dir, "master.flac")
        const mg = mixGainFor(master.lufs, master.truePeakDb, this.cfg.targetLufs, this.cfg.maxMixGainDb)
        const gainDb = mg.gainDb
        if (mg.limitedBy) this.d.log.session(job.tenant, `processing ${job.localId}: mix gain limited to ${gainDb} dB by the ${mg.limitedBy === "peak" ? "true peak (kept under -1 dBTP)" : "gain range"}`)
        if (analysis.items.length > MAX_CLIPS) this.d.log.session(job.tenant, `processing ${job.localId}: ${analysis.items.length - MAX_CLIPS} item(s) beyond the first ${MAX_CLIPS} get no clip and are left out of the manifest`)
        const items = analysis.items.slice(0, MAX_CLIPS)
        await this.needSpace(((levels.durationSec + items.reduce((n, i) => n + (i.endSec - i.startSec), 0)) * 128_000) / 8 + 50e6)

        const chaptersPath = join(dir, "chapters.json")
        writeJsonAtomic(chaptersPath, { v: 1, serviceRecordingId: job.serviceRecordingId, durationSec: levels.durationSec, chapters: analysis.chapters })
        const peaksPath = join(dir, "peaks.json")
        writeJsonAtomic(peaksPath, { v: 1, durationSec: levels.durationSec, binSec: levels.peaks4 ? 0.25 : 1, peaks: levels.peaks4 ?? perSecondPeaks(levels) })

        // The one mix: ONE linear gain to the target, chapters inside.
        const mixPath = join(dir, "mix.mp3")
        if (!existsSync(mixPath)) {
            const meta = join(dir, "chapters.ffmetadata")
            writeFileSync(meta, chapterMetadata(analysis.chapters, levels.durationSec))
            await this.produce(mixPath, signal, async (tmp) => {
                await this.ffmpeg(mixArgs(masterFile, meta, gainDb, tmp), signal)
            })
        }
        mkdirSync(join(dir, "clips"), { recursive: true })
        const clips: EncodeFile["clips"] = []
        for (let i = 0; i < items.length; i++) {
            if (signal.aborted) throw new Aborted("aborted")
            const index = i + 1
            const path = this.clipPath(dir, index)
            if (!existsSync(path)) {
                const it = items[i]
                await this.produce(path, signal, async (tmp) => {
                    await this.ffmpeg(clipArgs(masterFile, it.startSec, Math.max(1, it.endSec - it.startSec), gainDb, tmp), signal)
                })
            }
            clips.push({ index, itemIndex: i })
        }
        this.enqueue(job, "mix", "mp3", mixPath)
        this.enqueue(job, "peaks", "json", peaksPath)
        this.enqueue(job, "chapters", "json", chaptersPath)
        for (const c of clips) this.enqueue(job, "clip", "mp3", this.clipPath(dir, c.index), undefined, c.index)
        return { v: 1, gainDb, clips }
    }

    private clipPath(dir: string, index: number): string {
        return join(dir, "clips", `${String(index).padStart(3, "0")}.mp3`)
    }

    // ── 8. manifest ──────────────────────────────────────────────────────

    private objectOf(job: ProcessJob, kind: ServiceUploadKind, channel?: number, part?: number): { ok: ManifestObject } | { wait: true } | { rejected: true } {
        const it: UploadItem | undefined = this.d.uploader.items.find((i) => i.id === itemId(job.localId, kind, channel, part))
        if (!it) return { wait: true }
        if (it.state === "rejected" || it.state === "discarded") return { rejected: true }
        if (!(it.state === "confirmed" || it.state === "pruned") || !it.object || !it.size || !it.sha256 || !it.crc32c) return { wait: true }
        return { ok: { object: it.object, size: it.size, sha256: it.sha256, crc32c: it.crc32c } }
    }

    private async manifestStep(job: ProcessJob, dir: string, stems: StemsFile, master: MasterFile, analysis: AnalysisFile, encode: EncodeFile, status: Status): Promise<{ v: 1; sentAt: number }> {
        const names: Array<{ key: string; kind: ServiceUploadKind; channel?: number; part?: number }> = [
            { key: "mix", kind: "mix" },
            { key: "master", kind: "master" },
            { key: "peaks", kind: "peaks" },
            { key: "chapters", kind: "chapters" },
            ...stems.channels.filter((c) => c.kept).map((c) => ({ key: `stem${c.number}`, kind: "stem" as const, channel: c.number })),
            ...encode.clips.map((c) => ({ key: `clip${c.index}`, kind: "clip" as const, part: c.index })),
        ]
        // An upload queue item can be lost (queue file edited, restored from a backup): put every named file back.
        // `enqueue` ignores the ones that are there.
        const paths: Record<string, [string, string]> = {
            mix: [join(dir, "mix.mp3"), "mp3"],
            master: [join(dir, "master.flac"), "flac"],
            peaks: [join(dir, "peaks.json"), "json"],
            chapters: [join(dir, "chapters.json"), "json"],
        }
        for (const n of names) {
            const known = paths[n.key]
            const [path, ext]: [string, string] = known ?? (n.kind === "stem" ? [join(dir, "stems", `ch${pad2(n.channel!)}.flac`), "flac"] : [this.clipPath(dir, n.part!), "mp3"])
            if (isPlainFile(path)) this.enqueue(job, n.kind, ext, path, n.channel, n.part)
        }
        const got = new Map<string, ManifestObject>()
        let waiting = false
        for (const n of names) {
            const r = this.objectOf(job, n.kind, n.channel, n.part)
            if ("rejected" in r) {
                this.d.log.session(job.tenant, `processing ${job.localId}: the app refused an upload (${n.kind}); the manifest will not be sent`)
                throw new Deferred("an upload was refused", RETRY_MAX_MS, true)
            }
            if ("wait" in r) waiting = true
            else got.set(n.key, r.ok)
        }
        // The manifest goes only after every object it names is uploaded and confirmed.
        if (waiting) throw new Deferred("waiting for uploads", 2 * MINUTE)

        const channels: ManifestChannel[] = stems.channels.map((c) => ({
            number: c.number,
            name: this.channelName(c.number),
            kept: c.kept,
            ...(c.droppedReason ? { droppedReason: c.droppedReason } : {}),
            peakDb: c.peakDb,
            ...(c.kept ? { stem: got.get(`stem${c.number}`) } : {}),
        }))
        const items = analysis.items.slice(0, encode.clips.length).map((it, i) => ({
            kind: it.kind,
            title: it.title,
            ...(it.trackId ? { trackId: it.trackId } : {}),
            ...(it.songId ? { songId: it.songId } : {}),
            startSec: it.startSec,
            endSec: it.endSec,
            confidence: it.confidence,
            status: it.status,
            ...(it.teachingKind ? { teachingKind: it.teachingKind } : {}),
            ...(it.speaker ? { speaker: it.speaker } : {}),
            clip: got.get(`clip${i + 1}`)!,
        }))
        const manifest: ServiceManifest = {
            v: MANIFEST_VERSION,
            serviceRecordingId: job.serviceRecordingId,
            tenant: job.tenant,
            startedAt: new Date(job.startedAt).toISOString(),
            endedAt: new Date(job.endedAt).toISOString(),
            loudness: { masterLufs: master.lufs, targetLufs: this.cfg.targetLufs, mixGainDb: encode.gainDb, truePeakDb: master.truePeakDb },
            channels,
            chapters: analysis.chapters,
            items,
            mix: got.get("mix")!,
            master: got.get("master")!,
            peaks: got.get("peaks")!,
            chaptersFile: got.get("chapters")!,
        }
        writeJsonAtomic(join(dir, "manifest.json"), manifest)
        const res = await this.d.api.postManifest(manifest)
        if (res.ok) return { v: 1, sentAt: this.d.clock.now() }
        if (res.retryable) {
            // 404 (the route is not there yet) is "later", not a failure: back off, never give up.
            const n = (status.manifestTries = Math.min((status.manifestTries ?? 0) + 1, 20))
            throw new Deferred(`manifest not accepted yet (${res.code})`, Math.min(RETRY_BASE_MS * 2 ** (n - 1), RETRY_MAX_MS))
        }
        this.d.log.session(job.tenant, `processing ${job.localId}: the app refused the manifest (${res.code})`)
        throw new Deferred(`manifest refused (${res.code})`, RETRY_MAX_MS, true)
    }
}

function perSecondPeaks(levels: LevelsFile): number[] {
    const out: number[] = []
    for (let t = 0; t < levels.durationSec; t++) {
        let m = -120
        for (const c of levels.channels) m = Math.max(m, c.rmsDb[t] ?? -120)
        out.push(Math.max(0, Math.min(1000, Math.round(Math.pow(10, m / 20) * 1000))))
    }
    return out
}

function dataBytes(path: string): number {
    try {
        return readWavInfo(path).dataBytes
    } catch {
        return 0
    }
}
