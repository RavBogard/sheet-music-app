import type { RecorderSummary } from "@/types/service-recording"

/** Client-safe helpers for the recorders UI. Type-only import: nothing server-only is bundled. */
export type { RecorderSummary }

/** A recorder with no heartbeat for this long reads as offline. */
export const OFFLINE_AFTER_MS = 3 * 60 * 1000

export function isOnline(r: Pick<RecorderSummary, "lastHeartbeatAt">, now: number): boolean {
    if (!r.lastHeartbeatAt) return false
    const t = Date.parse(r.lastHeartbeatAt)
    return Number.isFinite(t) && now - t <= OFFLINE_AFTER_MS
}

export function formatBytes(n: number | null): string | null {
    if (n === null || !Number.isFinite(n) || n < 0) return null
    const units = ["B", "KB", "MB", "GB", "TB"]
    let v = n
    let i = 0
    while (v >= 1024 && i < units.length - 1) {
        v /= 1024
        i++
    }
    return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`
}

export function ago(iso: string | null, now: number): string | null {
    if (!iso) return null
    const t = Date.parse(iso)
    if (!Number.isFinite(t)) return null
    const s = Math.max(0, Math.round((now - t) / 1000))
    if (s < 60) return "just now"
    const m = Math.round(s / 60)
    if (m < 60) return `${m} min ago`
    const h = Math.round(m / 60)
    if (h < 48) return `${h} h ago`
    return `${Math.round(h / 24)} days ago`
}

export function whenText(iso: string | null): string | null {
    if (!iso) return null
    const t = Date.parse(iso)
    return Number.isFinite(t) ? new Date(t).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit", month: "short", day: "numeric" }) : null
}

export type RecordingState = "recording" | "other" | "idle"

/** "other": it is recording and the API says the recording is not this tenant's. */
export function recordingState(r: RecorderSummary): RecordingState {
    if (r.recording !== true) return "idle"
    return r.recordingIsYours === false ? "other" : "recording"
}

export const hasAlert = (rs: RecorderSummary[]): boolean => rs.some((r) => r.status !== "revoked" && !!r.alert)
