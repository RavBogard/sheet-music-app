// @vitest-environment node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { beforeAll, describe, expect, it, vi } from "vitest"

import type { LocalRecording } from "../agent"
import type { AnalysisItem, TranscriptSegment } from "../process/analysis"
import type { AnalysisRunner } from "../process/analysis-worker"
import type { ProcessJob } from "../process/processor"
import type { ProcessRunner, RunOptions, RunResult } from "../process/runner"
import { WhisperCppTranscriber, type Transcriber } from "../process/transcript"
import { makeWav } from "../process/wav"
import { action, makeRig, ra, tempDir, type Rig } from "../testing/fakes"
import { MINUTE } from "../util/time"

/**
 * The whole after-the-service path against fakes: real (synthetic, 8 kHz) WAV parts on disk,
 * a fake ffmpeg that writes the output file it was asked for, the fake app and a fake store.
 * Timeline (s): 5-65 song, 70-130 song, 135-255 lectern talk, 260-320 song; two parts split at 160.
 */
const SR = 8000
const START = Date.parse("2026-12-11T20:00:00Z")
const SID = "srec-0123456789abcdef0123"
const LOCAL = "r20261211-200000Z-abc123"
const PART_SPLIT = 160
const DUR = 320
const SECRET = "ZEBRAMARKER"

const SPANS: Record<number, Array<[number, number]>> = {
    1: [[135, 255]], // lectern
    2: [[5, 65], [70, 130], [260, 320]], // piano (band)
    3: [[5, 65], [70, 130], [260, 320]], // vocal
    4: [], // silent channel
    5: [[5, 65], [70, 130], [135, 255], [260, 320]], // board mix L
    6: [[5, 65], [70, 130], [135, 255], [260, 320]], // board mix R
}

const CONFIG = {
    sound: { device: "Fake 6", channelCount: 6, sampleRate: SR },
    channels: [
        { number: 1, name: "Lectern" },
        { number: 2, name: "Piano" },
        { number: 3, name: "Vocal" },
        { number: 4, name: "Unplugged" },
        { number: 5, name: "Mix L" },
        { number: 6, name: "Mix R" },
    ],
    process: { ffmpegPath: "/opt/ffmpeg/ffmpeg", bandChannels: [2], vocalChannels: [3], lecternChannels: [1], boardMix: [5, 6], teachingMinSec: 100, minFreeBytes: 0, transcript: { engine: "none" } },
}

let template: string

function partSamples(ch: number, from: number, to: number): Int16Array {
    const s = new Int16Array((to - from) * SR)
    for (const [a, z] of SPANS[ch]) for (let t = Math.max(a, from); t < Math.min(z, to); t++) for (let i = 0; i < SR; i++) s[(t - from) * SR + i] = i % 2 ? 3277 : -3277
    return s
}

beforeAll(() => {
    template = tempDir("rec-proc-tpl-")
    const rec = join(template, "recordings", LOCAL)
    const splits = []
    for (const [n, from, to] of [[1, 0, PART_SPLIT], [2, PART_SPLIT, DUR]] as const) {
        const p = `p00${n}`
        mkdirSync(join(rec, p), { recursive: true })
        const files = []
        for (let ch = 1; ch <= 6; ch++) {
            const name = `ch0${ch}.wav`
            writeFileSync(join(rec, p, name), makeWav(partSamples(ch, from, to), SR))
            files.push({ channel: ch, file: `${p}/${name}`, bytes: 1 })
        }
        splits.push({ part: n, startedAt: new Date(START + from * 1000).toISOString(), endedAt: new Date(START + to * 1000).toISOString(), files })
    }
    writeFileSync(join(rec, "recording.json"), JSON.stringify({ localId: LOCAL, splits, gaps: [] }))
})

/** A fake ffmpeg: records every call, writes the output it was asked for, answers the loudness probe. */
class FakeRunner implements ProcessRunner {
    calls: Array<{ file: string; args: string[] }> = []
    failAt: number | null = null
    hold: Promise<void> | null = null
    loudness = "[Parsed_ebur128_0 @ x] Summary:\n\n  Integrated loudness:\n    I:         -23.0 LUFS\n\n  True peak:\n    Peak:      -10.0 dBFS\n"
    async run(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
        const n = this.calls.push({ file, args: [...args] })
        if (this.hold) {
            await new Promise<void>((resolve) => {
                opts.signal?.addEventListener("abort", () => resolve(), { once: true })
                void this.hold!.then(resolve)
            })
            if (opts.signal?.aborted) return { code: null, stdout: "", stderr: "", timedOut: false, aborted: true }
        }
        if (this.failAt === n) return { code: 1, stdout: "", stderr: "boom", timedOut: false, aborted: false }
        if (args.includes("null")) return { code: 0, stdout: "", stderr: this.loudness, timedOut: false, aborted: false }
        writeFileSync(args[args.length - 1], Buffer.alloc(2000 + n))
        return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false }
    }
    outputs(): string[] {
        return this.calls.map((c) => c.args[c.args.length - 1])
    }
}

class FakeTranscriber implements Transcriber {
    name = "whisper"
    constructor(private readonly segs: TranscriptSegment[]) {}
    async transcribe(): Promise<TranscriptSegment[]> {
        return this.segs
    }
}

interface Setup {
    rig: Rig
    runner: FakeRunner
    job: ProcessJob
    rec: LocalRecording
}

function setup(opts: { transcriber?: Transcriber; briefAnswer?: unknown; runner?: FakeRunner; analysisRunner?: AnalysisRunner } = {}): Setup {
    const dataDir = tempDir("rec-proc-")
    cpSync(template, dataDir, { recursive: true })
    const runner = opts.runner ?? new FakeRunner()
    const rig = makeRig({ dataDir, config: CONFIG, runner, transcriber: opts.transcriber, analysisRunner: opts.analysisRunner, start: START + DUR * 1000 + 60_000 })
    const rec: LocalRecording = {
        localId: LOCAL,
        tenant: "crc",
        origin: { type: "request", requestId: "rq-0000000000000001" } as LocalRecording["origin"],
        sessionKey: "req-x",
        name: "Shabbat",
        eventDate: "2026-12-11",
        startedAt: START,
        endedAt: START + DUR * 1000,
        serviceRecordingId: SID,
        part: 3,
        partStartedAt: START,
        levelsKnown: true,
        signalSeen: true,
        outcome: "kept",
        endSent: true,
    }
    rig.agent.state.recordings.push(rec)
    rig.server.briefAnswer = opts.briefAnswer === undefined ? BRIEF : opts.briefAnswer
    rig.server.completeAnswer = (b) => ({ ok: true, status: 200, data: { ok: true as const, object: `crc/${SID}/${b.kind}-${b.channel ?? 0}-${b.part ?? 0}.${b.ext}` } })
    const job: ProcessJob = { localId: LOCAL, tenant: "crc", serviceRecordingId: SID, eventDate: "2026-12-11", startedAt: START, endedAt: START + DUR * 1000 }
    return { rig, runner, job, rec }
}

const BRIEF = {
    v: 1,
    speaker: "Rabbi Example",
    rows: [
        { trackId: "t1", title: "Lecha Dodi", type: "song", songId: "s1" },
        { trackId: "t2", title: "Adon Olam", type: "song" },
        { trackId: "t3", title: "Shalom Rav", type: "song" },
    ],
    cues: [
        { atMs: START + 5_000, title: "Lecha Dodi" },
        { atMs: START + 70_000, title: "Adon Olam" },
        { atMs: START + 260_000, title: "Shalom Rav" },
    ],
}

async function confirmAll(rig: Rig): Promise<void> {
    for (let i = 0; i < 10 && rig.uploader.items.some((x) => x.state === "waiting"); i++) await rig.uploader.runOnce()
}

describe("processing a finished recording", () => {
    it("runs every step, uploads by kind, and posts the manifest only after every object is confirmed", async () => {
        const { rig, runner, job } = setup()
        const p = rig.processor!
        expect(await p.run(job)).toBeNull() // waiting for uploads
        expect(rig.server.manifests.length).toBe(0)

        const kinds = rig.uploader.items.map((i) => i.kind)
        expect(kinds.filter((k) => k === "stem").length).toBe(5) // channel 4 is silent: dropped
        expect(kinds.filter((k) => k === "clip").length).toBe(4)
        for (const k of ["mix", "master", "peaks", "chapters"]) expect(kinds.filter((x) => x === k).length).toBe(1)
        expect(rig.uploader.items.find((i) => i.kind === "clip" && i.part === 1)).toMatchObject({ ext: "mp3" })
        expect(rig.uploader.items.find((i) => i.kind === "stem")).toMatchObject({ ext: "flac" })
        expect(rig.uploader.items.some((i) => i.kind === "stem" && i.channel === 4)).toBe(false)

        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBe("posted")
        expect(rig.server.manifests.length).toBe(1)
        const m = rig.server.manifests[0]
        expect(m).toMatchObject({ v: 1, serviceRecordingId: SID, tenant: "crc" })
        expect(m.startedAt).toBe(new Date(START).toISOString())
        expect(m.loudness).toEqual({ masterLufs: -23, targetLufs: -16, mixGainDb: 7, truePeakDb: -10 })
        expect(m.channels.find((c) => c.number === 4)).toMatchObject({ kept: false, droppedReason: "silent" })
        expect(m.channels.find((c) => c.number === 2)!.stem!.object).toBe(`crc/${SID}/stem-2-0.flac`)
        expect(m.items.map((i) => [i.kind, i.title, i.status])).toEqual([
            ["song", "Lecha Dodi", "live"],
            ["song", "Adon Olam", "live"],
            ["teaching", "Sermon 2026-12-11", "live"],
            ["song", "Shalom Rav", "live"],
        ])
        expect(m.items[0]).toMatchObject({ trackId: "t1", songId: "s1" })
        expect(m.items[1].songId).toBeUndefined()
        expect(m.items[2]).toMatchObject({ teachingKind: "sermon", speaker: "Rabbi Example" })
        expect(m.items[0].clip.object).toBe(`crc/${SID}/clip-0-1.mp3`)
        expect(m.mix.sha256).toMatch(/^[a-f0-9]{64}$/)
        expect(m.mix.crc32c).toBeTruthy()
        expect(m.chapters.map((c) => c.title)).toEqual(["Lecha Dodi", "Adon Olam", "Sermon 2026-12-11", "Shalom Rav"])
        expect(existsSync(join(p.workDir(job), "manifest.json"))).toBe(true)

        // Only ffmpeg, only argument arrays, no title or other server text in any argument, one linear gain.
        for (const c of runner.calls) {
            expect(c.file).toBe("/opt/ffmpeg/ffmpeg")
            for (const a of c.args) expect(a).not.toMatch(/Lecha|Adon|Shalom|Sermon|Rabbi/)
        }
        const mix = runner.calls.find((c) => c.args.join(" ").includes("libmp3lame") && c.args.includes("-map_chapters"))!
        expect(mix.args.join(" ")).toContain("volume=7dB")
        expect(mix.args.join(" ")).toContain("-b:a 128k")
        expect(runner.calls.map((c) => c.args.join(" ")).join("\n")).not.toMatch(/loudnorm|acompressor|alimiter|dynaudnorm/)
    })

    it("does not run when a recording is active, and an app-side 404 for the brief means a setlist-less run with everything held", async () => {
        const { rig, runner, job } = setup({ briefAnswer: null })
        rig.agent.state.active = LOCAL
        expect(await rig.processor!.run(job)).toBeNull()
        expect(runner.calls.length).toBe(0)
        rig.agent.state.active = null
        await rig.processor!.run(job)
        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await rig.processor!.run(job)).toBe("posted")
        const m = rig.server.manifests[0]
        expect(m.items.map((i) => i.kind)).toEqual(["teaching"]) // no setlist: no song items
        expect(m.items.length).toBeGreaterThan(0)
        expect(m.items.every((i) => i.status === "held")).toBe(true) // no brief from the app: nothing is live, teachings included
        expect(m.chapters.map((c) => c.title)).toEqual(["Music", "Music", "Sermon 2026-12-11", "Music"])
        expect(m.chapters.every((c) => c.trackId === undefined)).toBe(true)
    })

    it("treats a 404 from the manifest route as try-later with backoff, not a failure", async () => {
        const { rig, job } = setup()
        const p = rig.processor!
        await p.run(job)
        await confirmAll(rig)
        rig.server.manifestStatus = 404
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBeNull()
        const st1 = JSON.parse(readFileSync(join(p.workDir(job), "status.json"), "utf8"))
        expect(st1.failed).toBeUndefined()
        const first = st1.steps.manifest.nextAttemptAt - rig.clock.now()
        rig.clock.advance(first + 1000)
        expect(await p.run(job)).toBeNull()
        const st2 = JSON.parse(readFileSync(join(p.workDir(job), "status.json"), "utf8"))
        expect(st2.failed).toBeUndefined()
        expect(st2.steps.manifest.nextAttemptAt - rig.clock.now()).toBeGreaterThan(first) // backs off
        rig.server.manifestStatus = 200
        rig.clock.advance(7 * 60 * MINUTE)
        expect(await p.run(job)).toBe("posted")
    })

    it("is resumable: a failing step is retried alone and finished outputs are not made again", async () => {
        const { rig, runner, job } = setup()
        runner.failAt = 3 // the third stem
        await rig.processor!.run(job)
        const made = runner.outputs().filter((o) => o.endsWith(".flac"))
        expect(made.length).toBe(3)
        expect(runner.calls.length).toBe(3)
        rig.clock.advance(6 * MINUTE)
        runner.failAt = null
        await rig.processor!.run(job)
        const flacs = runner.outputs().filter((o) => /ch0\d\.flac$/.test(o))
        // the two stems that finished before the failure were not encoded again
        expect(new Set(flacs.map((f) => f.replace(".tmp-", ""))).size).toBe(flacs.length - 1)
        expect(readdirSync(join(rig.processor!.workDir(job), "stems")).filter((n) => n.endsWith(".flac") && !n.startsWith(".")).length).toBe(5)
    })

    it("yields at once when a recording starts: the child is stopped and nothing is counted as a failure", async () => {
        const { rig, runner, job } = setup()
        let release!: () => void
        runner.hold = new Promise<void>((r) => (release = r))
        const running = rig.processor!.run(job)
        for (let i = 0; i < 100 && !runner.calls.length; i++) await new Promise((r) => setTimeout(r, 50)) // levels done, first stem encode is held
        expect(runner.calls.length).toBe(1)
        rig.processor!.yield()
        expect(await running).toBeNull()
        const st = JSON.parse(readFileSync(join(rig.processor!.workDir(job), "status.json"), "utf8"))
        expect(st.failed).toBeUndefined()
        expect(st.steps.stems?.attempts ?? 0).toBe(0)
        runner.hold = null
        release()
        await rig.processor!.run(job)
        expect(runner.calls.length).toBeGreaterThan(5)
    })

    it("waits (defers) when the disk is short and runs no ffmpeg", async () => {
        const { rig, runner, job } = setup()
        rig.platform.free = 10
        await rig.processor!.run(job)
        expect(runner.calls.length).toBe(0)
        expect(rig.uploader.items.length).toBe(0)
        const st = JSON.parse(readFileSync(join(rig.processor!.workDir(job), "status.json"), "utf8"))
        expect(st.failed).toBeUndefined()
    })

    it("gives up on a step that keeps failing, after maxAttempts", async () => {
        const { rig, runner, job } = setup()
        runner.failAt = 1
        let out: unknown = null
        for (let i = 0; i < 6 && out !== "failed"; i++) {
            runner.calls.length = 0
            runner.failAt = 1
            out = await rig.processor!.run(job)
            rig.clock.advance(7 * 60 * MINUTE)
        }
        expect(out).toBe("failed")
    })

    it("transcript text never reaches the manifest, the log lines, or the upload queue; it stays in the work folder", async () => {
        const tr = new FakeTranscriber([{ startSec: 6, endSec: 40, text: `${SECRET} shalom rav ${SECRET}` }])
        const { rig, job } = setup({ transcriber: tr, briefAnswer: { ...BRIEF, cues: [] } })
        const p = rig.processor!
        await p.run(job)
        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBe("posted")
        const manifest = JSON.stringify(rig.server.manifests[0])
        expect(manifest).not.toContain(SECRET)
        expect(JSON.stringify(rig.log.pending())).not.toContain(SECRET)
        expect(JSON.stringify(rig.uploader.items)).not.toContain(SECRET)
        await rig.log.flush(rig.server)
        expect(JSON.stringify(rig.server.logCalls)).not.toContain(SECRET)
        const logDir = join(rig.config.dataDir, "logs")
        for (const f of readdirSync(logDir)) expect(readFileSync(join(logDir, f), "utf8")).not.toContain(SECRET)
        // kept on the box, in the work folder, and only there
        expect(readFileSync(join(p.workDir(job), "step-transcript.json"), "utf8")).toContain(SECRET)
        expect(existsSync(join(p.workDir(job), "transcript-input.wav"))).toBe(false)
        for (const it of rig.uploader.items) expect(it.path).not.toContain("transcript")
    })

    it("stops after the stems when no board mix is configured (no master, mix, clips or manifest)", async () => {
        const dataDir = tempDir("rec-proc-")
        cpSync(template, dataDir, { recursive: true })
        const runner = new FakeRunner()
        const rig = makeRig({ dataDir, runner, start: START + 400_000, config: { ...CONFIG, process: { ...CONFIG.process, boardMix: undefined } } })
        rig.agent.state.recordings.push({ localId: LOCAL, tenant: "crc", origin: { type: "request", requestId: "rq-0000000000000001" } as LocalRecording["origin"], sessionKey: "k", name: "x", eventDate: "2026-12-11", startedAt: START, endedAt: START + DUR * 1000, serviceRecordingId: SID, part: 3, partStartedAt: START, levelsKnown: true, signalSeen: true, outcome: "kept", endSent: true })
        const job: ProcessJob = { localId: LOCAL, tenant: "crc", serviceRecordingId: SID, eventDate: "2026-12-11", startedAt: START, endedAt: START + DUR * 1000 }
        expect(await rig.processor!.run(job)).toBe("stems_only")
        expect(rig.uploader.items.every((i) => i.kind === "stem")).toBe(true)
        expect(rig.server.manifests.length).toBe(0)
    })
})

describe("the agent drives processing", () => {
    it("starts it after a kept recording is closed out, never while recording, and records the outcome", async () => {
        const { rig, runner, rec } = setup()
        rec.endSent = true
        await rig.agent.tick()
        for (let i = 0; i < 40 && !runner.calls.length; i++) await new Promise((r) => setTimeout(r, 50))
        expect(runner.calls.length).toBeGreaterThan(0)
        expect(rig.agent.mayProcess()).toBe(true)
        rig.agent.state.active = rec.localId
        expect(rig.agent.mayProcess()).toBe(false)
    })
})

describe("the reprocess action", () => {
    const reprocess = (rig: Rig, id: string, serviceRecordingId: string | undefined, tenant = "crc") =>
        rig.agent.runAction({ ...action(id, "reprocess", rig.clock.now(), tenant), ...(serviceRecordingId ? { serviceRecordingId } : {}) })
    const ackOf = (rig: Rig, id: string) => rig.server.acks.filter((a) => a.id === id).map((a) => `${a.status}:${a.message}`)

    async function processed(): Promise<Setup> {
        const s = setup()
        s.rig.agent.state.tenants = ["crc", "brotherslazaroff"]
        expect(await s.rig.processor!.run(s.job)).toBeNull()
        await confirmAll(s.rig)
        s.rig.clock.advance(5 * MINUTE)
        expect(await s.rig.processor!.run(s.job)).toBe("posted")
        s.rec.processed = "posted"
        return s
    }

    it("runs the same pipeline again for this box's recording and posts the manifest again through the usual route", async () => {
        const { rig, rec, job } = await processed()
        expect(await reprocess(rig, ra(1), SID)).toBe("done")
        expect(ackOf(rig, ra(1))[0]).toMatch(/^done:/)
        expect(rec.processed).toBeUndefined()
        const before = rig.server.manifests.length
        // The agent's own processing loop picks it up.
        rig.clock.advance(MINUTE)
        await rig.agent.tick()
        for (let i = 0; i < 40 && rig.server.manifests.length === before; i++) await new Promise((r) => setTimeout(r, 50))
        expect(rig.server.manifests.length).toBe(before + 1)
        expect(rig.server.manifests.at(-1)).toMatchObject({ serviceRecordingId: SID, tenant: "crc" })
        expect(rig.server.manifests.at(-1)).toEqual(rig.server.manifests[0])
        for (let i = 0; i < 40 && rec.processed !== "posted"; i++) await new Promise((r) => setTimeout(r, 50))
        expect(rec.processed).toBe("posted")
        expect(existsSync(join(rig.processor!.workDir(job), "step-manifest.json"))).toBe(true)
    })

    it("gives a processing run that gave up another go", async () => {
        const { rig, runner, job, rec } = setup()
        rig.agent.state.tenants = ["crc"]
        let out: unknown = null
        for (let i = 0; i < 6 && out !== "failed"; i++) {
            runner.failAt = runner.calls.length + 1
            out = await rig.processor!.run(job)
            rig.clock.advance(7 * 60 * MINUTE)
        }
        expect(out).toBe("failed")
        rec.processed = "failed"
        expect(await reprocess(rig, ra(2), SID)).toBe("done")
        runner.failAt = null
        expect(await rig.processor!.run(job)).not.toBe("failed")
    })

    it("refuses with a fixed code: not this box's id (other tenant, unknown, malformed, missing), a recording in progress, local files gone", async () => {
        const { rig, rec } = await processed()
        const manifests = rig.server.manifests.length
        expect(await reprocess(rig, ra(3), SID, "brotherslazaroff")).toBe("failed: not_this_recorder")
        expect(await reprocess(rig, ra(4), "srec-ffffffffffffffffffff")).toBe("failed: not_this_recorder")
        expect(await reprocess(rig, ra(5), "../../etc")).toBe("failed: not_this_recorder")
        expect(await reprocess(rig, ra(6), undefined)).toBe("failed: not_this_recorder")

        rig.agent.state.recordings.push({ ...rec, localId: "r20261211-210000Z-def456", serviceRecordingId: undefined, endedAt: undefined, endSent: false, outcome: undefined, processed: undefined })
        rig.agent.state.active = "r20261211-210000Z-def456"
        expect(await reprocess(rig, ra(7), SID)).toBe("failed: recording_in_progress")
        rig.agent.state.active = null
        rig.agent.state.recordings.pop()

        rmSync(join(rig.config.dataDir, "recordings", LOCAL, "p002", "ch03.wav"))
        expect(await reprocess(rig, ra(8), SID)).toBe("failed: local_files_gone")
        rmSync(join(rig.config.dataDir, "recordings", LOCAL), { recursive: true, force: true })
        expect(await reprocess(rig, ra(9), SID)).toBe("failed: local_files_gone")

        for (const [id, code] of [[ra(3), "not_this_recorder"], [ra(7), "recording_in_progress"], [ra(9), "local_files_gone"]]) expect(ackOf(rig, id)).toEqual([`failed:${code}`])
        expect(rec.processed).toBe("posted") // nothing was reset
        expect(rig.server.manifests.length).toBe(manifests)
    })
})

describe("review fixes (pipeline)", () => {
    it("an unreadable whisper output puts nothing of the transcript in a log line or in status.json", async () => {
        const ff = new FakeRunner()
        const whisperRunner: ProcessRunner = {
            async run(file, args, opts) {
                if (file !== "/opt/whisper") return ff.run(file, args, opts)
                // Not JSON, and JSON.parse's own message would quote it.
                writeFileSync(`${args[args.indexOf("-of") + 1]}.json`, `${SECRET} not json at all`)
                return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false }
            },
        }
        const tr = new WhisperCppTranscriber({ binary: "/opt/whisper", model: "/opt/m.bin", language: "en" }, whisperRunner)
        const { rig, job } = setup({ runner: ff, transcriber: tr })
        const p = rig.processor!
        await p.run(job)
        const statusText = readFileSync(join(p.workDir(job), "status.json"), "utf8")
        expect(JSON.parse(statusText).steps.transcript.lastError).toBe("whisper output unreadable")
        expect(statusText).not.toContain(SECRET)
        expect(JSON.stringify(rig.log.pending())).toContain("whisper output unreadable")
        expect(JSON.stringify(rig.log.pending())).not.toContain(SECRET)
        await rig.log.flush(rig.server)
        expect(JSON.stringify(rig.server.logCalls)).not.toContain(SECRET)
        const logDir = join(rig.config.dataDir, "logs")
        for (const f of readdirSync(logDir)) expect(readFileSync(join(logDir, f), "utf8")).not.toContain(SECRET)
    })

    it("only known-safe messages become lastError, whatever a step throws", async () => {
        const { rig, runner, job } = setup()
        runner.run = async () => {
            throw new Error(`weird failure quoting ${SECRET}`)
        }
        await rig.processor!.run(job)
        const statusText = readFileSync(join(rig.processor!.workDir(job), "status.json"), "utf8")
        expect(statusText).not.toContain(SECRET)
        expect(JSON.parse(statusText).steps.stems.lastError).toBe("step failed")
        expect(JSON.stringify(rig.log.pending())).not.toContain(SECRET)
    })

    it("the mix gain is held under -1 dBTP by the true peak, still one linear gain, and the cap is logged", async () => {
        const { rig, runner, job } = setup()
        runner.loudness = "Summary:\n\n  Integrated loudness:\n    I:         -23.0 LUFS\n\n  True peak:\n    Peak:       -3.1 dBFS\n"
        const p = rig.processor!
        await p.run(job)
        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBe("posted")
        expect(rig.server.manifests[0].loudness).toEqual({ masterLufs: -23, targetLufs: -16, mixGainDb: 2.1, truePeakDb: -3.1 })
        const mix = runner.calls.find((c) => c.args.includes("-map_chapters"))!
        expect(mix.args.join(" ")).toContain("volume=2.1dB")
        expect(JSON.stringify(rig.log.pending())).toMatch(/mix gain limited to 2.1 dB by the true peak/)
    })

    it("filter graphs go in a file, never on the command line", async () => {
        const { rig, runner, job } = setup()
        await rig.processor!.run(job)
        const graphs = runner.calls.filter((c) => c.args.includes("-filter_complex_script"))
        expect(graphs.length).toBeGreaterThanOrEqual(6) // five stems and the master
        expect(runner.calls.some((c) => c.args.includes("-filter_complex"))).toBe(false)
    })

    it("places each part by its own wall-clock start relative to the first part, and measures cues from there, not from the job's start", async () => {
        const { rig, job } = setup()
        const sidecar = join(rig.config.dataDir, "recordings", LOCAL, "recording.json")
        const side = JSON.parse(readFileSync(sidecar, "utf8"))
        side.splits[0].endedAt = new Date(START + 165_000).toISOString() // the stop took 5 s: not part of the next gap
        side.splits[1].startedAt = new Date(START + 170_000).toISOString() // the true gap is 10 s
        writeFileSync(sidecar, JSON.stringify(side))
        const late = { ...job, startedAt: START - 120_000 } // the job's start is not the first part's start
        const p = rig.processor!
        await p.run(late)
        const lv = JSON.parse(readFileSync(join(p.workDir(job), "step-levels.json"), "utf8"))
        expect(lv.parts.map((x: { offsetSec: number }) => x.offsetSec)).toEqual([0, 170])
        expect(lv.startedAtMs).toBe(START)
        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(late)).toBe("posted")
        // the cues (wall clock) still land on their songs
        expect(rig.server.manifests[0].items.filter((i) => i.kind === "song").map((i) => i.status)).toEqual(["live", "live", "live"])
    })

    it("puts every named file back in the upload queue when an item was lost, before waiting for it", async () => {
        const { rig, job } = setup()
        const p = rig.processor!
        await p.run(job)
        rig.uploader.items = rig.uploader.items.filter((i) => !(i.kind === "clip" && i.part === 2) && i.kind !== "mix")
        rig.uploader.save()
        rig.clock.advance(3 * MINUTE)
        await p.run(job)
        expect(rig.uploader.items.find((i) => i.kind === "clip" && i.part === 2)).toMatchObject({ state: "waiting", ext: "mp3" })
        expect(rig.uploader.items.find((i) => i.kind === "mix")).toMatchObject({ state: "waiting" })
        await confirmAll(rig)
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBe("posted")
    })

    it("logs one line when items beyond the clip limit are dropped", async () => {
        const many: AnalysisItem[] = Array.from({ length: 502 }, (_, i) => ({ kind: "song", title: `S${i}`, startSec: i % 300, endSec: (i % 300) + 10, confidence: 0.5, status: "held", reason: "x" }))
        const { rig, job } = setup({ analysisRunner: async () => ({ blocks: [], items: many, chapters: [] }) })
        await rig.processor!.run(job)
        const lines = JSON.stringify(rig.log.pending())
        expect(lines).toContain("2 item(s) beyond the first 500")
        expect(rig.uploader.items.filter((i) => i.kind === "clip").length).toBe(500)
    })
})

describe("review fixes (the agent)", () => {
    it("a recording that is waiting does not hold up the next one", async () => {
        const { rig, job, rec } = setup()
        const p = rig.processor!
        await p.run(job)
        await confirmAll(rig)
        rig.server.manifestStatus = 404
        rig.clock.advance(5 * MINUTE)
        expect(await p.run(job)).toBeNull() // backing off now
        expect(p.isWaiting(LOCAL)).toBe(true)
        const second = { ...rec, localId: "r20261211-230000Z-def456", serviceRecordingId: "srec-0123456789abcdef9999", startedAt: START + 3600_000, endedAt: START + 3700_000 }
        rig.agent.state.recordings.push(second)
        const run = vi.spyOn(p, "run").mockResolvedValue(null)
        await (rig.agent as unknown as { kickProcessor(): void }).kickProcessor()
        expect(run).toHaveBeenCalledTimes(1)
        expect(run.mock.calls[0][0].localId).toBe(second.localId)
    })

    it("stops a running child on every tick where processing may not run", async () => {
        const { rig } = setup()
        const yieldSpy = vi.spyOn(rig.processor!, "yield")
        rig.agent.state.active = LOCAL
        ;(rig.agent as unknown as { kickProcessor(): void }).kickProcessor()
        expect(yieldSpy).toHaveBeenCalled()
    })
})
