import { readFileSync } from "node:fs"
import { join } from "node:path"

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
