import { bytesPerSecondPerChannel, type LocalConfig } from "./config"
import type { Platform } from "./platform"
import type { ReaperDriver } from "./reaper"
import type { SoundSource } from "./sound"
import { HOUR } from "./util/time"
import { SELF_CHECK_DETAIL_MAX, SELF_CHECK_ITEMS_MAX, type SelfCheckItem, type SelfCheckResult } from "./wire"

/**
 * The self-check (DESIGN §3): sound device at the expected channel count, a
 * 2-second capture that is not digital silence where signal is expected,
 * Reaper answers, room for two long services on disk, clock within 1 second
 * of the server, on mains power. The result goes in the next heartbeat.
 */

export interface SelfCheckDeps {
    config: LocalConfig
    sound: SoundSource
    reaper: ReaperDriver
    platform: Platform
    /** Last measured offset of our clock from the server's (ms), or null. */
    clockOffsetMs: number | null
    /** Recordings the app refused, held on this disk until it needs the space. */
    heldRefused?: number
    recording: boolean
}

export const CLOCK_TOLERANCE_MS = 1000
export const LONG_SERVICE_MS = 4 * HOUR

/** Room for two services at the 4-hour cap, every channel. */
export function diskNeeded(c: LocalConfig): number {
    return 2 * (LONG_SERVICE_MS / 1000) * c.sound.channelCount * bytesPerSecondPerChannel(c)
}

const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`
const cap = (s: string) => (s.length > SELF_CHECK_DETAIL_MAX ? s.slice(0, SELF_CHECK_DETAIL_MAX) : s)

export async function runSelfCheck(d: SelfCheckDeps): Promise<SelfCheckResult> {
    const items: SelfCheckItem[] = []
    const add = (name: string, ok: boolean, detail?: string) => items.push({ name, ok, ...(detail ? { detail: cap(detail) } : {}) })
    const c = d.config

    const dev = await d.sound.deviceInfo().catch(() => null)
    if (!dev) add("sound_device", false, "not implemented on this machine")
    else if (!dev.running) add("sound_device", false, `${dev.name} is not running`)
    else if (dev.channels !== c.sound.channelCount) add("sound_device", false, `${dev.name}: ${dev.channels} channels, expected ${c.sound.channelCount}`)
    else add("sound_device", true, `${dev.name}, ${dev.channels} channels`)

    const expected = c.channels.filter((ch) => ch.expectSignal).map((ch) => ch.number)
    if (d.recording) add("test_capture", true, "skipped while recording")
    else if (!expected.length) add("test_capture", true, "no channel is marked to carry signal")
    else {
        const peaks = await d.sound.testCapture(2000).catch(() => null)
        if (!peaks) add("test_capture", false, "capture not available on this machine")
        else {
            const dead = expected.filter((n) => !(peaks[n - 1] > 0))
            add("test_capture", dead.length === 0, dead.length ? `digital silence on ${dead.map((n) => `ch${n}`).join(", ")}` : `signal on ${expected.length} channel(s)`)
        }
    }

    const answers = await d.reaper.ping(2000).catch(() => false)
    add("reaper", answers, answers ? "answers" : "no answer over OSC")

    const free = await d.platform.freeDiskBytes(c.dataDir)
    const need = diskNeeded(c)
    if (free === null) add("disk", false, "free space unknown")
    else add("disk", free >= need, `${gb(free)} free, ${gb(need)} needed for two long services`)
    if (d.heldRefused) items[items.length - 1].detail = cap(`${items[items.length - 1].detail}; ${d.heldRefused} recording(s) the app refused held here`)

    if (d.clockOffsetMs === null) add("clock", false, "no server time yet")
    else add("clock", Math.abs(d.clockOffsetMs) <= CLOCK_TOLERANCE_MS, `${Math.round(d.clockOffsetMs)} ms from the server`)

    const mains = await d.platform.onMains().catch(() => null)
    if (mains === null) add("power", true, "no battery reported")
    else add("power", mains, mains ? "on mains" : "on battery")

    const kept = items.slice(0, SELF_CHECK_ITEMS_MAX)
    return { ok: kept.every((i) => i.ok), items: kept }
}
