// @vitest-environment node
import { existsSync, linkSync, lstatSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { Logger } from "../logger"
import { pairFromDropFile } from "../main"
import { RESTART_AUDIO_FLAG, RestartWatch, controlDir, requestAudioRestart } from "../platform"
import { HttpServerApi, redeemPairingCode, type FetchLike } from "../server-api"
import { FakeClock, makeRig, rq, startRequest, tempDir, testConfig } from "../testing/fakes"
import { FileTokenStore } from "../token-store"
import { isRealDir, moveCaptured } from "../util/files"
import { clockOffset } from "../util/time"

const MIN = 60_000
const TOKEN = "crrec_rcdr-0123456789abcdef.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

/** A directory link: a junction on Windows (no privilege needed), a symlink elsewhere. */
function dirLink(target: string, path: string): void {
    symlinkSync(target, path, "junction")
}

describe("restart-audio control folder", () => {
    it("the supervisor only reads: acts once per new request, never on an old one, and leaves the file in place", () => {
        const data = tempDir()
        requestAudioRestart(data) // older than the supervisor
        const flag = join(controlDir(data), RESTART_AUDIO_FLAG)
        const watch = new RestartWatch(flag)
        expect(watch.poll()).toBe(false)
        requestAudioRestart(data)
        expect(watch.poll()).toBe(true)
        expect(watch.poll()).toBe(false)
        expect(existsSync(flag)).toBe(true)
    })

    it("the service refuses to write when the control folder is a link or junction", () => {
        const data = tempDir()
        const elsewhere = tempDir()
        dirLink(elsewhere, controlDir(data))
        expect(isRealDir(controlDir(data))).toBe(false)
        expect(() => requestAudioRestart(data)).toThrow(/not a plain folder/)
        expect(readdirSync(elsewhere)).toEqual([])
    })
})

describe("capture collection", () => {
    it("a capture folder that is a junction is not touched; an error is logged", async () => {
        const dataDir = tempDir()
        const elsewhere = tempDir()
        dirLink(elsewhere, join(dataDir, "capture"))
        const rig = makeRig({ dataDir })
        rig.reaper.channels.push(5)
        rig.server.requests = [startRequest(rq(1), "crc", rig.clock.now())]
        await rig.agent.tick()
        for (let i = 0; i < 70; i++) {
            rig.clock.advance(15_000)
            rig.reaper.grow()
            await rig.agent.tick()
        }
        expect(rig.uploader.items).toHaveLength(0)
        expect(readdirSync(elsewhere).some((n) => n.startsWith("ch05"))).toBe(true) // nothing deleted either
        const lines = rig.server.logCalls.flatMap((c) => c.lines).concat(rig.agent["d"].log.pending().map((l: { text: string }) => l.text))
        expect(lines.some((l) => l.includes("capture folder is not a plain folder"))).toBe(true)
    })

    it("moved stems get the recordings folder's ACL (secureFile) before they are queued", async () => {
        const rig = makeRig()
        rig.server.requests = [startRequest(rq(1), "crc", rig.clock.now())]
        await rig.agent.tick()
        for (let i = 0; i < 70; i++) {
            rig.clock.advance(15_000)
            rig.reaper.grow()
            await rig.agent.tick()
        }
        const queued = rig.uploader.items.map((i) => i.path)
        expect(queued.length).toBeGreaterThan(0)
        for (const p of queued) expect(rig.platform.secured).toContain(p)
    })

    it("a cross-volume copy reads through a checked handle: a swapped source is skipped, nothing copied", () => {
        const cap = tempDir()
        const rec = tempDir()
        const src = join(cap, "ch01.wav")
        writeFileSync(src, "audio")
        const crossDevice = (a: string) => {
            // Between our lstat and the copy, the console user swaps the file.
            renameSync(a, join(cap, "old.wav"))
            writeFileSync(a, "other")
            throw Object.assign(new Error("EXDEV"), { code: "EXDEV" })
        }
        expect(moveCaptured(src, join(rec, "ch01.wav"), () => true, crossDevice)).toBe("failed")
        expect(existsSync(join(rec, "ch01.wav"))).toBe(false)
    })

    it("a cross-volume copy of an unchanged file works; a hard-linked one is refused", () => {
        const cap = tempDir()
        const rec = tempDir()
        writeFileSync(join(cap, "a.wav"), "audio")
        const exdev = () => {
            throw new Error("EXDEV")
        }
        expect(moveCaptured(join(cap, "a.wav"), join(rec, "a.wav"), () => true, exdev)).toBe("moved")
        expect(readFileSync(join(rec, "a.wav"), "utf8")).toBe("audio")
        expect(existsSync(join(cap, "a.wav"))).toBe(false)
        writeFileSync(join(cap, "b.wav"), "x")
        linkSync(join(cap, "b.wav"), join(cap, "b2.wav"))
        expect(moveCaptured(join(cap, "b.wav"), join(rec, "b.wav"), () => true, exdev)).toBe("not_plain")
    })

    it("when the ACL reset fails, the moved file is replaced by a fresh copy (a new file takes the folder's ACL)", () => {
        const cap = tempDir()
        const rec = tempDir()
        writeFileSync(join(cap, "a.wav"), "audio")
        const ino = lstatSync(join(cap, "a.wav"), { bigint: true }).ino
        expect(moveCaptured(join(cap, "a.wav"), join(rec, "a.wav"), () => false)).toBe("moved")
        expect(readFileSync(join(rec, "a.wav"), "utf8")).toBe("audio")
        expect(lstatSync(join(rec, "a.wav"), { bigint: true }).ino).not.toBe(ino)
    })
})

describe("pairing", () => {
    it("a token file that cannot be read still counts as paired: the dropped code is ignored", async () => {
        const dir = tempDir()
        const store = new FileTokenStore(join(dir, "tok"))
        writeFileSync(join(dir, "tok"), "not-a-token")
        expect(await store.read()).toBeNull()
        writeFileSync(join(dir, "pairing-code.txt"), "ABCDE-FGHJK-LMNPQ-RSTUV")
        let redeemed = false
        const ok = await pairFromDropFile(testConfig(dir), dir, store, new Logger(new FakeClock(0), null), async () => {
            redeemed = true
            return { ok: true, status: 200, data: { token: TOKEN, recorderId: "rcdr-0123456789abcdef" } } as never
        })
        expect(ok).toBe(false)
        expect(redeemed).toBe(false)
        expect(readFileSync(join(dir, "tok"), "utf8")).toBe("not-a-token")
    })
})

describe("app calls", () => {
    it("authenticated calls and pairing refuse redirects", async () => {
        const seen: Array<string | undefined> = []
        const f: FetchLike = async (_url, init) => {
            seen.push(init.redirect)
            return new Response("{}", { status: 200 }) as never
        }
        await new HttpServerApi("https://app.example", () => TOKEN, "1.0.0", f).config()
        await redeemPairingCode("https://app.example", "ABCDE", f)
        expect(seen).toEqual(["error", "error"])
    })
})

describe("server clock offset", () => {
    it("median of the last three heartbeats; one outlier is ignored; clamped to ±10 minutes", () => {
        expect(clockOffset([])).toBeNull()
        expect(clockOffset([30 * MIN])).toEqual({ measured: 30 * MIN, applied: 10 * MIN, beyond: true })
        expect(clockOffset([100, 9 * MIN, 120])?.applied).toBe(120)
        expect(clockOffset([-20 * MIN, -20 * MIN, 0])).toEqual({ measured: -20 * MIN, applied: -10 * MIN, beyond: true })
    })

    it("an agent 30 minutes off corrects by at most 10, warns, and fails the clock self-check", async () => {
        const rig = makeRig()
        rig.server.skewMs = 30 * MIN
        await rig.agent.tick()
        expect(rig.agent.serverNow() - rig.clock.now()).toBe(10 * MIN)
        const sc = await rig.agent.runSelfCheck("test")
        expect(sc.items.find((i) => i.name === "clock")?.ok).toBe(false)
        const lines = rig.server.logCalls.flatMap((c) => c.lines).concat(rig.agent["d"].log.pending().map((l: { text: string }) => l.text))
        expect(lines.some((l) => l.includes("clock warning"))).toBe(true)
    })
})

