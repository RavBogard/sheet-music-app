import { readFileSync } from "node:fs"
import { posix, win32, join } from "node:path"

/**
 * The site's own settings, in a local file an admin edits on the machine
 * (`%ProgramData%\CentralReform\Recorder\recorder.json`). Tenants are not
 * here: they come from the server on every config poll.
 */

export type Trigger = "schedule" | "button" | "both"

export interface ChannelConfig {
    /** 1-based input number on the sound device. */
    number: number
    /** Shown in the app; also the Reaper track is named `chNN` (never this). */
    name: string
    /** Kept as a stem upload. */
    kept: boolean
    /** A channel that should carry signal during the self-check (e.g. a lectern mic). */
    expectSignal: boolean
}

export interface LocalConfig {
    /** e.g. https://centralreform.live — every device call goes here. */
    serverUrl: string
    siteName: string
    /** The site's time zone, e.g. America/Chicago. */
    timeZone: string
    sound: {
        /** The device name Reaper records from (e.g. "DVS Receive 1-32"). */
        device: string
        channelCount: number
        sampleRate: number
        /** Bytes per sample (24-bit WAV = 3). */
        bytesPerSample: number
    }
    channels: ChannelConfig[]
    trigger: Trigger
    reaper: {
        /** Reaper's OSC listen port on 127.0.0.1. */
        oscSendPort: number
        /** Our OSC listen port on 127.0.0.1 (Reaper's feedback). */
        oscListenPort: number
        /** Folder the service project records into (the agent moves finished files out of it). */
        captureDir: string
        /** reaper.exe, for the audio supervisor in the `recorder` user's session. */
        exePath: string
        /** The service project (.rpp) the supervisor opens. */
        projectPath: string
    }
    /** Where recordings, the queue and state live. */
    dataDir: string
    /** Stems upload only in this local-hour window [from, to), unless `stemsAnytime`. */
    stemUploadWindow: { fromHour: number; toHour: number }
    stemsAnytime: boolean
    autoUpdate: boolean
    /** After-the-service processing (ffmpeg, analysis, encodes). null: not set up on this machine, nothing is processed. */
    process: ProcessConfig | null
}

export interface ProcessConfig {
    /** Absolute path of ffmpeg. Spawned with an argument array, never through a shell. */
    ffmpegPath: string
    /** A channel whose loudest sample over the whole service is below this (dBFS) is dropped. */
    silenceDb: number
    /** A channel counts as active in a second when its RMS is at or above this (dBFS). */
    activeDb: number
    /** Channel numbers: the band, the vocal mics, the lectern/rabbi mic. Band defaults to every channel not listed elsewhere. */
    bandChannels: number[]
    vocalChannels: number[]
    lecternChannels: number[]
    /** The board's stereo mix pair [left, right]; null: no master, mix or clips (see README). */
    boardMix: [number, number] | null
    /** Items at or above this confidence are `live`, the others `held`. */
    liveMin: number
    /** Lectern speech of at least this many seconds, band quiet, outside a prayer cue, is a main teaching. */
    teachingMinSec: number
    /** From this many seconds up to teachingMinSec: a short teaching. */
    shortTeachingMinSec: number
    targetLufs: number
    /** The mix gain is clamped to +- this many dB (it is also held 1 dB under full scale by the true peak). */
    maxMixGainDb: number
    /** Finding the parts runs in a worker and is cut off after this long (ms). */
    analysisTimeoutMs: number
    /** Free space that must remain before a step starts. */
    minFreeBytes: number
    /** A step that keeps failing is given up after this many tries (waits back off 5 min, doubling). */
    maxAttempts: number
    transcript: { engine: "none" } | { engine: "whisper"; binary: string; model: string; language: string }
}

export const PROCESS_DEFAULTS = {
    silenceDb: -60,
    activeDb: -50,
    liveMin: 0.7,
    teachingMinSec: 240,
    shortTeachingMinSec: 45,
    targetLufs: -16,
    maxMixGainDb: 20,
    analysisTimeoutMs: 20 * 60_000,
    minFreeBytes: 5e9,
    maxAttempts: 5,
}

export const DEFAULTS = {
    trigger: "both" as Trigger,
    sampleRate: 48000,
    bytesPerSample: 3,
    oscSendPort: 8000,
    oscListenPort: 9000,
    stemUploadWindow: { fromHour: 23, toHour: 7 },
}

export class ConfigError extends Error {}

/** `%Name%` → that environment variable (local, admin-owned config only). Unknown names are an error. */
export function expandEnv(s: string, env: NodeJS.ProcessEnv = process.env): string {
    return s.replace(/%([A-Za-z_][A-Za-z0-9_()]*)%/g, (_m, name: string) => {
        const key = Object.keys(env).find((k) => k.toLowerCase() === name.toLowerCase())
        const v = key ? env[key] : undefined
        if (v === undefined) throw new ConfigError(`%${name}% is not set`)
        return v
    })
}

const path = (v: unknown, field: string) => expandEnv(str(v, field))

function str(v: unknown, field: string, max = 300): string {
    if (typeof v !== "string" || !v.trim() || v.length > max) throw new ConfigError(`${field} must be a non-empty string`)
    return v.trim()
}

function int(v: unknown, field: string, min: number, max: number): number {
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new ConfigError(`${field} must be a whole number ${min}–${max}`)
    return v
}

/** Validates a parsed config file. Throws ConfigError naming the first bad field. */
export function parseConfig(raw: unknown, allowLocalHttp = process.env.CR_RECORDER_TEST_ALLOW_HTTP === "1"): LocalConfig {
    if (!raw || typeof raw !== "object") throw new ConfigError("config must be a JSON object")
    const r = raw as Record<string, any>
    const serverUrl = str(r.serverUrl, "serverUrl")
    let u: URL
    try {
        u = new URL(serverUrl)
    } catch {
        throw new ConfigError("serverUrl must be a URL")
    }
    const local = u.hostname === "localhost" || u.hostname === "127.0.0.1"
    if (u.protocol !== "https:" && !(allowLocalHttp && local && u.protocol === "http:")) throw new ConfigError("serverUrl must be https")
    const timeZone = str(r.timeZone, "timeZone", 64)
    try {
        new Intl.DateTimeFormat("en", { timeZone })
    } catch {
        throw new ConfigError("timeZone is not a known time zone")
    }
    const s = r.sound ?? {}
    const channelCount = int(s.channelCount, "sound.channelCount", 1, 64)
    const sound = {
        device: str(s.device, "sound.device", 120),
        channelCount,
        sampleRate: s.sampleRate === undefined ? DEFAULTS.sampleRate : int(s.sampleRate, "sound.sampleRate", 8000, 192000),
        bytesPerSample: s.bytesPerSample === undefined ? DEFAULTS.bytesPerSample : int(s.bytesPerSample, "sound.bytesPerSample", 2, 4),
    }
    const rawChannels: unknown[] = Array.isArray(r.channels) ? r.channels : []
    const channels: ChannelConfig[] = rawChannels.length
        ? rawChannels.map((c, i) => {
              const o = (c ?? {}) as Record<string, unknown>
              return {
                  number: int(o.number, `channels[${i}].number`, 1, channelCount),
                  name: str(o.name, `channels[${i}].name`, 40),
                  kept: o.kept !== false,
                  expectSignal: o.expectSignal === true,
              }
          })
        : Array.from({ length: channelCount }, (_, i) => ({ number: i + 1, name: `Ch ${i + 1}`, kept: true, expectSignal: false }))
    if (new Set(channels.map((c) => c.number)).size !== channels.length) throw new ConfigError("channels repeat a number")
    const trigger = r.trigger === undefined ? DEFAULTS.trigger : r.trigger
    if (trigger !== "schedule" && trigger !== "button" && trigger !== "both") throw new ConfigError("trigger must be schedule, button or both")
    const rp = r.reaper ?? {}
    const w = r.stemUploadWindow ?? DEFAULTS.stemUploadWindow
    return {
        serverUrl: serverUrl.replace(/\/+$/, ""),
        siteName: str(r.siteName, "siteName", 80),
        timeZone,
        sound,
        channels,
        trigger,
        reaper: {
            oscSendPort: rp.oscSendPort === undefined ? DEFAULTS.oscSendPort : int(rp.oscSendPort, "reaper.oscSendPort", 1024, 65535),
            oscListenPort: rp.oscListenPort === undefined ? DEFAULTS.oscListenPort : int(rp.oscListenPort, "reaper.oscListenPort", 1024, 65535),
            captureDir: path(rp.captureDir, "reaper.captureDir"),
            exePath: path(rp.exePath, "reaper.exePath"),
            projectPath: path(rp.projectPath, "reaper.projectPath"),
        },
        dataDir: path(r.dataDir, "dataDir"),
        stemUploadWindow: { fromHour: int(w.fromHour, "stemUploadWindow.fromHour", 0, 23), toHour: int(w.toHour, "stemUploadWindow.toHour", 0, 23) },
        stemsAnytime: r.stemsAnytime === true,
        autoUpdate: r.autoUpdate !== false,
        process: parseProcess(r.process, channelCount),
    }
}

const isAbs = (p: string) => posix.isAbsolute(p) || win32.isAbsolute(p)

function absPath(v: unknown, field: string): string {
    const p = expandEnv(str(v, field))
    if (!isAbs(p)) throw new ConfigError(`${field} must be an absolute path`)
    return p
}

function num(v: unknown, field: string, min: number, max: number, dflt: number): number {
    if (v === undefined) return dflt
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw new ConfigError(`${field} must be a number ${min} to ${max}`)
    return v
}

function channelList(v: unknown, field: string, channelCount: number): number[] {
    if (v === undefined) return []
    if (!Array.isArray(v) || v.length > 64) throw new ConfigError(`${field} must be a list of channel numbers`)
    return [...new Set(v.map((n, i) => int(n, `${field}[${i}]`, 1, channelCount)))]
}

/** The optional `process` section. Absent (or no ffmpegPath): processing is off. */
export function parseProcess(raw: unknown, channelCount: number): ProcessConfig | null {
    if (raw === undefined || raw === null) return null
    if (typeof raw !== "object") throw new ConfigError("process must be an object")
    const r = raw as Record<string, any>
    const D = PROCESS_DEFAULTS
    let boardMix: [number, number] | null = null
    if (r.boardMix !== undefined && r.boardMix !== null) {
        if (!Array.isArray(r.boardMix) || r.boardMix.length !== 2) throw new ConfigError("process.boardMix must be [left, right]")
        boardMix = [int(r.boardMix[0], "process.boardMix[0]", 1, channelCount), int(r.boardMix[1], "process.boardMix[1]", 1, channelCount)]
        if (boardMix[0] === boardMix[1]) throw new ConfigError("process.boardMix needs two different channels")
    }
    const t = r.transcript ?? { engine: "none" }
    let transcript: ProcessConfig["transcript"] = { engine: "none" }
    if (t.engine === "whisper") {
        const language = t.language === undefined ? "auto" : t.language
        if (typeof language !== "string" || !/^(auto|[a-z]{2,3})$/.test(language)) throw new ConfigError("process.transcript.language must be auto or a language code")
        transcript = { engine: "whisper", binary: absPath(t.binary, "process.transcript.binary"), model: absPath(t.model, "process.transcript.model"), language }
    } else if (t.engine !== undefined && t.engine !== "none") throw new ConfigError("process.transcript.engine must be none or whisper")
    return {
        ffmpegPath: absPath(r.ffmpegPath, "process.ffmpegPath"),
        silenceDb: num(r.silenceDb, "process.silenceDb", -120, 0, D.silenceDb),
        activeDb: num(r.activeDb, "process.activeDb", -120, 0, D.activeDb),
        bandChannels: channelList(r.bandChannels, "process.bandChannels", channelCount),
        vocalChannels: channelList(r.vocalChannels, "process.vocalChannels", channelCount),
        lecternChannels: channelList(r.lecternChannels, "process.lecternChannels", channelCount),
        boardMix,
        liveMin: num(r.liveMin, "process.liveMin", 0, 1, D.liveMin),
        teachingMinSec: num(r.teachingMinSec, "process.teachingMinSec", 10, 7200, D.teachingMinSec),
        shortTeachingMinSec: num(r.shortTeachingMinSec, "process.shortTeachingMinSec", 5, 7200, D.shortTeachingMinSec),
        targetLufs: num(r.targetLufs, "process.targetLufs", -40, 0, D.targetLufs),
        maxMixGainDb: num(r.maxMixGainDb, "process.maxMixGainDb", 0, 40, D.maxMixGainDb),
        analysisTimeoutMs: num(r.analysisTimeoutMs, "process.analysisTimeoutMs", 1000, 6 * 3600_000, D.analysisTimeoutMs),
        minFreeBytes: num(r.minFreeBytes, "process.minFreeBytes", 0, 1e13, D.minFreeBytes),
        maxAttempts: int(r.maxAttempts ?? D.maxAttempts, "process.maxAttempts", 1, 50),
        transcript,
    }
}

export function loadConfig(path: string): LocalConfig {
    let raw: unknown
    try {
        raw = JSON.parse(readFileSync(path, "utf8"))
    } catch (err) {
        throw new ConfigError(`cannot read config at ${path}: ${(err as Error).message}`)
    }
    return parseConfig(raw)
}

/** Bytes one channel takes per second of WAV. */
export function bytesPerSecondPerChannel(c: LocalConfig): number {
    return c.sound.sampleRate * c.sound.bytesPerSample
}

/** `--config <path>`, else CR_RECORDER_CONFIG, else %ProgramData%\CentralReform\Recorder\recorder.json. */
export function configPathFrom(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): string {
    const i = argv.indexOf("--config")
    if (i >= 0 && argv[i + 1]) return argv[i + 1]
    if (env.CR_RECORDER_CONFIG) return env.CR_RECORDER_CONFIG
    return join(env.ProgramData ?? "/var/lib", "CentralReform", "Recorder", "recorder.json")
}
