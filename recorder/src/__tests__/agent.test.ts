// @vitest-environment node
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { action, makeRig, ra, rq, startRequest, stopRequest, type Rig } from "../testing/fakes"
import { LOCAL_ID_RE } from "../util/safe"
import type { RecorderAction } from "../wire"

const MIN = 60_000

async function run(rig: Rig, ms: number, step = 15_000): Promise<void> {
    for (let t = 0; t < ms; t += step) {
        rig.clock.advance(step)
        rig.reaper.grow()
        await rig.agent.tick()
    }
}

async function startByButton(rig: Rig, id = rq(1), tenant = "crc", extra = {}): Promise<void> {
    rig.server.requests = [startRequest(id, tenant, rig.clock.now(), extra)]
    await rig.agent.tick()
}

function allFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, name.name)
        out.push(p)
        if (name.isDirectory()) out.push(...allFiles(p))
    }
    return out
}

describe("heartbeat contract", () => {
    it("always sends the four recording fields, and never 'recording' without its owner", async () => {
        const rig = makeRig()
        await startByButton(rig, rq(1), "crc")
        await run(rig, 5 * MIN)
        rig.server.requests = [stopRequest(rq(2), "crc", rig.clock.now())]
        await run(rig, 2 * MIN)
        expect(rig.server.heartbeats.length).toBeGreaterThan(3)
        for (const hb of rig.server.heartbeats) {
            for (const k of ["recording", "recordingOrgId", "nextRecordingAt", "nextRecordingOrgId"] as const) expect(hb[k]).not.toBeUndefined()
            if (hb.recording) expect(hb.recordingOrgId).toBe("crc")
            else expect(hb.recordingOrgId).toBeNull()
        }
        expect(rig.server.heartbeats.some((h) => h.recording)).toBe(true)
        expect(rig.server.heartbeats.at(-1)!.recording).toBe(false)
    })

    it("opens the session before any heartbeat says recording; meanwhile it records and says 'capturing'", async () => {
        const rig = makeRig()
        rig.server.sessionOffline = true
        await startByButton(rig)
        expect(rig.reaper.recording).toBe(true)
        const first = rig.server.heartbeats.at(-1)!
        expect(first).toMatchObject({ recording: false, recordingOrgId: null })
        expect(first.state).not.toBe("recording") // the app treats state "recording" as recording
        rig.server.sessionOffline = false
        await run(rig, 2 * MIN)
        const ev = rig.server.events
        expect(ev.indexOf("session:start")).toBeGreaterThanOrEqual(0)
        expect(ev.indexOf("session:start")).toBeLessThan(ev.indexOf("heartbeat:true"))
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ recording: true, recordingOrgId: "crc", state: "recording" })
    })

    it("announces the next scheduled recording with its tenant, then records it as that tenant's", async () => {
        const rig = makeRig()
        const startsAt = rig.clock.now() + 30 * MIN
        rig.server.tenants = [
            { tenant: "crc", todayUrl: "https://crc.example/today.json" },
            { tenant: "bl", todayUrl: "https://bl.example/today.json" },
        ]
        rig.server.todayDocs["https://bl.example/today.json"] = {
            schemaVersion: 1,
            services: [{ setlistId: "set-1", name: "Gig night", eventDate: "2026-12-11", startsAt: new Date(startsAt).toISOString() }],
        }
        await rig.agent.tick()
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ nextRecordingAt: new Date(startsAt - 20 * MIN).toISOString(), nextRecordingOrgId: "bl" })
        await run(rig, 11 * MIN, 30_000)
        expect(rig.server.sessionsStarted).toHaveLength(1)
        expect(rig.server.sessionsStarted[0]).toMatchObject({ tenant: "bl", setlistId: "set-1", eventDate: "2026-12-11" })
        expect(rig.server.sessionsStarted[0].sessionKey).toMatch(/^sch-[a-f0-9]{24}$/)
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ recording: true, recordingOrgId: "bl" })
    })
})

describe("requests and handled ids", () => {
    it("a re-delivered request is the same request, also after a restart", async () => {
        const rig = makeRig()
        await startByButton(rig)
        rig.server.requests.push(stopRequest(rq(2), "crc", rig.clock.now()))
        await run(rig, 30_000)
        expect(rig.server.ackStatuses(rq(1))).toEqual(["started", "done"])
        expect(rig.server.ackStatuses(rq(2))).toEqual(["done"])
        // Both are still listed (unexpired); a restarted agent must not act on them again.
        const again = rig.restart()
        await again.agent.tick()
        await run(again, 30_000)
        expect(again.server.sessionsStarted).toHaveLength(1)
        expect(again.server.ackStatuses(rq(1))).toEqual(["started", "done"])
        expect(again.reaper.recording).toBe(false)
    })

    it("a stop for another tenant leaves the recording running", async () => {
        const rig = makeRig()
        rig.server.tenants.push({ tenant: "bl", todayUrl: null })
        await startByButton(rig, rq(1), "bl")
        rig.server.requests = [stopRequest(rq(2), "crc", rig.clock.now())]
        await run(rig, 30_000)
        expect(rig.server.ackStatuses(rq(2))).toEqual(["failed"])
        expect(rig.reaper.recording).toBe(true)
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ recording: true, recordingOrgId: "bl" })
    })

    it("a start while recording is acked failed and changes nothing", async () => {
        const rig = makeRig()
        await startByButton(rig)
        rig.server.requests = [startRequest(rq(9), "crc", rig.clock.now())]
        await run(rig, 30_000)
        expect(rig.server.ackStatuses(rq(9))).toEqual(["failed"])
        expect(rig.server.sessionsStarted).toHaveLength(1)
    })
})

describe("admin actions", () => {
    it("reboot: acks started before the reboot, never runs twice, and reports done after coming back", async () => {
        const rig = makeRig()
        const a = action(ra(1), "reboot", rig.clock.now())
        rig.server.actions = [a]
        rig.server.events = []
        await rig.agent.tick()
        expect(rig.server.ackStatuses(ra(1))).toEqual(["started"])
        expect(rig.platform.reboots).toBe(1)
        // started was acked before the reboot was asked for
        expect(rig.server.events.indexOf(`ack:${ra(1)}:started`)).toBeGreaterThanOrEqual(0)
        expect(rig.platform.events).toEqual(["reboot", "exit"])

        const back = rig.restart()
        back.platform.boot = back.clock.now() // the machine did restart
        back.clock.advance(MIN)
        await back.agent.tick()
        await run(back, MIN)
        expect(back.platform.reboots).toBe(0)
        expect(back.server.ackStatuses(ra(1))).toEqual(["started", "done"])
    })

    it("restart_agent and reboot are refused while recording", async () => {
        const rig = makeRig()
        await startByButton(rig)
        rig.server.actions = [action(ra(2), "restart_agent", rig.clock.now()), action(ra(3), "reboot", rig.clock.now())]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(ra(2))).toEqual(["refused"])
        expect(rig.server.ackStatuses(ra(3))).toEqual(["refused"])
        expect(rig.platform.exits).toBe(0)
        expect(rig.platform.reboots).toBe(0)
    })

    it("an action word outside the closed list is refused and runs nothing", async () => {
        const rig = makeRig()
        rig.server.actions = [{ ...action(ra(4), "self_check", rig.clock.now()), action: "run_command" as RecorderAction["action"] }]
        await rig.agent.tick()
        expect(rig.server.ackStatuses(ra(4))).toEqual(["failed"])
        expect(rig.platform.exits + rig.platform.reboots + rig.platform.kills).toBe(0)
    })

    it("self_check reports and sends the result in the heartbeat; reprocess is not available yet", async () => {
        const rig = makeRig()
        await rig.agent.tick()
        rig.server.actions = [action(ra(5), "self_check", rig.clock.now()), action(ra(6), "reprocess", rig.clock.now())]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(ra(5))).toEqual(["done"])
        expect(rig.server.ackStatuses(ra(6))).toEqual(["failed"])
        expect(rig.server.heartbeats.at(-1)!.selfCheck?.items.map((i) => i.name)).toEqual(["sound_device", "test_capture", "reaper", "disk", "clock", "power"])
    })
})

describe("files and data", () => {
    it("never uses server text in a path: names stay in JSON, folders use our own ids", async () => {
        const rig = makeRig()
        const evil = "..\\..\\Windows\\System32 & del /q *.* $(reboot)"
        await startByButton(rig, rq(1), "crc", { name: evil, setlistId: "../etc/passwd" })
        await run(rig, 16 * MIN, 60_000)
        const s = rig.server.sessionsStarted[0]
        expect(s.name).toBe(evil)
        expect(s.setlistId).toBeUndefined()
        expect(s.sessionKey).toMatch(/^req-[a-f0-9]{24}$/)
        const recDir = join(rig.config.dataDir, "recordings")
        const ids = readdirSync(recDir)
        expect(ids).toHaveLength(1)
        expect(ids[0]).toMatch(LOCAL_ID_RE)
        for (const p of allFiles(rig.config.dataDir)) expect(p).not.toMatch(/Windows|System32|passwd|reboot/)
        const sidecar = JSON.parse(readFileSync(join(recDir, ids[0], "recording.json"), "utf8"))
        expect(sidecar.name).toBe(evil)
    })

    it("starts new files every 15 minutes and records each split's wall-clock time", async () => {
        const rig = makeRig()
        const t0 = rig.clock.now()
        await startByButton(rig)
        await run(rig, 31 * MIN, 30_000)
        const [id] = readdirSync(join(rig.config.dataDir, "recordings"))
        const sidecar = JSON.parse(readFileSync(join(rig.config.dataDir, "recordings", id, "recording.json"), "utf8"))
        expect(sidecar.splits.map((s: { part: number }) => s.part)).toEqual([0, 1])
        expect(Date.parse(sidecar.splits[0].startedAt)).toBe(t0)
        expect(Date.parse(sidecar.splits[0].endedAt) - t0).toBe(15 * MIN)
        expect(sidecar.splits[0].files.map((f: { channel: number }) => f.channel)).toEqual([1, 2, 3, 4])
        expect(existsSync(join(rig.config.dataDir, "recordings", id, "p000", "ch01.wav"))).toBe(true)
        // Channel 3 is not kept: it stays local, never queued.
        const queued = rig.uploader.items.filter((i) => i.part === 0).map((i) => i.channel)
        expect(queued).toEqual([1, 2, 4])
    })

    it("console off: records anyway, then discards and tells the app 'console was off'", async () => {
        const rig = makeRig()
        rig.sound.setAll(0)
        await startByButton(rig)
        await run(rig, 20 * MIN, 60_000)
        rig.server.requests = [stopRequest(rq(2), "crc", rig.clock.now())]
        await run(rig, MIN)
        expect(rig.server.sessionUpdates).toContainEqual(expect.objectContaining({ state: "failed", failReason: "console was off" }))
        expect(rig.uploader.items.length).toBeGreaterThan(0)
        expect(rig.uploader.items.every((i) => i.state === "discarded")).toBe(true)
        expect(rig.server.ackStatuses(rq(1))).toEqual(["started", "failed"])
    })

    it("unknown levels (no meter yet) never discard", async () => {
        const rig = makeRig()
        rig.sound.levels = async () => null
        await startByButton(rig)
        await run(rig, 5 * MIN, 60_000)
        rig.server.requests = [stopRequest(rq(2), "crc", rig.clock.now())]
        await run(rig, MIN)
        expect(rig.server.sessionUpdates.some((u) => u.state === "failed")).toBe(false)
        expect(rig.uploader.items.some((i) => i.state === "discarded")).toBe(false)
    })

    it("watchdog: two failed growth checks restart Reaper, start new files and log the gap", async () => {
        const rig = makeRig()
        await startByButton(rig)
        rig.reaper.stalled.add(2)
        await run(rig, 90_000, 30_000)
        expect(rig.reaper.restarts).toBe(1)
        expect(rig.reaper.recording).toBe(true)
        const [id] = readdirSync(join(rig.config.dataDir, "recordings"))
        const sidecar = JSON.parse(readFileSync(join(rig.config.dataDir, "recordings", id, "recording.json"), "utf8"))
        expect(sidecar.gaps).toEqual([expect.objectContaining({ reason: "watchdog restart" })])
    })

    it("after a crash mid-recording it resumes the same session in a new part", async () => {
        const rig = makeRig()
        await startByButton(rig)
        await run(rig, 2 * MIN)
        const back = rig.restart()
        back.server.requests = []
        await back.agent.tick()
        expect(back.reaper.recording).toBe(true)
        expect(back.agent.active()!.part).toBe(1)
        expect(back.server.heartbeats.at(-1)).toMatchObject({ recording: true, recordingOrgId: "crc" })
    })
})

describe("logs", () => {
    it("tags lines about a session with its tenant; machine lines carry none", async () => {
        const rig = makeRig()
        rig.server.tenants.push({ tenant: "bl", todayUrl: null })
        await startByButton(rig, rq(1), "bl")
        await run(rig, MIN)
        const calls = rig.server.logCalls
        const tagged = calls.filter((c) => c.tenant === "bl").flatMap((c) => c.lines)
        const untagged = calls.filter((c) => c.tenant === undefined).flatMap((c) => c.lines)
        expect(tagged.some((l) => /recording r\S+ started/.test(l))).toBe(true)
        expect(untagged.some((l) => /self-check/.test(l))).toBe(true)
        expect(untagged.some((l) => /recording r\S+ started/.test(l))).toBe(false)
        expect(calls.some((c) => c.tenant === "crc")).toBe(false)
        for (const l of [...tagged, ...untagged]) expect(l.length).toBeLessThanOrEqual(400)
    })
})
