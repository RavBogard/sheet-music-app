/**
 * Desk-plan and desk-sync document shapes (design 3.2).
 *
 *   monitor-live/desk-plan  written by the server: what the desk should look like.
 *   monitor-live/desk-sync  written by the bridge: how far the desk got.
 *
 * Bridge-side definitions; the server side defines the same fields under src/.
 */

export interface DeskPlanChannel {
    ch: number
    name: string
    color: number
}

export interface DeskPlanBus {
    bus: number
    name: string
    color: number
}

export interface DeskLoadTarget {
    ch: number
    /** Fader position 0..1 (the server has already clamped it; the bridge clamps again). */
    level: number
    on: boolean
}

export interface DeskLoad {
    loadId: string
    bus: number
    uid: string
    targets: DeskLoadTarget[]
    /** Epoch ms. */
    notBefore: number
    /** Epoch ms. */
    notAfter: number
}

export interface DeskPlan {
    generation: number
    setlistId: string
    planRevision: number
    serviceStartMs: number
    /** Epoch ms; equals the service start. */
    freezeAtMs: number
    channels: DeskPlanChannel[]
    buses: DeskPlanBus[]
    loads: DeskLoad[]
}

export type DeskSyncPhase = "idle" | "writing" | "confirmed" | "differences" | "frozen"

export type DeskSyncValue = string | number | boolean

export interface DeskSyncItem {
    /** e.g. "ch:7:name", "bus:5:color". */
    target: string
    want: DeskSyncValue
    got: DeskSyncValue | null
    status: "ok" | "mismatch" | "unconfirmed"
}

export type DeskLoadStatus = "applied" | "skipped-touched" | "skipped-late" | "failed"

export interface DeskSyncLoad {
    loadId: string
    status: DeskLoadStatus
    /** How many send targets the bridge's own ceiling check lowered. */
    clamped: number
}

export interface DeskSync {
    /** The desk-plan generation reached. */
    generation: number
    /** Epoch ms. */
    at: number
    phase: DeskSyncPhase
    items: DeskSyncItem[]
    loads: DeskSyncLoad[]
    bridgeVersion: string
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isStr = (v: unknown): v is string => typeof v === "string"

/** Validate a raw desk-plan document. Bad entries are dropped; a bad envelope gives null. */
export function parseDeskPlan(raw: unknown): DeskPlan | null {
    if (!raw || typeof raw !== "object") return null
    const r = raw as Record<string, unknown>
    if (!isNum(r.generation) || !isNum(r.freezeAtMs)) return null
    const arr = (v: unknown): Record<string, unknown>[] =>
        Array.isArray(v) ? v.filter((x) => x && typeof x === "object") as Record<string, unknown>[] : []
    const channels: DeskPlanChannel[] = arr(r.channels)
        .filter((c) => isNum(c.ch) && isStr(c.name))
        .map((c) => ({ ch: c.ch as number, name: c.name as string, color: isNum(c.color) ? (c.color as number) : 0 }))
    const buses: DeskPlanBus[] = arr(r.buses)
        .filter((b) => isNum(b.bus) && isStr(b.name))
        .map((b) => ({ bus: b.bus as number, name: b.name as string, color: isNum(b.color) ? (b.color as number) : 0 }))
    const loads: DeskLoad[] = arr(r.loads)
        .filter((l) => isStr(l.loadId) && isNum(l.bus) && isNum(l.notBefore) && isNum(l.notAfter) && Array.isArray(l.targets))
        .map((l) => ({
            loadId: l.loadId as string,
            bus: l.bus as number,
            uid: isStr(l.uid) ? l.uid : "",
            notBefore: l.notBefore as number,
            notAfter: l.notAfter as number,
            targets: arr(l.targets)
                .filter((t) => isNum(t.ch) && isNum(t.level) && typeof t.on === "boolean")
                .map((t) => ({ ch: t.ch as number, level: t.level as number, on: t.on as boolean })),
        }))
    return {
        generation: r.generation as number,
        setlistId: isStr(r.setlistId) ? r.setlistId : "",
        planRevision: isNum(r.planRevision) ? r.planRevision : 0,
        serviceStartMs: isNum(r.serviceStartMs) ? r.serviceStartMs : (r.freezeAtMs as number),
        freezeAtMs: r.freezeAtMs as number,
        channels,
        buses,
        loads,
    }
}
