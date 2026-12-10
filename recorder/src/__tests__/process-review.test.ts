// @vitest-environment node
import { mkdtempSync, writeFileSync, existsSync } from "node:fs"
import os from "node:os"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { KEEP_AFTER_CONFIRM_MS, pruneUploads } from "../disk-guard"
import { analyse, type AnalysisConfig, type AnalysisInput } from "../process/analysis"
import { analyseInProcess, workerRunner } from "../process/analysis-worker"
import { mixGainFor } from "../process/ffmpeg"
import { ExecRunner } from "../process/runner"
import { safeErrorMessage } from "../process/safe-error"
import { parseWhisperJson } from "../process/transcript"
import { WavError, readLevels, readWavInfo } from "../process/wav"
import { Logger } from "../logger"
import { FakeClock, FakeServer, FakeTransport, makeRig, startRequest, tempDir } from "../testing/fakes"
import { Uploader, type UploadItem } from "../uploader"
import { Aborted } from "../process/wav"
import type { BriefCue, BriefRow, ServiceBrief } from "../wire"

const START = Date.parse("2026-12-11T20:00:00Z")
const cfg: AnalysisConfig = { activeDb: -50, bandChannels: [2], vocalChannels: [3], lecternChannels: [1], liveMin: 0.7, teachingMinSec: 240, shortTeachingMinSec: 45 }

function levels(dur: number, spans: Array<[number, number, number]>): Map<number, number[]> {
    const m = new Map<number, number[]>([1, 2, 3].map((c) => [c, new Array<number>(dur).fill(-120)]))
    for (const [a, z, c] of spans) for (let t = a; t < z; t++) m.get(c)![t] = -20
    return m
}
const brief = (rows: BriefRow[]): ServiceBrief => ({ v: 1, rows })
function input(spans: Array<[number, number, number]>, dur: number, over: Partial<AnalysisInput> = {}): AnalysisInput {
    return { durationSec: dur, startedAtMs: START, eventDate: "2026-12-11", levels: levels(dur, spans), cfg, brief: brief([]), cues: [], transcript: null, ...over }
}

describe("analysis is bounded and honest", () => {
    it("200 long titles and a long transcript finish within a small bound (and an exhausted deadline just drops title evidence)", () => {
        // 40 songs of 60 s with 5 s gaps; 200 setlist rows with 300-character titles; a transcript of every second.
        const spans: Array<[number, number, number]> = Array.from({ length: 40 }, (_, i) => [i * 65 + 5, i * 65 + 65, 2] as [number, number, number])
        const dur = 40 * 65 + 10
        const rows: BriefRow[] = Array.from({ length: 200 }, (_, i) => ({ trackId: `t${i}`, title: `Long Title Number ${i} ${"word".repeat(70)}`, type: "song" as const }))
        const transcript = Array.from({ length: dur }, (_, t) => ({ startSec: t, endSec: t + 1, text: `la la blah shalom ${"lorem ipsum dolor sit amet ".repeat(4)} word` }))
        const cues: BriefCue[] = Array.from({ length: 400 }, (_, i) => ({ atMs: START + ((i * 7) % dur) * 1000, title: `Cue ${"x".repeat(500)} ${i}`, kind: "other" as const }))
        // The soft deadline cuts the title matching off; the caps keep each comparison small.
        const t0 = Date.now()
        const r = analyse(input(spans, dur, { brief: brief(rows), transcript, cues, deadlineMs: Date.now() + 2000 }))
        expect(Date.now() - t0).toBeLessThan(12_000)
        expect(r.items.length).toBeLessThanOrEqual(100) // rows are capped
        expect(r.items.length).toBeGreaterThan(0)
        const t1 = Date.now()
        analyse(input(spans, dur, { brief: brief(rows), transcript, cues, deadlineMs: Date.now() - 1 }))
        expect(Date.now() - t1).toBeLessThan(3000)
    })

    it("nothing is live without a brief from the app, teachings included", () => {
        const r = analyse(input([[10, 300, 1]], 320, { brief: null }))
        expect(r.items.length).toBeGreaterThan(0)
        expect(r.items.every((i) => i.status === "held")).toBe(true)
        const live = analyse(input([[10, 300, 1]], 320))
        expect(live.items[0].status).toBe("live")
    })

    it("a prayer cue inside a long lectern span splits it: the part before is still a teaching", () => {
        const r = analyse(input([[10, 400, 1]], 420, { cfg: { ...cfg, teachingMinSec: 100 }, cues: [{ atMs: START + 250_000, title: "Barchu", kind: "prayer" }] }))
        const t = r.items.filter((i) => i.kind === "teaching")
        expect(t.length).toBe(1)
        expect(t[0].endSec).toBeCloseTo(250.5, 0)
        expect(r.chapters.map((c) => [c.atSec, c.title])).toEqual([[10, "Sermon 2026-12-11"], [250, "Spoken"]])
    })
})

describe("the analysis worker", () => {
    const dir = mkdtempSync(join(tmpdir(), "aw-"))
    const file = (name: string, code: string) => {
        const p = join(dir, name)
        writeFileSync(p, code)
        return p
    }
    const inp = input([[10, 300, 1]], 320)
    const run = (f: string, timeoutMs: number, signal = new AbortController().signal) => workerRunner(f)(inp, { timeoutMs, signal })

    it("is terminated at the deadline", async () => {
        const t0 = Date.now()
        await expect(run(file("spin.cjs", "while (true) {}"), 400)).rejects.toThrow("analysis timed out")
        expect(Date.now() - t0).toBeLessThan(5000)
    })
    it("is terminated when a recording starts (the signal)", async () => {
        const ac = new AbortController()
        const p = run(file("spin2.cjs", "while (true) {}"), 60_000, ac.signal)
        setTimeout(() => ac.abort(), 200)
        await expect(p).rejects.toBeInstanceOf(Aborted)
    })
    it("answers with the worker's message, and a failure is a fixed text", async () => {
        const ok = file("ok.cjs", `require("node:worker_threads").parentPort.postMessage({ ok: true, result: { blocks: [], items: [], chapters: [{ atSec: 1, title: "T", kind: "other" }] } })`)
        expect((await run(ok, 10_000)).chapters).toHaveLength(1)
        const bad = file("bad.cjs", `throw new Error("quoting SECRET title")`)
        await expect(run(bad, 10_000)).rejects.toThrow(/^analysis failed$/)
    })
    it("the in-process path serves unit tests, and honours an aborted signal", async () => {
        const ac = new AbortController()
        expect((await analyseInProcess(inp, { timeoutMs: 60_000, signal: ac.signal })).items.length).toBe(1)
        ac.abort()
        await expect(analyseInProcess(inp, { timeoutMs: 60_000, signal: ac.signal })).rejects.toBeInstanceOf(Aborted)
    })
})

describe("transcript and error text", () => {
    it("an unparsable whisper output throws a fixed message that quotes nothing", () => {
        for (const bad of ["ZEBRAMARKER nope", `{"transcription": ZEBRAMARKER}`, "[1,2", `{"transcription": "ZEBRAMARKER"}`]) {
            try {
                parseWhisperJson(bad)
                throw new Error("did not throw")
            } catch (e) {
                expect((e as Error).message).toBe("whisper output unreadable")
            }
        }
    })
    it("safeErrorMessage lets only known text through", () => {
        expect(safeErrorMessage(new Error("ffmpeg exited with 1"))).toBe("ffmpeg exited with 1")
        expect(safeErrorMessage(new Error(`Unexpected token 'Z', "ZEBRA" is not valid JSON`))).toBe("step failed")
        expect(safeErrorMessage(Object.assign(new Error("ENOSPC: no space left, write '/x/Secret Title'"), { code: "ENOSPC" }))).toBe("file error ENOSPC")
    })
})

describe("the mix gain", () => {
    it("is min(target - integrated, -1 - truePeak), clamped, and null measurements ask for nothing", () => {
        expect(mixGainFor(-23, -10, -16)).toEqual({ gainDb: 7, limitedBy: null })
        expect(mixGainFor(-23, -3.1, -16)).toEqual({ gainDb: 2.1, limitedBy: "peak" })
        expect(mixGainFor(-23, null, -16).gainDb).toBe(7)
        expect(mixGainFor(-60, -80, -16)).toEqual({ gainDb: 20, limitedBy: "range" })
        expect(mixGainFor(-60, -80, -16, 10).gainDb).toBe(10)
        expect(mixGainFor(null, -3, -16)).toEqual({ gainDb: 0, limitedBy: null })
        expect(mixGainFor(-10, 5, -16).gainDb).toBe(-6) // a hot peak and a loud master: down, never up
    })
})

describe("wav headers are bounded", () => {
    const dir = mkdtempSync(join(tmpdir(), "wavb-"))
    function wav(opts: { channels?: number; rate?: number; bits?: number; tag?: number; samples?: Buffer }): string {
        const channels = opts.channels ?? 1
        const bits = opts.bits ?? 16
        const data = opts.samples ?? Buffer.alloc(bits / 8 * channels * 100)
        const h = Buffer.alloc(44)
        h.write("RIFF", 0, "latin1")
        h.writeUInt32LE(36 + data.length, 4)
        h.write("WAVEfmt ", 8, "latin1")
        h.writeUInt32LE(16, 16)
        h.writeUInt16LE(opts.tag ?? 1, 20)
        h.writeUInt16LE(channels, 22)
        h.writeUInt32LE(opts.rate ?? 8000, 24)
        h.writeUInt32LE((opts.rate ?? 8000) * channels * bits / 8, 28)
        h.writeUInt16LE(channels * bits / 8, 32)
        h.writeUInt16LE(bits, 34)
        h.write("data", 36, "latin1")
        h.writeUInt32LE(data.length, 40)
        const p = join(dir, `w${Math.random().toString(16).slice(2)}.wav`)
        writeFileSync(p, Buffer.concat([h, data]))
        return p
    }
    it("rejects out-of-range channels, rates and sample formats with a fixed message", () => {
        for (const o of [{ channels: 65 }, { channels: 0 }, { rate: 384001 }, { rate: 7999 }, { tag: 3, bits: 16 }, { tag: 3, bits: 24 }, { bits: 8 }, { tag: 2 }]) {
            expect(() => readWavInfo(wav(o)), JSON.stringify(o)).toThrow(WavError)
            try {
                readWavInfo(wav(o))
            } catch (e) {
                expect((e as Error).message).toBe("unsupported WAV format")
            }
        }
        expect(readWavInfo(wav({ channels: 64, rate: 384000 })).channels).toBe(64)
        expect(readWavInfo(wav({ tag: 3, bits: 32 })).float).toBe(true)
    })
    it("reads NaN float samples as silence", () => {
        const s = Buffer.alloc(8000 * 4)
        for (let i = 0; i < 8000; i++) s.writeFloatLE(i % 2 ? NaN : Infinity, i * 4)
        const lv = readLevels(wav({ tag: 3, bits: 32, samples: s }))
        for (const v of [...lv.rmsDb, ...lv.peakDb]) expect(Number.isFinite(v)).toBe(true)
        const nan = Buffer.alloc(8000 * 4)
        for (let i = 0; i < 8000; i++) nan.writeFloatLE(NaN, i * 4)
        expect(readLevels(wav({ tag: 3, bits: 32, samples: nan })).rmsDb).toEqual([-120])
    })
})

describe("raw parts that stay on the box", () => {
    const mk = (path: string, state: UploadItem["state"]): UploadItem => ({ id: path, localId: "r1", tenant: "crc", kind: "stem", ext: "wav", path, state, attempts: 0, nextAttemptAt: 0 })

    it("a local item is never sent, counts as done, and is pruned four weeks after the recording's end", async () => {
        const dir = tempDir()
        const clock = new FakeClock(Date.parse("2026-12-12T06:00:00Z"))
        const server = new FakeServer()
        const up = new Uploader({ clock, api: server, transport: new FakeTransport(), log: new Logger(clock, null), queuePath: join(dir, "uploads.json"), sessionIdFor: () => "srec-0123456789abcdef0123", mayUpload: () => true, shouldPause: () => false })
        const p = join(dir, "ch01.wav")
        writeFileSync(p, "abc")
        up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path: p }, { local: true })
        await up.runOnce()
        expect(server.uploadSessions).toHaveLength(0)
        expect(up.items[0].state).toBe("local")
        expect(up.stats().count).toBe(0)
        expect(up.allConfirmed("r1")).toBe(true)

        const now = Date.parse("2027-01-30T00:00:00Z")
        const ended = now - KEEP_AFTER_CONFIRM_MS + 1000
        expect(pruneUploads(up.items, now, () => null, () => ended).files).toBe(0)
        expect(existsSync(p)).toBe(true)
        const res = pruneUploads(up.items, now + 5000, () => null, () => ended)
        expect(res.files).toBe(1)
        expect(existsSync(p)).toBe(false)
        expect(up.items[0].state).toBe("pruned")
    })

    it("a local item without a known end is kept", () => {
        const dir = tempDir()
        const p = join(dir, "a.wav")
        writeFileSync(p, "x")
        expect(pruneUploads([mk(p, "local")], Date.now() + 1e12, () => null).files).toBe(0)
    })

    it("with processing set up, the agent keeps raw parts local; without it they are uploaded as before; 'uploaded' waits for the processed files", async () => {
        const proc = { process: { ffmpegPath: "/opt/ffmpeg", minFreeBytes: 0 } }
        const run = async (rig: ReturnType<typeof makeRig>, ms: number) => {
            for (let t = 0; t < ms; t += 15_000) {
                rig.clock.advance(15_000)
                rig.reaper.grow()
                await rig.agent.tick()
            }
        }
        const rig = makeRig({ config: proc })
        rig.server.requests = [startRequest("rq-0000000000000001", "crc", rig.clock.now())]
        await rig.agent.tick()
        await run(rig, 16 * 60_000)
        const raw = rig.uploader.items.filter((i) => i.part === 0)
        expect(raw.length).toBeGreaterThan(0)
        expect(raw.every((i) => i.state === "local")).toBe(true)
        expect(rig.server.uploadSessions.length).toBe(0)

        const plain = makeRig()
        plain.server.requests = [startRequest("rq-0000000000000001", "crc", plain.clock.now())]
        await plain.agent.tick()
        await run(plain, 16 * 60_000)
        expect(plain.uploader.items.filter((i) => i.part === 0).every((i) => i.state !== "local")).toBe(true)

        // "uploaded" is not reported for raw parts alone when this box processes.
        plain.server.requests = []
        rig.server.requests = []
        const rec = rig.agent.state.recordings[0]
        rig.server.requests = [{ id: "rq-0000000000000002", tenant: "crc", kind: "stop", at: new Date(rig.clock.now()).toISOString(), expiresAt: rig.clock.now() + 120_000 }]
        await run(rig, 3 * 60_000)
        expect(rec.endSent).toBe(true)
        expect(rig.server.sessionUpdates.some((u) => u.state === "uploaded")).toBe(false)
        rec.processed = "posted"
        await run(rig, 30_000)
        expect(rig.server.sessionUpdates.some((u) => u.state === "uploaded")).toBe(true)
    })
})

describe("the child runner", () => {
    it("lowers the child's priority after spawn, and a refusal changes nothing", async () => {
        const spy = vi.spyOn(os, "setPriority").mockImplementation(() => undefined)
        const res = await new ExecRunner().run(process.execPath, ["-e", ""], { timeoutMs: 20_000 })
        expect(res.code).toBe(0)
        expect(spy).toHaveBeenCalledWith(expect.any(Number), os.constants.priority.PRIORITY_BELOW_NORMAL)
        spy.mockImplementation(() => {
            throw new Error("denied")
        })
        expect((await new ExecRunner().run(process.execPath, ["-e", ""], { timeoutMs: 20_000 })).code).toBe(0)
        spy.mockRestore()
    })
})

describe("second review", () => {
    it("a non-finite loudness gives no gain", async () => {
        const { mixGainFor } = await import("../process/ffmpeg")
        expect(mixGainFor(Number.NaN, -3, -16).gainDb).toBe(0)
        expect(mixGainFor(Number.NEGATIVE_INFINITY, null, -16).gainDb).toBe(0)
    })

    it("only whole known messages pass as a step's error", async () => {
        const { safeErrorMessage } = await import("../process/safe-error")
        expect(safeErrorMessage(new Error("waiting for uploads"))).toBe("waiting for uploads")
        expect(safeErrorMessage(new Error("not enough free disk (12 GB)"))).toBe("not enough free disk (12 GB)")
        expect(safeErrorMessage(new Error("manifest not accepted yet (404)"))).toBe("manifest not accepted yet (404)")
        expect(safeErrorMessage(new Error("waiting for uploads SECRET words"))).toBe("step failed")
    })
})
