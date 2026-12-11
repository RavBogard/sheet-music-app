// @vitest-environment node
import { existsSync, linkSync, readdirSync, readFileSync } from "node:fs"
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
        await run(rig, 30_000)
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
    it("reboot: acks started first, stays up (starting nothing) until Windows restarts, then reports done; never runs twice", async () => {
        const rig = makeRig()
        await rig.agent.tick()
        rig.server.actions = [action(ra(1), "reboot", rig.clock.now())]
        rig.server.events = []
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(ra(1))).toEqual(["started"])
        expect(rig.platform.reboots).toBe(1)
        expect(rig.server.events.indexOf(`ack:${ra(1)}:started`)).toBeGreaterThanOrEqual(0)
        // It does not exit: exiting would restart it on the same boot and report "did not restart".
        expect(rig.platform.exits).toBe(0)
        expect(rig.agent.rebooting).toBe(true)
        // While Windows shuts down, a Record press is refused and nothing starts.
        rig.server.requests = [startRequest(rq(1), "crc", rig.clock.now())]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(rq(1))).toEqual(["failed"])
        expect(rig.server.sessionsStarted).toHaveLength(0)

        // The service restarted on the SAME boot (a crash): no verdict yet.
        const same = rig.restart()
        await same.agent.tick()
        expect(same.server.ackStatuses(ra(1))).toEqual(["started"])

        // After the real restart: done, and the re-delivered id is not run again.
        const back = same.restart()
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

    it("disruptive actions are refused in the 30 minutes before a scheduled recording", async () => {
        const rig = makeRig()
        rig.server.todayDocs["https://crc.example/today.json"] = {
            services: [{ setlistId: "s1", name: "Shabbat", eventDate: "2026-12-11", startsAt: new Date(rig.clock.now() + 45 * MIN).toISOString() }],
        }
        await rig.agent.tick()
        rig.server.actions = [action(ra(7), "restart_audio", rig.clock.now()), action(ra(8), "self_check", rig.clock.now())]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(ra(7))).toEqual(["refused"])
        expect(rig.server.ackStatuses(ra(8))).toEqual(["done"])
        expect(rig.platform.kills).toBe(0)
    })

    it("an action word outside the closed list is refused and runs nothing", async () => {
        const rig = makeRig()
        rig.server.actions = [{ ...action(ra(4), "self_check", rig.clock.now()), action: "run_command" as RecorderAction["action"] }]
        await rig.agent.tick()
        expect(rig.server.ackStatuses(ra(4))).toEqual(["failed"])
        expect(rig.platform.exits + rig.platform.reboots + rig.platform.kills).toBe(0)
    })

    it("self_check reports and sends the result in the heartbeat; reprocess without processing set up is refused with a fixed code", async () => {
        const rig = makeRig()
        await rig.agent.tick()
        rig.server.actions = [action(ra(5), "self_check", rig.clock.now()), action(ra(6), "reprocess", rig.clock.now())]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(ra(5))).toEqual(["done"])
        expect(rig.server.ackStatuses(ra(6))).toEqual(["failed"])
        expect(rig.server.acks.find((a) => a.id === ra(6))!.message).toBe("processing_off")
        expect(rig.server.heartbeats.at(-1)!.selfCheck?.items.map((i) => i.name)).toEqual(["sound_device", "test_capture", "reaper", "disk", "clock", "power"])
    })
})

describe("two tenants and clocks", () => {
    it("another tenant's scheduled service never cuts a running recording; it is skipped as 'recorder in use'", async () => {
        const rig = makeRig()
        rig.server.tenants = [
            { tenant: "crc", todayUrl: null },
            { tenant: "bl", todayUrl: "https://bl.example/today.json" },
        ]
        await rig.agent.tick()
        await startByButton(rig, rq(1), "crc")
        rig.server.todayDocs["https://bl.example/today.json"] = {
            // Start point 40 minutes out: far enough that the crc button start was allowed.
            services: [{ setlistId: "g1", name: "Gig", eventDate: "2026-12-11", startsAt: new Date(rig.clock.now() + 60 * MIN).toISOString() }],
        }
        rig.agent["last"].schedule = -Infinity // poll the schedule now
        await run(rig, 45 * MIN, 30_000)
        expect(rig.server.sessionsStarted.map((s) => s.tenant)).toEqual(["crc"])
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ recording: true, recordingOrgId: "crc" })
        const blLines = rig.server.logCalls.filter((c) => c.tenant === "bl").flatMap((c) => c.lines)
        expect(blLines.some((l) => l.includes("recorder in use"))).toBe(true)
        expect(blLines.join("\n")).not.toContain("crc")
    })

    it("a fast local clock does not drop a Record press: expiry is judged on the app's clock", async () => {
        const rig = makeRig()
        rig.server.skewMs = -5 * MIN // our clock is five minutes ahead of the app's
        await rig.agent.tick() // the heartbeat measures the offset
        rig.server.requests = [startRequest(rq(1), "crc", rig.clock.now() + rig.server.skewMs)]
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(rq(1))).toEqual(["started"])
        expect(rig.reaper.recording).toBe(true)
    })

    it("a disk that cannot be written reports a failed start, not 'capturing'", async () => {
        const rig = makeRig()
        await rig.agent.tick()
        const real = rig.agent.save.bind(rig.agent)
        rig.agent.save = () => {
            if (rig.agent.state.active) throw new Error("ENOSPC: no space left on device")
            real()
        }
        await startByButton(rig)
        await run(rig, 15_000)
        expect(rig.server.ackStatuses(rq(1))).toEqual(["failed"])
        expect(rig.reaper.recording).toBe(false)
        expect(rig.server.heartbeats.at(-1)).toMatchObject({ recording: false, state: "idle" })
    })
})

describe("files and data", () => {
    it("never moves a hard-linked capture file, and deletes files of channels the site does not record", async () => {
        const rig = makeRig()
        rig.reaper.channels.push(5) // Reaper armed a channel the config does not list
        await startByButton(rig)
        const ch01 = (await rig.reaper.takeFiles()).find((f) => f.channel === 1)!.path
        linkSync(ch01, join(rig.config.dataDir, "elsewhere.wav"))
        const ch05 = (await rig.reaper.takeFiles()).find((f) => f.channel === 5)!.path
        await run(rig, 16 * MIN, 60_000)
        expect(rig.uploader.items.filter((i) => i.part === 0).map((i) => i.channel)).toEqual([2, 4])
        expect(existsSync(ch05)).toBe(false)
        expect(existsSync(join(rig.config.dataDir, "elsewhere.wav"))).toBe(true)
    })

    it("recordings the app refused are held by age, removed oldest first only when the disk needs the space", async () => {
        const rig = makeRig()
        rig.server.sessionRefusal = "tenant_not_allowed"
        await startByButton(rig, rq(1))
        await run(rig, MIN)
        rig.clock.advance(10 * MIN)
        await startByButton(rig, rq(2))
        await run(rig, MIN)
        const ids = readdirSync(join(rig.config.dataDir, "recordings")).sort()
        expect(ids).toHaveLength(2)
        expect(rig.agent.state.recordings.map((r) => r.outcome)).toEqual(["abandoned", "abandoned"])
        rig.clock.advance(60 * 24 * 60 * MIN) // two months
        await rig.agent.tick()
        expect(readdirSync(join(rig.config.dataDir, "recordings"))).toHaveLength(2)
        const sc = await rig.agent.runSelfCheck("test")
        expect(sc.items.find((x) => x.name === "disk")?.detail).toMatch(/2 recording\(s\) the app refused/)
        // Disk low: both go, oldest first, each logged with its session key.
        rig.platform.free = 1
        rig.clock.advance(11 * MIN)
        await rig.agent.tick()
        expect(existsSync(join(rig.config.dataDir, "recordings", ids[0]))).toBe(false)
        const keys = rig.agent.state.recordings.map((r) => r.sessionKey)
        const lines = rig.server.logCalls.flatMap((c) => c.lines).concat(rig.agent["d"].log.pending().map((l: { text: string }) => l.text))
        const removed = lines.filter((l) => l.includes("removed refused recording"))
        expect(removed[0]).toContain(keys[0])
        expect(removed[1]).toContain(keys[1])
    })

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
