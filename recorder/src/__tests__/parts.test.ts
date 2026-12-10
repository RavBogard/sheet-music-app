// @vitest-environment node
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { ConfigError, expandEnv, parseConfig } from "../config"
import { decodeOsc, encodeOsc } from "../osc"
import { channelOfFile, scanTake } from "../reaper"
import { linkSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs"
import { parseToday } from "../schedule"
import { runSelfCheck } from "../self-check"
import { FakePlatform, FakeReaper, tempDir, testConfig } from "../testing/fakes"
import { FakeSoundSource, UnavailableSoundSource } from "../sound"
import { FileWatchdog } from "../watchdog"

describe("osc", () => {
    it("round-trips a message and refuses addresses that are not plain paths", () => {
        const m = decodeOsc(encodeOsc("/action/1013", [{ type: "i", value: 1 }, { type: "s", value: "x" }]))
        expect(m).toEqual([{ address: "/action/1013", args: [1, "x"] }])
        expect(() => encodeOsc("/track/1 name")).toThrow()
        expect(() => encodeOsc("relative")).toThrow()
    })
})

describe("reaper files", () => {
    it("knows a channel only from our own track names", () => {
        expect(channelOfFile("ch07-take3.wav")).toBe(7)
        expect(channelOfFile("CH12_0001.WAV")).toBe(12)
        expect(channelOfFile("ch123.wav")).toBeNull()
        expect(channelOfFile("Lectern.wav")).toBeNull()
    })
})

describe("capture scan", () => {
    it("takes only plain files: no symlinks, no hard-linked files", () => {
        const dir = tempDir()
        const outside = tempDir()
        writeFileSync(join(dir, "ch01-take1.wav"), "a")
        writeFileSync(join(outside, "secret.wav"), "s")
        linkSync(join(outside, "secret.wav"), join(dir, "ch02-take1.wav"))
        let symlinked = true
        try {
            symlinkSync(join(outside, "secret.wav"), join(dir, "ch03-take1.wav"))
        } catch {
            symlinked = false // Windows without the symlink privilege; CI (Linux) covers it
        }
        mkdirSync(join(dir, "ch04-take1.wav"))
        const got = scanTake(dir, 0).map((f) => f.channel)
        expect(got).toEqual([1])
        if (symlinked) expect(got).not.toContain(3)
    })
})

describe("schedule", () => {
    it("keeps entries with a start time; drops malformed ones; ids are checked", () => {
        const s = parseToday("crc", {
            services: [
                { setlistId: "abc", name: "Shabbat", eventDate: "2026-12-12", startsAt: "2026-12-12T16:30:00Z", serviceType: "shabbat_morning" },
                { setlistId: "def", name: "No time", eventDate: "2026-12-12" },
                { setlistId: "../x", name: "Odd id", eventDate: "2026-12-13", startsAt: "2026-12-13T16:30:00Z", serviceType: "a b" },
            ],
        })
        expect(s).toHaveLength(2)
        expect(s[0]).toMatchObject({ tenant: "crc", setlistId: "abc", serviceType: "shabbat_morning", startsAt: Date.parse("2026-12-12T16:30:00Z") })
        expect(s[1].setlistId).toBeUndefined()
        expect(s[1].serviceType).toBeUndefined()
        expect(parseToday("crc", { error: "not_found" })).toEqual([])
    })
})

describe("config", () => {
    it("validates the local file and fills defaults", () => {
        const c = testConfig(tempDir())
        expect(c.trigger).toBe("both")
        expect(c.sound.sampleRate).toBe(48000)
        expect(() => parseConfig({ ...c, serverUrl: "http://app.example" })).toThrow(ConfigError)
        expect(() => parseConfig({ ...c, trigger: "always" })).toThrow(ConfigError)
        expect(() => parseConfig({ ...c, channels: [{ number: 9, name: "x" }] })).toThrow(ConfigError)
    })
    it("expands %VARS% in path fields", () => {
        expect(expandEnv("%ProgramData%\\CR", { PROGRAMDATA: "/pd" })).toBe("/pd\\CR")
        expect(() => expandEnv("%Nope%", {})).toThrow(ConfigError)
    })
})

describe("self-check", () => {
    const deps = (over = {}) => {
        const dir = tempDir()
        const config = testConfig(dir)
        return {
            config,
            sound: new FakeSoundSource("Fake 4", 4, 0.1),
            reaper: new FakeReaper(join(dir, "cap"), [1, 2, 3, 4]),
            platform: new FakePlatform(),
            clockOffsetMs: 120,
            recording: false,
            ...over,
        }
    }
    it("passes on a healthy machine", async () => {
        const r = await runSelfCheck(deps())
        expect(r.ok).toBe(true)
    })
    it("flags each fault by name", async () => {
        const sound = new FakeSoundSource("Fake 2", 2, 0)
        const platform = new FakePlatform()
        platform.free = 1e9
        platform.mains = false
        const reaper = new FakeReaper(join(tempDir(), "cap"), [1])
        reaper.alive = false
        const r = await runSelfCheck(deps({ sound, platform, reaper, clockOffsetMs: 2500 }))
        expect(r.items.filter((i) => !i.ok).map((i) => i.name)).toEqual(["sound_device", "test_capture", "reaper", "disk", "clock", "power"])
    })
    it("digital silence on a channel that should carry signal fails the capture item", async () => {
        const sound = new FakeSoundSource("Fake 4", 4, 0.1)
        sound.peaks[0] = 0 // channel 1 is marked expectSignal
        const r = await runSelfCheck(deps({ sound }))
        expect(r.items.find((i) => i.name === "test_capture")).toMatchObject({ ok: false, detail: expect.stringContaining("ch1") })
    })
    it("the hardware stub says so instead of guessing", async () => {
        const r = await runSelfCheck(deps({ sound: new UnavailableSoundSource() }))
        expect(r.items.find((i) => i.name === "sound_device")).toMatchObject({ ok: false, detail: "not implemented on this machine" })
    })
})

describe("watchdog", () => {
    it("restarts only after two failed checks in a row", () => {
        const w = new FileWatchdog([1, 2])
        const f = (a: number, b: number) => [
            { channel: 1, path: "a", size: a },
            { channel: 2, path: "b", size: b },
        ]
        expect(w.check(f(10, 10)).result).toBe("ok")
        expect(w.check(f(20, 10)).result).toBe("fail")
        expect(w.check(f(30, 20)).result).toBe("ok")
        expect(w.check(f(40, 20)).result).toBe("fail")
        expect(w.check(f(50, 20))).toEqual({ result: "restart", stalled: [2] })
    })
})
