export const SECOND = 1000
export const MINUTE = 60 * SECOND
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR

export interface Clock {
    now(): number
}

export const systemClock: Clock = { now: () => Date.now() }

/** `YYYY-MM-DD` of an instant in a time zone. */
export function localDate(ms: number, timeZone: string): string {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date(ms))
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00"
    return `${get("year")}-${get("month")}-${get("day")}`
}

/** Hour of day (0–23) of an instant in a time zone. */
export function localHour(ms: number, timeZone: string): number {
    const h = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }).format(new Date(ms))
    return Number(h) % 24
}

/** The offset applied to our clock is never more than this, however far off the samples say. */
export const MAX_CLOCK_CORRECTION_MS = 10 * MINUTE

/**
 * From the last heartbeat offsets (oldest first): the median of the last
 * three (one outlier is ignored), or the latest when there are fewer;
 * `applied` is that clamped to ±10 minutes. `beyond` says it was clamped.
 */
export function clockOffset(samples: readonly number[]): { measured: number; applied: number; beyond: boolean } | null {
    if (!samples.length) return null
    const last = samples.slice(-3)
    const measured = last.length < 3 ? last[last.length - 1] : [...last].sort((a, b) => a - b)[1]
    const applied = Math.max(-MAX_CLOCK_CORRECTION_MS, Math.min(MAX_CLOCK_CORRECTION_MS, measured))
    return { measured, applied, beyond: applied !== measured }
}
