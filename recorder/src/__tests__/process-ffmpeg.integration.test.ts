// @vitest-environment node
import { spawnSync } from "node:child_process"
import { mkdtempSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { chapterMetadata, clipArgs, gainDbFor, loudnessArgs, masterArgs, mixArgs, parseLoudness, stemArgs } from "../process/ffmpeg"
import { ExecRunner } from "../process/runner"
import { makeWav } from "../process/wav"

/** Real ffmpeg on a generated sine/silence WAV. Skipped when ffmpeg is not on PATH (CI never needs it). */
const have = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0

describe.skipIf(!have)("real ffmpeg", () => {
    it("joins parts with a gap, makes master, mix with chapters at -16 LUFS by one gain, and a clip", async () => {
        const dir = mkdtempSync(join(tmpdir(), "rec-ff-"))
        const sr = 48000
        const tone = (sec: number, amp: number) => {
            const s = new Int16Array(sr * sec)
            for (let i = 0; i < s.length; i++) s[i] = Math.round(Math.sin((2 * Math.PI * 440 * i) / sr) * amp)
            return s
        }
        const p1 = join(dir, "a.wav")
        const p2 = join(dir, "b.wav")
        writeFileSync(p1, makeWav(tone(6, 6000), sr))
        writeFileSync(p2, makeWav(new Int16Array(sr * 4), sr)) // silence
        const run = new ExecRunner()
        const ff = (args: string[]) => run.run("ffmpeg", args, { timeoutMs: 120_000 })

        const segs = [{ file: p1 }, { silenceSec: 2 }, { file: p2 }]
        const stem = join(dir, "stem.flac")
        expect((await ff(stemArgs(segs, sr, stem))).code).toBe(0)
        expect(statSync(stem).size).toBeGreaterThan(100)

        const master = join(dir, "master.flac")
        expect((await ff(masterArgs(segs, segs, sr, master))).code).toBe(0)
        const lu = parseLoudness((await ff(loudnessArgs(master))).stderr)
        expect(lu.lufs).not.toBeNull()

        const meta = join(dir, "meta.txt")
        writeFileSync(meta, chapterMetadata([{ atSec: 0, title: "Tone; A=B" }, { atSec: 6, title: "Rest" }], 12))
        const gain = gainDbFor(lu.lufs, -16)
        const mix = join(dir, "mix.mp3")
        expect((await ff(mixArgs(master, meta, gain, mix))).code).toBe(0)
        const info = (await ff(["-hide_banner", "-i", mix, "-f", "null", "-"])).stderr
        expect(info).toMatch(/Chapter #0:\d/)
        expect(info).toMatch(/128 kb\/s/)
        const after = parseLoudness((await ff(loudnessArgs(mix))).stderr)
        expect(Math.abs(after.lufs! - -16)).toBeLessThan(1.5) // one gain, then MP3 coding

        const clip = join(dir, "clip.mp3")
        expect((await ff(clipArgs(master, 0, 5, gain, clip))).code).toBe(0)
        expect(statSync(clip).size).toBeGreaterThan(100)
    }, 120_000)
})
