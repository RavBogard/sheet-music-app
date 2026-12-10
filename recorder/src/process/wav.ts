import { closeSync, openSync, readSync, statSync } from "node:fs"

/**
 * Reads PCM straight from the per-channel WAV parts Reaper wrote (no ffmpeg):
 * 16/24/32-bit integer or 32-bit float, plain or WAVE_FORMAT_EXTENSIBLE. A header
 * whose data size is 0 or too big (a recording cut short by a crash) is read to
 * the end of the file. Only the first channel of a multichannel file is metered.
 * Level precision is 16 bits (the top bytes of a 24/32-bit sample): -96 dBFS.
 */
export interface WavInfo {
    sampleRate: number
    channels: number
    bytesPerSample: number
    float: boolean
    dataStart: number
    dataBytes: number
    frameBytes: number
    seconds: number
}

export class WavError extends Error {}

export const MIN_CHANNELS = 1
export const MAX_CHANNELS = 64
export const MIN_RATE = 8000
export const MAX_RATE = 384000

export function readWavInfo(path: string): WavInfo {
    const size = statSync(path).size
    const fd = openSync(path, "r")
    try {
        const head = Buffer.alloc(Math.min(size, 4096))
        readSync(fd, head, 0, head.length, 0)
        const tag = head.toString("latin1", 0, 4)
        if ((tag !== "RIFF" && tag !== "RF64") || head.toString("latin1", 8, 12) !== "WAVE") throw new WavError("not a WAV file")
        let pos = 12
        let fmt: { tag: number; channels: number; rate: number; bits: number } | null = null
        while (pos + 8 <= head.length) {
            const id = head.toString("latin1", pos, pos + 4)
            const len = head.readUInt32LE(pos + 4)
            if (id === "fmt " && len >= 16 && pos + 8 + 16 <= head.length) {
                let t = head.readUInt16LE(pos + 8)
                const bits = head.readUInt16LE(pos + 22)
                if (t === 0xfffe && len >= 26 && pos + 8 + 26 <= head.length) t = head.readUInt16LE(pos + 32)
                fmt = { tag: t, channels: head.readUInt16LE(pos + 10), rate: head.readUInt32LE(pos + 12), bits }
            } else if (id === "data") {
                if (!fmt) throw new WavError("data before fmt")
                // Header values are bounded before anything is sized from them.
                const pcm = fmt.tag === 1 && [16, 24, 32].includes(fmt.bits)
                const float = fmt.tag === 3 && fmt.bits === 32
                if (fmt.channels < MIN_CHANNELS || fmt.channels > MAX_CHANNELS || fmt.rate < MIN_RATE || fmt.rate > MAX_RATE || !(pcm || float)) throw new WavError("unsupported WAV format")
                const dataStart = pos + 8
                const available = Math.max(0, size - dataStart)
                const dataBytes = len === 0 || len === 0xffffffff || len > available ? available : len
                const bytesPerSample = fmt.bits / 8
                const frameBytes = bytesPerSample * fmt.channels
                return {
                    sampleRate: fmt.rate,
                    channels: fmt.channels,
                    bytesPerSample,
                    float: fmt.tag === 3,
                    dataStart,
                    dataBytes: dataBytes - (dataBytes % frameBytes),
                    frameBytes,
                    seconds: Math.floor(dataBytes / frameBytes) / fmt.rate,
                }
            }
            pos += 8 + len + (len % 2)
        }
        throw new WavError("no data chunk in the first 4 KB")
    } finally {
        closeSync(fd)
    }
}

export interface FileLevels {
    sampleRate: number
    seconds: number
    /** Per second (the last may be partial): RMS and peak, dBFS, rounded to 0.1. -120 is digital silence. */
    rmsDb: number[]
    peakDb: number[]
    /** Per quarter second: peak amplitude 0..1000. Only when asked. */
    peaks4?: number[]
}

const FLOOR_DB = -120
const toDb = (x: number) => (x <= 1e-6 ? FLOOR_DB : Math.max(FLOOR_DB, Math.round(20 * Math.log10(x) * 10) / 10))

export class Aborted extends Error {}

export interface LevelOptions {
    wantPeaks4?: boolean
    signal?: AbortSignal
}

export function readLevels(path: string, opts: LevelOptions = {}): FileLevels {
    const info = readWavInfo(path)
    const sr = info.sampleRate
    const q = Math.max(1, Math.floor(sr / 4))
    const rmsDb: number[] = []
    const peakDb: number[] = []
    const peaks4: number[] = []
    let sumSq = 0
    let peak = 0
    let inSec = 0
    let q4Peak = 0
    let inQ = 0
    const fd = openSync(path, "r")
    try {
        const chunkFrames = 1 << 16
        const buf = Buffer.alloc(chunkFrames * info.frameBytes)
        let offset = info.dataStart
        let left = info.dataBytes
        while (left > 0) {
            if (opts.signal?.aborted) throw new Aborted("aborted")
            const want = Math.min(buf.length, left)
            const got = readSync(fd, buf, 0, want, offset)
            if (got <= 0) break
            const frames = Math.floor(got / info.frameBytes)
            for (let f = 0; f < frames; f++) {
                const p = f * info.frameBytes
                let v: number
                if (info.float) {
                    const x = buf.readFloatLE(p)
                    v = Number.isNaN(x) ? 0 : Math.min(Math.abs(x), 1000) // NaN is silence; infinities and wild values are capped
                }
                else if (info.bytesPerSample === 2) v = Math.abs(buf.readInt16LE(p)) / 32768
                else v = Math.abs(buf.readInt16LE(p + info.bytesPerSample - 2)) / 32768
                sumSq += v * v
                if (v > peak) peak = v
                if (v > q4Peak) q4Peak = v
                if (++inQ === q) {
                    peaks4.push(Math.min(1000, Math.round(q4Peak * 1000)))
                    q4Peak = 0
                    inQ = 0
                }
                if (++inSec === sr) {
                    rmsDb.push(toDb(Math.sqrt(sumSq / sr)))
                    peakDb.push(toDb(peak))
                    sumSq = 0
                    peak = 0
                    inSec = 0
                }
            }
            offset += frames * info.frameBytes
            left -= frames * info.frameBytes
            if (frames === 0) break
        }
    } finally {
        closeSync(fd)
    }
    if (inSec > 0) {
        rmsDb.push(toDb(Math.sqrt(sumSq / inSec)))
        peakDb.push(toDb(peak))
    }
    if (inQ > 0) peaks4.push(Math.min(1000, Math.round(q4Peak * 1000)))
    return { sampleRate: sr, seconds: info.seconds, rmsDb, peakDb, ...(opts.wantPeaks4 ? { peaks4 } : {}) }
}

/** A mono 16-bit WAV for tests and the optional ffmpeg integration test. */
export function makeWav(samples: Int16Array, sampleRate: number, opts: { declaredDataBytes?: number } = {}): Buffer {
    const data = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
    const h = Buffer.alloc(44)
    h.write("RIFF", 0, "latin1")
    h.writeUInt32LE(36 + data.length, 4)
    h.write("WAVEfmt ", 8, "latin1")
    h.writeUInt32LE(16, 16)
    h.writeUInt16LE(1, 20)
    h.writeUInt16LE(1, 22)
    h.writeUInt32LE(sampleRate, 24)
    h.writeUInt32LE(sampleRate * 2, 28)
    h.writeUInt16LE(2, 32)
    h.writeUInt16LE(16, 34)
    h.write("data", 36, "latin1")
    h.writeUInt32LE(opts.declaredDataBytes ?? data.length, 40)
    return Buffer.concat([h, data])
}
