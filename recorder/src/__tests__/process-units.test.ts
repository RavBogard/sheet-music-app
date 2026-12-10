// @vitest-environment node
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { parseBrief, parseCues } from "../process/brief"
import { chapterMetadata, clipArgs, gainDbFor, masterArgs, mixArgs, parseLoudness, stemArgs } from "../process/ffmpeg"
import { cleanTitle, skeleton, titleScore } from "../process/textmatch"
import { parseWhisperJson } from "../process/transcript"
import { makeWav, readLevels, readWavInfo } from "../process/wav"
import { parseConfig } from "../config"

describe("title match (port of textmatch.py)", () => {
    it("cleans file noise out of a title", () => {
        expect(cleanTitle("L'Cha Dodi Dmin .pdf")).toBe("lcha dodi")
        expect(cleanTitle("Shema (major).pdf")).toBe("shema")
    })
    it("lines Hebrew script up with its transliteration by consonant skeleton", () => {
        expect(skeleton("לכה דודי")).toBe(skeleton("L'cha Dodi"))
        expect(titleScore("L'Cha Dodi", "לכה דודי לקראת כלה")).toBeGreaterThan(0.85)
    })
    it("scores a clear title high and unrelated text near zero", () => {
        expect(titleScore("Adon Olam", "and then we sang adon olam together")).toBeGreaterThan(0.85)
        expect(titleScore("Adon Olam", "welcome everyone please turn to page twenty four")).toBeLessThan(0.6)
        expect(titleScore("Adon Olam", "")).toBe(0)
    })
})

describe("brief and cues are untrusted", () => {
    it("keeps only well-formed rows, caps sizes and drops control characters", () => {
        const rows = Array.from({ length: 300 }, (_, i) => ({ trackId: `t${i}`, title: `Song ${i}`, type: "song" }))
        const b = parseBrief({
            v: 1,
            serviceType: "shabbat_morning",
            speaker: "Rabbi\nX",
            rows: [{ trackId: "../bad path", title: "x", type: "song" }, { trackId: "ok", title: "A\u0000B", type: "weird", songId: "s 1" }, ...rows],
            cues: [{ atMs: 1, title: "x" }, { atMs: "no" }, { atMs: 1_800_000_000_000, title: "Barchu", kind: "prayer" }],
            channels: [{ number: 99, name: "x" }, { number: 3, name: "Vocal" }],
        })!
        expect(b.rows.length).toBe(199) // the first 200 are looked at, one of them was bad
        expect(b.rows[0]).toEqual({ trackId: "ok", title: "A B", type: "other" })
        expect(b.speaker).toBe("Rabbi X")
        expect(b.cues).toEqual([{ atMs: 1, title: "x", kind: "other" }, { atMs: 1_800_000_000_000, title: "Barchu", kind: "prayer" }])
        expect(b.channels).toEqual([{ number: 3, name: "Vocal" }])
    })
    it("rejects the wrong version or shape", () => {
        expect(parseBrief(null)).toBeNull()
        expect(parseBrief({ v: 2, rows: [] })).toBeNull()
        expect(parseBrief({ v: 1 })).toBeNull()
        expect(parseCues("nope")).toEqual([])
    })
})

describe("ffmpeg arguments", () => {
    const segs = [{ file: "/d/p001/ch01.wav" }, { silenceSec: 12.5 }, { file: "/d/p002/ch01.wav" }]
    it("builds argument arrays from paths and numbers only", () => {
        const all = [stemArgs(segs, 48000, "/o.flac"), masterArgs(segs, segs, 48000, "/m.flac"), mixArgs("/m.flac", "/meta.txt", 7.25, "/mix.mp3"), clipArgs("/m.flac", 10.5, 60, 7.25, "/c.mp3")]
        for (const a of all) expect(a.every((x) => typeof x === "string")).toBe(true)
        expect(stemArgs(segs, 48000, "/o.flac").join(" ")).toContain("anullsrc=r=48000:cl=mono")
    })
    it("the mix is 128k constant rate with one linear gain and chapters, never a compressor or loudnorm", () => {
        const a = mixArgs("/m.flac", "/meta.txt", 7.25, "/mix.mp3").join(" ")
        expect(a).toContain("-b:a 128k")
        expect(a).toContain("volume=7.25dB")
        expect(a).toContain("-map_chapters 1")
        expect(a).not.toMatch(/loudnorm|acompressor|alimiter|dynaudnorm|compand/)
        const c = clipArgs("/m.flac", 10.5, 60, 7.25, "/c.mp3").join(" ")
        expect(c).toContain("afade=t=in:st=0:d=0.4")
        expect(c).toContain("afade=t=out:st=59.6:d=0.4")
        expect(c).not.toMatch(/loudnorm|acompressor|alimiter/)
    })
    it("reads the ebur128 summary and works out one gain", () => {
        const err = "[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:         -23.4 LUFS\n    Threshold: -33.4 LUFS\n\n  True peak:\n    Peak:       -3.1 dBFS\n"
        expect(parseLoudness(err)).toEqual({ lufs: -23.4, truePeakDb: -3.1 })
        expect(parseLoudness("nothing")).toEqual({ lufs: null, truePeakDb: null })
        expect(gainDbFor(-23.4, -16)).toBe(7.4)
        expect(gainDbFor(null, -16)).toBe(0)
    })
    it("escapes titles inside the chapter metadata file", () => {
        const m = chapterMetadata([{ atSec: 0, title: "A=B;C#D\\E\nF" }, { atSec: 30.5, title: "Two" }], 100)
        expect(m).toContain("title=A\\=B\\;C\\#D\\\\E F")
        expect(m).toContain("START=30500\nEND=100000")
    })
})

describe("wav levels", () => {
    const dir = mkdtempSync(join(tmpdir(), "wav-"))
    it("measures RMS and peak per second", () => {
        const sr = 8000
        const s = new Int16Array(sr * 3)
        for (let i = 0; i < sr; i++) s[sr + i] = i % 2 ? 3277 : -3277 // second 1: about -20 dBFS
        const p = join(dir, "a.wav")
        writeFileSync(p, makeWav(s, sr))
        const lv = readLevels(p, { wantPeaks4: true })
        expect(lv.rmsDb).toEqual([-120, -20, -120])
        expect(lv.peakDb[1]).toBeCloseTo(-20, 0)
        expect(lv.peaks4!.length).toBe(12)
        expect(lv.peaks4![4]).toBe(100)
    })
    it("reads a file whose header size is wrong (a crash) to the end", () => {
        const p = join(dir, "b.wav")
        writeFileSync(p, makeWav(new Int16Array(8000 * 2), 8000, { declaredDataBytes: 0xffffffff }))
        expect(readWavInfo(p).seconds).toBe(2)
    })
})

describe("whisper output and config", () => {
    it("parses whisper.cpp json", () => {
        expect(parseWhisperJson(JSON.stringify({ transcription: [{ offsets: { from: 1000, to: 2500 }, text: " hello " }, { text: "no offsets" }] }))).toEqual([{ startSec: 1, endSec: 2.5, text: "hello" }])
    })
    const base = { serverUrl: "https://app.example", siteName: "x", timeZone: "America/Chicago", sound: { device: "d", channelCount: 8 }, reaper: { captureDir: "/c", exePath: "r", projectPath: "p" }, dataDir: "/data" }
    it("is off unless a process section is given, and needs absolute binary paths", () => {
        expect(parseConfig(base).process).toBeNull()
        const on = parseConfig({ ...base, process: { ffmpegPath: "/opt/ffmpeg", boardMix: [7, 8], lecternChannels: [1] } }).process!
        expect(on).toMatchObject({ silenceDb: -60, liveMin: 0.7, teachingMinSec: 240, shortTeachingMinSec: 45, targetLufs: -16, boardMix: [7, 8], transcript: { engine: "none" } })
        expect(() => parseConfig({ ...base, process: { ffmpegPath: "ffmpeg" } })).toThrow(/absolute/)
        expect(() => parseConfig({ ...base, process: { ffmpegPath: "/opt/ffmpeg", boardMix: [3, 3] } })).toThrow()
        expect(() => parseConfig({ ...base, process: { ffmpegPath: "/opt/ffmpeg", transcript: { engine: "whisper", binary: "/w", model: "m.bin" } } })).toThrow(/absolute/)
    })
})
