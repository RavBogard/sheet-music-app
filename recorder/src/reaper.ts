import { createSocket, type Socket } from "node:dgram"
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"

import { decodeOsc, encodeOsc } from "./osc"

/**
 * Reaper, driven over OSC on 127.0.0.1. The service project has one track per
 * input, named `ch01`…`ch32`, all armed, recording into `captureDir`. The
 * agent starts and stops takes itself (a new take every 15 minutes) and finds
 * a take's files by the track-name prefix and modification time; it never
 * relies on Reaper's own splitting or time stamps.
 */

export interface CapturedFile {
    channel: number
    path: string
    size: number
}

export interface ReaperDriver {
    /** Reaper answered within the timeout. */
    ping(timeoutMs?: number): Promise<boolean>
    /** Start recording a new take on every armed track. */
    record(): Promise<void>
    stop(): Promise<void>
    /** The files of the take that began at `since` (epoch ms), one per channel. */
    takeFiles(since: number): Promise<CapturedFile[]>
    /** Kill Reaper; the audio supervisor in the recorder user's session starts it again. */
    restart(): Promise<void>
    close(): Promise<void>
}

/**
 * Reaper action ids sent as `/action/<id>`. Constants only.
 * Unverified until hardware: the ids are Reaper's stock "Transport: Record",
 * "Transport: Stop" and "Control surface: Refresh all surfaces".
 */
export const REAPER_ACTIONS = { record: 1013, stop: 1016, refreshSurfaces: 41743 } as const

/** `ch07…wav` → 7. Anything else is not ours. */
export function channelOfFile(name: string): number | null {
    const m = /^ch(\d{1,2})(?!\d)[^/\\]*\.wav$/i.exec(name)
    if (!m) return null
    const n = Number(m[1])
    return n >= 1 && n <= 64 ? n : null
}

/** Scans a capture folder for the newest file per channel modified since `since` (2 s slack). */
export function scanTake(dir: string, since: number): CapturedFile[] {
    let names: string[] = []
    try {
        names = readdirSync(dir)
    } catch {
        return []
    }
    const best = new Map<number, CapturedFile & { mtime: number }>()
    for (const name of names) {
        const channel = channelOfFile(name)
        if (channel === null) continue
        const path = join(dir, name)
        let st
        try {
            st = lstatSync(path)
        } catch {
            continue
        }
        // Only plain files: no symlinks or other links, no second name (hard link).
        if (!st.isFile() || st.isSymbolicLink() || st.nlink > 1 || st.mtimeMs < since - 2000) continue
        const prev = best.get(channel)
        if (!prev || st.mtimeMs > prev.mtime) best.set(channel, { channel, path, size: st.size, mtime: st.mtimeMs })
    }
    return [...best.values()].sort((a, b) => a.channel - b.channel).map(({ channel, path, size }) => ({ channel, path, size }))
}

/** Addresses Reaper's stock OSC pattern sends back as feedback. */
const REAPER_FEEDBACK_RE = /^\/(record|stop|play|pause|repeat|click|time|beat|samples|frames|tempo|marker|region|lastmarker|lastregion|track|master|fx|str|action|device|playrate)(\/|$)/

/** A reply counts only when it came from this machine and is a well-formed Reaper feedback message. */
export function isReaperFeedback(msg: Buffer, fromAddress: string): boolean {
    if (fromAddress !== "127.0.0.1") return false
    try {
        const parsed = decodeOsc(msg)
        return parsed.length > 0 && parsed.every((m) => REAPER_FEEDBACK_RE.test(m.address))
    } catch {
        return false
    }
}

export class OscReaperDriver implements ReaperDriver {
    private socket: Socket | null = null
    private lastHeard = 0

    constructor(
        private readonly opts: { sendPort: number; listenPort: number; captureDir: string },
        private readonly kill: () => Promise<void>,
    ) {}

    private async sock(): Promise<Socket> {
        if (this.socket) return this.socket
        const s = createSocket("udp4")
        s.on("message", (msg, rinfo) => {
            if (isReaperFeedback(msg, rinfo.address)) this.lastHeard = Date.now()
        })
        s.on("error", () => {
            /* reported through ping() */
        })
        // The only listening port the agent opens: loopback only.
        await new Promise<void>((resolve, reject) => {
            s.once("error", reject)
            s.bind(this.opts.listenPort, "127.0.0.1", () => resolve())
        })
        this.socket = s
        return s
    }

    private async send(id: number): Promise<void> {
        const s = await this.sock()
        const msg = encodeOsc(`/action/${id}`)
        await new Promise<void>((resolve, reject) => s.send(msg, this.opts.sendPort, "127.0.0.1", (err) => (err ? reject(err) : resolve())))
    }

    async ping(timeoutMs = 2000): Promise<boolean> {
        const before = Date.now()
        try {
            await this.send(REAPER_ACTIONS.refreshSurfaces)
        } catch {
            return false
        }
        while (Date.now() - before < timeoutMs) {
            if (this.lastHeard >= before) return true
            await new Promise((r) => setTimeout(r, 50))
        }
        return false
    }

    async record(): Promise<void> {
        await this.send(REAPER_ACTIONS.stop)
        await this.send(REAPER_ACTIONS.record)
    }

    async stop(): Promise<void> {
        await this.send(REAPER_ACTIONS.stop)
    }

    async takeFiles(since: number): Promise<CapturedFile[]> {
        return scanTake(this.opts.captureDir, since)
    }

    async restart(): Promise<void> {
        await this.kill()
    }

    async close(): Promise<void> {
        const s = this.socket
        this.socket = null
        if (s) await new Promise<void>((r) => s.close(() => r()))
    }
}
