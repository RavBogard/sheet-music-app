import { MINUTE, localHour } from "./util/time"
import type { ServiceUploadKind } from "./wire"

/**
 * When uploads may run (DESIGN §4 "Order and timing"): never while recording
 * or in the 30 minutes before the next recording; stems only in the night
 * window (23:00–07:00 local by default). Other kinds go as soon as allowed.
 */
export interface UploadWindowInput {
    recording: boolean
    /** Start point of the next recording (epoch ms), or null. */
    nextRecordingAt: number | null
    timeZone: string
    window: { fromHour: number; toHour: number }
    stemsAnytime: boolean
}

export const QUIET_BEFORE_RECORDING_MS = 30 * MINUTE

export function inHourWindow(hour: number, fromHour: number, toHour: number): boolean {
    if (fromHour === toHour) return true
    return fromHour < toHour ? hour >= fromHour && hour < toHour : hour >= fromHour || hour < toHour
}

export function mayUploadNow(kind: ServiceUploadKind, now: number, w: UploadWindowInput): boolean {
    if (w.recording) return false
    if (w.nextRecordingAt !== null && now >= w.nextRecordingAt - QUIET_BEFORE_RECORDING_MS && now < w.nextRecordingAt) return false
    if (kind === "stem" && !w.stemsAnytime) return inHourWindow(localHour(now, w.timeZone), w.window.fromHour, w.window.toHour)
    return true
}
