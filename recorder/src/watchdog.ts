import type { CapturedFile } from "./reaper"

/**
 * File watchdog (DESIGN §3): every 30 seconds while recording, each armed
 * track's file must have grown. Two failed checks in a row → restart Reaper.
 */

export const WATCHDOG_INTERVAL_MS = 30_000
export const WATCHDOG_FAILURES_TO_RESTART = 2

export type WatchdogVerdict = { result: "ok" } | { result: "fail"; stalled: number[] } | { result: "restart"; stalled: number[] }

export class FileWatchdog {
    private last = new Map<number, number>()
    private failures = 0

    constructor(private readonly armed: readonly number[]) {}

    /** Forget sizes (a new take started). */
    reset(): void {
        this.last.clear()
        this.failures = 0
    }

    check(files: readonly CapturedFile[]): WatchdogVerdict {
        const now = new Map(files.map((f) => [f.channel, f.size]))
        const first = this.last.size === 0
        const stalled = this.armed.filter((ch) => {
            const size = now.get(ch)
            if (size === undefined) return true
            if (first) return false
            return !(size > (this.last.get(ch) ?? -1))
        })
        this.last = now
        if (!stalled.length) {
            this.failures = 0
            return { result: "ok" }
        }
        this.failures++
        if (this.failures >= WATCHDOG_FAILURES_TO_RESTART) {
            this.failures = 0
            this.last.clear()
            return { result: "restart", stalled }
        }
        return { result: "fail", stalled }
    }
}
