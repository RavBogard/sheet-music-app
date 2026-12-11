// @vitest-environment node
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import type { LocalRecording } from "../agent"
import { clipArgs } from "../process/ffmpeg"
import { parseRecut } from "../process/recut"
import type { ProcessRunner, RunOptions, RunResult } from "../process/runner"
import { makeRig, tempDir, type Rig } from "../testing/fakes"
import { MINUTE } from "../util/time"

/**
 * Re-cuts on the box: collected from the heartbeat answer, cut from the service's own
 * master with the first cut's arguments and gain, uploaded as a clip carrying the rev,
 * reported with the rev. A fake ffmpeg writes the file it was asked for.
 */
const START = Date.parse("2026-12-11T20:00:00Z")
const SID = "srec-0123456789abcdef0123"
const ITEM = `${SID}-i002`
const LOCAL = "r20261211-200000Z-abc123"
const FFMPEG = "/opt/ffmpeg/ffmpeg"
const CONFIG = { process: { ffmpegPath: FFMPEG, boardMix: [1, 2], minFreeBytes: 0, transcript: { engine: "none" } } }

class FakeRunner implements ProcessRunner {
    calls: Array<{ file: string; args: string[] }> = []
    hold: Promise<void> | null = null
    async run(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
        this.calls.push({ file, args: [...args] })
        if (this.hold) {
            await new Promise<void>((resolve) => {
                opts.signal?.addEventListener("abort", () => resolve(), { once: true })
                void this.hold!.then(resolve)
            })
            if (opts.signal?.aborted) return { code: null, stdout: "", stderr: "", timedOut: false, aborted: true }
        }
        writeFileSync(args[args.length - 1], Buffer.alloc(3000))
        return { code: 0, stdout: "", stderr: "", timedOut: false, aborted: false }
    }
}

function setup(runner = new FakeRunner(), dataDir = tempDir("rec-recut-")): { rig: Rig; runner: FakeRunner; dir: string } {
    const rig = makeRig({ dataDir, config: CONFIG, runner, start: START + 3 * 60 * MINUTE })
    const dir = join(dataDir, "recordings", LOCAL, "process")
    if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, "master.flac"), Buffer.alloc(5000))
        writeFileSync(join(dir, "step-encode.json"), JSON.stringify({ v: 1, gainDb: 3.5, clips: [] }))
        writeFileSync(join(dir, "step-levels.json"), JSON.stringify({ v: 1, durationSec: 3600, parts: [], channels: [], peaks4: null }))
        const rec: LocalRecording = {
            localId: LOCAL,
            tenant: "crc",
            origin: { type: "request", requestId: "rq-0000000000000001" } as LocalRecording["origin"],
            sessionKey: "req-x",
            name: "Shabbat",
            eventDate: "2026-12-11",
            startedAt: START,
            endedAt: START + 3600_000,
            serviceRecordingId: SID,
            part: 3,
            partStartedAt: START,
            levelsKnown: true,
            signalSeen: true,
            outcome: "kept",
            endSent: true,
            uploadedSent: true,
            processed: "posted",
        }
        rig.agent.state.recordings.push(rec)
        rig.agent.save()
    }
    return { rig, runner, dir }
}

const recut = (over: Record<string, unknown> = {}) => ({ recordingId: ITEM, serviceRecordingId: SID, startSec: 610, endSec: 905, rev: 2, ...over })

/** Collect from a heartbeat answer, then run the recutter and the uploader until the report is sent. */
async function runThrough(rig: Rig, steps = 6) {
    for (let i = 0; i < steps; i++) {
        await rig.recutter!.tick()
        await rig.uploader.runOnce()
        rig.clock.advance(15_000)
    }
}

describe("collecting re-cuts", () => {
    it("takes only well-formed requests from the heartbeat answer", async () => {
        const { rig } = setup()
        rig.server.recuts = [
            recut(),
            recut({ recordingId: "../../evil" }),
            recut({ recordingId: `srec-ffffffffffffffffffff-i002` }),
            recut({ serviceRecordingId: "srec-x" }),
            recut({ recordingId: `${SID}-i000` }),
            recut({ startSec: Number.NaN }),
            recut({ startSec: 900, endSec: 600 }),
            recut({ startSec: -1 }),
            recut({ endSec: 13 * 3600 }),
            recut({ rev: 0 }),
            recut({ rev: 1.5 }),
            "rm -rf /" as never,
        ] as never
        await rig.agent.heartbeat()
        expect(rig.recutter!.pending.map((j) => [j.recordingId, j.rev, j.item])).toEqual([[ITEM, 2, 2]])
        expect(parseRecut({ ...recut(), extra: "x" })).toMatchObject({ item: 2 })
    })

    it("lets a newer rev replace an older job and ignores the same or an older rev", () => {
        const { rig } = setup()
        rig.recutter!.offer([recut({ rev: 2 })])
        rig.recutter!.offer([recut({ rev: 1, startSec: 1 }), recut({ rev: 2, startSec: 2 })])
        expect(rig.recutter!.pending.map((j) => [j.rev, j.startSec])).toEqual([[2, 610]])
        rig.recutter!.offer([recut({ rev: 3, startSec: 620 })])
        expect(rig.recutter!.pending.map((j) => [j.rev, j.startSec])).toEqual([[3, 620]])
    })
})

describe("cutting, uploading and reporting", () => {
    it("cuts with the first cut's arguments (an array, never a shell), uploads with the rev, reports done", async () => {
        const { rig, runner, dir } = setup()
        rig.recutter!.offer([recut()])
        await runThrough(rig)
        expect(runner.calls).toHaveLength(1)
        const { file, args } = runner.calls[0]
        expect(file).toBe(FFMPEG)
        expect(Array.isArray(args)).toBe(true)
        const out = args[args.length - 1]
        expect(out).toBe(join(dir, "recuts", ".tmp-002-r2.mp3"))
        expect(args).toEqual(clipArgs(join(dir, "master.flac"), 610, 295, 3.5, out))
        expect(args).toEqual(expect.arrayContaining(["-ss", "610", "-t", "295", "-c:a", "libmp3lame", "-b:a", "128k"]))
        expect(args.join(" ")).toContain("volume=3.5dB")
        expect(existsSync(join(dir, "recuts", "002-r2.mp3"))).toBe(true)
        expect(rig.server.uploadSessions).toEqual([expect.objectContaining({ tenant: "crc", serviceRecordingId: SID, kind: "clip", part: 2, ext: "mp3", recordingId: ITEM, rev: 2 })])
        expect(rig.server.completes).toEqual([expect.objectContaining({ kind: "clip", part: 2, recordingId: ITEM, rev: 2 })])
        expect(rig.server.recutReports).toEqual([{ recordingId: ITEM, rev: 2, status: "done" }])
        expect(rig.recutter!.pending).toEqual([])
    })

    it("removes a cut file that a newer edit replaced", async () => {
        const { rig, dir } = setup()
        rig.recutter!.offer([recut()])
        await rig.recutter!.tick()
        const old = join(dir, "recuts", "002-r2.mp3")
        expect(existsSync(old)).toBe(true)
        rig.recutter!.offer([recut({ rev: 3, endSec: 950 })])
        expect(existsSync(old)).toBe(false)
        expect(rig.recutter!.pending.map((j) => j.rev)).toEqual([3])
    })

    it("never runs while recording or with a recording due within 15 minutes", async () => {
        const { rig, runner } = setup()
        rig.recutter!.offer([recut()])
        rig.agent.state.active = LOCAL
        expect(rig.agent.mayRecut()).toBe(false)
        await rig.recutter!.tick()
        rig.agent.state.active = null
        rig.agent.next = () => ({ at: rig.clock.now() + 10 * MINUTE, tenant: "crc" })
        expect(rig.agent.mayRecut()).toBe(false)
        await rig.recutter!.tick()
        expect(runner.calls).toEqual([])
        rig.agent.next = () => ({ at: rig.clock.now() + 20 * MINUTE, tenant: "crc" })
        expect(rig.agent.mayRecut()).toBe(true)
    })

    it("is abandoned cleanly when a recording starts mid-cut, then done later", async () => {
        const runner = new FakeRunner()
        let release!: () => void
        runner.hold = new Promise<void>((r) => (release = r))
        const { rig, dir } = setup(runner)
        rig.recutter!.offer([recut()])
        const running = rig.recutter!.tick()
        await new Promise((r) => setImmediate(r))
        expect(rig.recutter!.busy).toBe(true)
        rig.agent.state.active = LOCAL
        await rig.recutter!.tick() // sees it may not run: stops ffmpeg
        await running
        expect(rig.recutter!.pending[0].stage).toBe("cut")
        expect(readdirSync(join(dir, "recuts"))).toEqual([])
        expect(rig.uploader.items.filter((i) => i.rev !== undefined)).toEqual([])
        rig.agent.state.active = null
        runner.hold = null
        release()
        await runThrough(rig)
        expect(rig.server.recutReports).toEqual([{ recordingId: ITEM, rev: 2, status: "done" }])
    })

    it("reports source_not_on_disk when the master is gone, and never cuts", async () => {
        const { rig, runner, dir } = setup()
        rmSync(join(dir, "master.flac"))
        rig.recutter!.offer([recut()])
        await runThrough(rig, 2)
        expect(runner.calls).toEqual([])
        expect(rig.server.recutReports).toEqual([{ recordingId: ITEM, rev: 2, status: "failed", message: "source_not_on_disk" }])
    })

    it("reports source_not_on_disk for a service this box never processed, and invalid_bounds past the master's end", async () => {
        const { rig, runner } = setup()
        rig.recutter!.offer([recut({ recordingId: "srec-aaaaaaaaaaaaaaaaaaaa-i001", serviceRecordingId: "srec-aaaaaaaaaaaaaaaaaaaa" }), recut({ startSec: 3500, endSec: 3700 })])
        await runThrough(rig, 4)
        expect(runner.calls).toEqual([])
        expect(rig.server.recutReports.map((r) => r.message).sort()).toEqual(["invalid_bounds", "source_not_on_disk"])
    })

    it("resumes after a restart without cutting or uploading twice", async () => {
        const { rig, runner } = setup()
        rig.recutter!.offer([recut()])
        await rig.recutter!.tick() // cut, queued for upload
        expect(rig.recutter!.pending[0].stage).toBe("upload")
        const again = rig.restart()
        expect(again.recutter!.pending.map((j) => [j.recordingId, j.stage])).toEqual([[ITEM, "upload"]])
        await runThrough(again)
        expect(runner.calls).toHaveLength(1)
        expect(again.server.uploadSessions).toHaveLength(1)
        expect(again.server.recutReports).toEqual([{ recordingId: ITEM, rev: 2, status: "done" }])
    })

    it("re-sends a report the app did not get, after a restart", async () => {
        const { rig } = setup()
        rig.recutter!.offer([recut()])
        rig.server.offline = false
        await rig.recutter!.tick()
        await rig.uploader.runOnce()
        await rig.recutter!.tick() // upload confirmed: report next
        rig.server.offline = true
        await rig.recutter!.tick()
        expect(rig.recutter!.pending[0].stage).toBe("report")
        const again = rig.restart()
        again.server.offline = false
        again.clock.advance(6 * MINUTE)
        await again.recutter!.tick()
        expect(again.server.recutReports).toEqual([{ recordingId: ITEM, rev: 2, status: "done" }])
    })
})
