// @vitest-environment node
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { KEEP_AFTER_CONFIRM_MS, pruneUploads } from "../disk-guard"
import { Logger } from "../logger"
import { FakeClock, FakeServer, FakeTransport, tempDir } from "../testing/fakes"
import { mayUploadNow } from "../upload-policy"
import { CHUNK_BYTES, Uploader, allowedSessionUri, type UploaderDeps } from "../uploader"
import { crc32cBase64 } from "../util/crc32c"
import { digestFile } from "../util/files"

const SID = "srec-0123456789abcdef0123"

function rig(dir = tempDir(), over: Partial<UploaderDeps> = {}) {
    const clock = new FakeClock(Date.parse("2026-12-12T06:00:00Z"))
    const server = new FakeServer()
    const transport = new FakeTransport()
    const deps: UploaderDeps = {
        clock,
        api: server,
        transport,
        log: new Logger(clock, null),
        queuePath: join(dir, "uploads.json"),
        sessionIdFor: () => SID,
        mayUpload: () => true,
        shouldPause: () => false,
        ...over,
    }
    return { dir, clock, server, transport, deps, up: new Uploader(deps) }
}

function wav(dir: string, bytes: number, name = "ch01.wav"): string {
    const p = join(dir, name)
    const b = Buffer.alloc(bytes)
    for (let i = 0; i < bytes; i++) b[i] = (i * 7) & 0xff
    writeFileSync(p, b)
    return p
}

describe("uploader", () => {
    it("crc32c matches the Castagnoli check value", () => {
        // CRC32C("123456789") = 0xE3069283
        expect(Buffer.from(crc32cBase64(Buffer.from("123456789")), "base64").readUInt32BE(0)).toBe(0xe3069283)
    })

    it("sends size, sha256 and crc32c, uploads in chunks, confirms, and keeps the file", async () => {
        const r = rig()
        const path = wav(r.dir, CHUNK_BYTES * 2 + 1000)
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path })
        await r.up.runOnce()
        const d = await digestFile(path)
        expect(r.server.uploadSessions[0]).toMatchObject({ tenant: "crc", serviceRecordingId: SID, kind: "stem", channel: 1, part: 0, ext: "wav", size: d.size, sha256: d.sha256, crc32c: d.crc32c })
        expect(r.transport.puts).toBe(3)
        expect(r.server.completes).toHaveLength(1)
        expect(r.up.items[0].state).toBe("confirmed")
        expect(existsSync(path)).toBe(true)
    })

    it("resumes from what the store has after a restart", async () => {
        const r = rig()
        const path = wav(r.dir, CHUNK_BYTES * 3)
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 2, part: 1, ext: "wav", path })
        let chunks = 0
        r.deps.shouldPause = () => chunks++ >= 1 // the "power cut" after one chunk
        await r.up.runOnce()
        expect(r.up.items[0].state).toBe("waiting")
        expect(r.up.items[0].sessionUri).toBeTruthy()

        const again = new Uploader({ ...r.deps, shouldPause: () => false }) // reads the queue from disk
        await again.runOnce()
        expect(again.items[0].state).toBe("confirmed")
        expect(r.server.uploadSessions).toHaveLength(1) // the same session, resumed
        expect(r.transport.puts).toBe(3) // each chunk sent once
    })

    it("backs off on a failed chunk and tries again later", async () => {
        const r = rig()
        const path = wav(r.dir, 1000)
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path })
        r.transport.failNextPut = true
        await r.up.runOnce()
        expect(r.up.items[0]).toMatchObject({ state: "waiting", attempts: 1 })
        await r.up.runOnce()
        expect(r.up.items[0].state).toBe("waiting") // still backing off
        r.clock.advance(31_000)
        await r.up.runOnce()
        expect(r.up.items[0].state).toBe("confirmed")
    })

    it("starts again when the app says the stored object did not match", async () => {
        const r = rig()
        const path = wav(r.dir, 1000)
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path })
        let first = true
        r.server.completeAnswer = (b) => (first ? ((first = false), { ok: false, status: 422, code: "upload_mismatch", retryable: false }) : { ok: true, status: 200, data: { ok: true as const, object: `${b.tenant}/x` } })
        await r.up.runOnce()
        expect(r.up.items[0]).toMatchObject({ state: "waiting", sessionUri: undefined })
        r.clock.advance(60_000)
        await r.up.runOnce()
        expect(r.up.items[0].state).toBe("confirmed")
        expect(r.server.uploadSessions).toHaveLength(2)
    })

    it("treats already_exists as stored and asks the app to confirm", async () => {
        const r = rig()
        const path = wav(r.dir, 1000)
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path })
        r.server.uploadSessionAnswer = () => ({ ok: false, status: 409, code: "already_exists", retryable: false })
        await r.up.runOnce()
        expect(r.transport.puts).toBe(0)
        expect(r.up.items[0].state).toBe("confirmed")
    })

    it("waits for the session id, and for the upload window", async () => {
        let sid: string | null = null
        let allowed = false
        const r = rig(undefined, { sessionIdFor: () => sid, mayUpload: () => allowed })
        r.up.enqueue({ localId: "r1", tenant: "crc", kind: "stem", channel: 1, part: 0, ext: "wav", path: wav(r.dir, 10) })
        await r.up.runOnce()
        sid = SID
        await r.up.runOnce()
        expect(r.server.uploadSessions).toHaveLength(0)
        allowed = true
        await r.up.runOnce()
        expect(r.up.items[0].state).toBe("confirmed")
    })

    it("only sends audio to Cloud Storage session links", () => {
        expect(allowedSessionUri("https://storage.googleapis.com/upload/storage/v1/b/x/o?upload_id=1")).toBe(true)
        expect(allowedSessionUri("https://evil.example/upload")).toBe(false)
        expect(allowedSessionUri("http://storage.googleapis.com/x")).toBe(false)
    })
})

describe("upload windows", () => {
    const base = { recording: false, nextRecordingAt: null, timeZone: "America/Chicago", window: { fromHour: 23, toHour: 7 }, stemsAnytime: false }
    const chicago = (h: number) => Date.parse(`2026-12-12T${String((h + 6) % 24).padStart(2, "0")}:00:00Z`)
    it("stems only at night, never while recording or in the 30 minutes before", () => {
        expect(mayUploadNow("stem", chicago(2), base)).toBe(true)
        expect(mayUploadNow("stem", chicago(14), base)).toBe(false)
        expect(mayUploadNow("mix", chicago(14), base)).toBe(true)
        expect(mayUploadNow("stem", chicago(2), { ...base, recording: true })).toBe(false)
        expect(mayUploadNow("mix", chicago(2), { ...base, nextRecordingAt: chicago(2) + 20 * 60_000 })).toBe(false)
    })
})

describe("disk guard", () => {
    it("deletes a file only after the app confirmed it AND four weeks passed", () => {
        const dir = tempDir()
        const now = Date.parse("2027-01-30T00:00:00Z")
        const mk = (name: string, state: "confirmed" | "waiting", confirmedAt?: number) => ({
            id: name,
            localId: "r1",
            tenant: "crc",
            kind: "stem" as const,
            ext: "wav",
            path: wav(dir, 10, name),
            state,
            attempts: 0,
            nextAttemptAt: 0,
            ...(confirmedAt !== undefined ? { confirmedAt } : {}),
        })
        const items = [mk("old.wav", "confirmed", now - KEEP_AFTER_CONFIRM_MS), mk("recent.wav", "confirmed", now - KEEP_AFTER_CONFIRM_MS + 1000), mk("unsent.wav", "waiting")]
        const res = pruneUploads(items, now + 100 * 86_400_000 * 0, () => null)
        expect(res.files).toBe(1)
        expect(existsSync(join(dir, "old.wav"))).toBe(false)
        expect(existsSync(join(dir, "recent.wav"))).toBe(true)
        expect(existsSync(join(dir, "unsent.wav"))).toBe(true)
        expect(items.map((i) => i.state)).toEqual(["pruned", "confirmed", "waiting"])
    })
})
