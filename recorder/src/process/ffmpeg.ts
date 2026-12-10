/**
 * Argument lists for ffmpeg and parsers for what it prints. Every argument is built
 * from numbers and from paths the agent made itself (ids and indices, never a
 * title or other server text). Titles reach ffmpeg only as the CONTENT of a
 * metadata file (`chapterMetadata`), escaped.
 */
export type Segment = { file: string } | { silenceSec: number }

const BASE = ["-hide_banner", "-nostdin", "-nostats", "-loglevel", "error", "-y"] as const
/**
 * How a filter graph reaches ffmpeg. The default is inline (`-filter_complex`); the processor passes a
 * sink that writes the graph to a file (`-filter_complex_script`), so a long service with many parts
 * never nears the Windows command-line limit.
 */
export type FilterSink = (filter: string) => string[]
export const inlineFilter: FilterSink = (f) => ["-filter_complex", f]

const num = (n: number, digits = 3) => {
    if (!Number.isFinite(n)) throw new Error("not a finite number")
    return String(Number(n.toFixed(digits)))
}

interface Chain {
    inputs: string[]
    n: number
    filter: string
    label: string
}

/** Several WAV parts (and silences for gaps) as one continuous mono stream `[label]`. */
function chain(segs: Segment[], start: number, sampleRate: number, label: string): Chain {
    const inputs: string[] = []
    const labels: string[] = []
    segs.forEach((s, i) => {
        if ("file" in s) inputs.push("-i", s.file)
        else inputs.push("-f", "lavfi", "-t", num(s.silenceSec), "-i", `anullsrc=r=${Math.round(sampleRate)}:cl=mono`)
        labels.push(`[${start + i}:a]`)
    })
    return { inputs, n: segs.length, filter: `${labels.join("")}concat=n=${segs.length}:v=0:a=1[${label}]`, label }
}

export function stemArgs(segs: Segment[], sampleRate: number, out: string, fx: FilterSink = inlineFilter): string[] {
    const c = chain(segs, 0, sampleRate, "c")
    return [...BASE, ...c.inputs, ...fx(c.filter), "-map", "[c]", "-c:a", "flac", "-compression_level", "5", out]
}

export function masterArgs(left: Segment[], right: Segment[], sampleRate: number, out: string, fx: FilterSink = inlineFilter): string[] {
    const l = chain(left, 0, sampleRate, "l")
    const r = chain(right, l.n, sampleRate, "r")
    return [...BASE, ...l.inputs, ...r.inputs, ...fx(`${l.filter};${r.filter};[l][r]amerge=inputs=2[m]`), "-map", "[m]", "-c:a", "flac", "-compression_level", "5", out]
}

/** Vocal and lectern channels mixed to 16 kHz mono for the transcript step. */
export function transcriptInputArgs(chans: Segment[][], sampleRate: number, out: string, fx: FilterSink = inlineFilter): string[] {
    const chains: Chain[] = []
    let at = 0
    chans.forEach((segs, i) => {
        const c = chain(segs, at, sampleRate, `c${i}`)
        chains.push(c)
        at += c.n
    })
    const n = chains.length
    const mix = n === 1 ? `[${chains[0].label}]anull[o]` : `${chains.map((c) => `[${c.label}]`).join("")}amix=inputs=${n}:duration=longest,volume=${n}[o]`
    return [...BASE, ...chains.flatMap((c) => c.inputs), ...fx(`${chains.map((c) => c.filter).join(";")};${mix}`), "-map", "[o]", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", out]
}

export function loudnessArgs(file: string): string[] {
    return ["-hide_banner", "-nostdin", "-nostats", "-i", file, "-af", "ebur128=peak=true", "-f", "null", "-"]
}

export interface Loudness {
    lufs: number | null
    truePeakDb: number | null
}

/** Reads the `Summary:` block ebur128 prints at the end (integrated loudness and true peak). */
export function parseLoudness(stderr: string): Loudness {
    const at = stderr.lastIndexOf("Summary:")
    const s = at >= 0 ? stderr.slice(at) : ""
    const pick = (re: RegExp): number | null => {
        const m = re.exec(s)
        if (!m) return null
        const v = Number(m[1])
        return Number.isFinite(v) ? v : null
    }
    return { lufs: pick(/\bI:\s+(-?[\d.]+|-inf)\s+LUFS/), truePeakDb: pick(/\bPeak:\s+(-?[\d.]+|-inf)\s+dBFS/) }
}

export const MAX_MIX_GAIN_DB = 20
/** The mix is kept at least this far under full scale (true peak, dBTP) by its one gain. */
export const TRUE_PEAK_CEILING_DB = -1

export interface MixGain {
    gainDb: number
    /** Why the gain is lower (or higher) than the loudness target alone asks, or null. */
    limitedBy: "peak" | "range" | null
}

/**
 * The one linear gain for the mix: min(target - integrated, ceiling - truePeak), clamped to
 * +-maxDb. Never a compressor, limiter or loudnorm; a quiet recording with a high peak simply
 * ends up quieter than the target.
 */
export function mixGainFor(measuredLufs: number | null, truePeakDb: number | null, targetLufs: number, maxDb = MAX_MIX_GAIN_DB): MixGain {
    if (measuredLufs === null) return { gainDb: 0, limitedBy: null }
    let gain = targetLufs - measuredLufs
    if (!Number.isFinite(gain)) return { gainDb: 0, limitedBy: null }
    let limitedBy: MixGain["limitedBy"] = null
    if (truePeakDb !== null && TRUE_PEAK_CEILING_DB - truePeakDb < gain) {
        gain = TRUE_PEAK_CEILING_DB - truePeakDb
        limitedBy = "peak"
    }
    if (gain > maxDb || gain < -maxDb) {
        gain = Math.max(-maxDb, Math.min(maxDb, gain))
        limitedBy = "range"
    }
    return { gainDb: Math.round(gain * 100) / 100, limitedBy }
}

/** The gain that takes `measured` LUFS to `target` (peak and range limits when given). */
export function gainDbFor(measuredLufs: number | null, targetLufs: number, truePeakDb: number | null = null, maxDb = MAX_MIX_GAIN_DB): number {
    return mixGainFor(measuredLufs, truePeakDb, targetLufs, maxDb).gainDb
}

const MP3 = ["-c:a", "libmp3lame", "-b:a", "128k"] as const

export function mixArgs(master: string, metadataFile: string, gainDb: number, out: string): string[] {
    return [...BASE, "-i", master, "-i", metadataFile, "-map", "0:a", "-map_metadata", "1", "-map_chapters", "1", "-af", `volume=${num(gainDb, 2)}dB`, ...MP3, "-id3v2_version", "3", out]
}

export const FADE_SEC = 0.4

export function clipArgs(master: string, startSec: number, durSec: number, gainDb: number, out: string): string[] {
    const fade = Math.min(FADE_SEC, durSec / 2)
    const af = `volume=${num(gainDb, 2)}dB,afade=t=in:st=0:d=${num(fade)},afade=t=out:st=${num(Math.max(0, durSec - fade))}:d=${num(fade)}`
    return [...BASE, "-ss", num(startSec), "-t", num(durSec), "-i", master, "-af", af, ...MP3, out]
}

function esc(s: string): string {
    return s.replace(/[\\=;#\r\n]/g, (c) => (c === "\n" || c === "\r" ? " " : `\\${c}`))
}

/** FFMETADATA1 chapters (ID3 CHAP frames in the MP3). Titles are escaped; they are file content, never arguments. */
export function chapterMetadata(chapters: Array<{ atSec: number; title: string }>, durationSec: number): string {
    const lines = [";FFMETADATA1"]
    chapters.forEach((c, i) => {
        const start = Math.max(0, Math.round(c.atSec * 1000))
        const next = i + 1 < chapters.length ? chapters[i + 1].atSec : durationSec
        const end = Math.max(start + 1, Math.round(next * 1000))
        lines.push("[CHAPTER]", "TIMEBASE=1/1000", `START=${start}`, `END=${end}`, `title=${esc(c.title)}`)
    })
    return lines.join("\n") + "\n"
}

/** whisper.cpp: JSON next to `outBase` (`outBase.json`). */
export function whisperArgs(model: string, input: string, outBase: string, language: string): string[] {
    return ["-m", model, "-f", input, "-oj", "-of", outBase, "-l", language, "-np"]
}
