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
    /**
     * Stable identity of the load across plan revisions (person + service). When
     * present, once-ever bookkeeping (claims, records) is keyed on it instead of
     * `loadId`, so a re-finalize cannot run the same person's load twice.
     */
    loadKey?: string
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
    /** Epoch ms; when the service ends, if the plan carries it (else the bridge assumes start + 4 h). */
    serviceEndMs?: number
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
    /** Why, when the bridge refused to write it (e.g. a non-ASCII name). */
    reason?: string
}

/**
 * `started` is the claim written before a load's first console write. A load
 * found `started` but not `applied` by a later process is `skipped-late`, never resumed.
 */
export type DeskLoadStatus = "started" | "applied" | "skipped-touched" | "skipped-late" | "failed"

export interface DeskSyncLoad {
    loadId: string
    status: DeskLoadStatus
    /** How many send targets the bridge's own ceiling check lowered. */
    clamped: number
    /** Here `loadId` holds the load's key: `loadKey` when the plan has one, else its `loadId`. */
    /** The load's window end (epoch ms); lets old records be pruned. */
    notAfter?: number
}

/** A write-freeze window the bridge has seen; persisted so a restart keeps it. */
export interface DeskFreezeWindow {
    from: number
    until: number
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
    /** Set while the newest desk-plan is rejected (the bridge then writes nothing to the desk). */
    error?: string
    /** Per-bus time (epoch ms) a send or master was last set by command; merged, max wins. */
    busTouched?: Record<string, number>
    /** Write-freeze windows seen and not yet ended (merged across saves). */
    freezeWindows?: DeskFreezeWindow[]
}

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)
const isStr = (v: unknown): v is string => typeof v === "string"
const isInt = (v: unknown, lo: number, hi: number): v is number => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi

export type DeskPlanParse = { plan: DeskPlan } | { error: string }

/**
 * Strictly validate a raw desk-plan document. ANY bad channel, bus, load or
 * target rejects the whole plan: nothing is silently dropped.
 */
export function parseDeskPlanStrict(raw: unknown): DeskPlanParse {
    if (!raw || typeof raw !== "object") return { error: "desk-plan is not an object" }
    const r = raw as Record<string, unknown>
    if (!isNum(r.generation)) return { error: "desk-plan: bad generation" }
    if (!isNum(r.freezeAtMs)) return { error: "desk-plan: bad freezeAtMs" }
    if (r.serviceEndMs !== undefined && !isNum(r.serviceEndMs)) return { error: "desk-plan: bad serviceEndMs" }
    const list = (v: unknown, what: string): Record<string, unknown>[] | string => {
        if (v === undefined) return []
        if (!Array.isArray(v)) return `desk-plan: ${what} is not a list`
        for (const x of v) if (!x || typeof x !== "object") return `desk-plan: bad ${what} entry`
        return v as Record<string, unknown>[]
    }
    const chs = list(r.channels, "channels")
    if (typeof chs === "string") return { error: chs }
    const bs = list(r.buses, "buses")
    if (typeof bs === "string") return { error: bs }
    const ls = list(r.loads, "loads")
    if (typeof ls === "string") return { error: ls }

    const channels: DeskPlanChannel[] = []
    for (const c of chs) {
        if (!isInt(c.ch, 1, 32) || !isStr(c.name) || !isNum(c.color)) return { error: `desk-plan: bad channel entry ${JSON.stringify(c.ch)}` }
        channels.push({ ch: c.ch, name: c.name, color: c.color })
    }
    const buses: DeskPlanBus[] = []
    for (const b of bs) {
        if (!isInt(b.bus, 1, 16) || !isStr(b.name) || !isNum(b.color)) return { error: `desk-plan: bad bus entry ${JSON.stringify(b.bus)}` }
        buses.push({ bus: b.bus, name: b.name, color: b.color })
    }
    const loads: DeskLoad[] = []
    for (const l of ls) {
        if (!isStr(l.loadId) || !isInt(l.bus, 1, 16) || !isStr(l.uid) || !isNum(l.notBefore) || !isNum(l.notAfter) || !Array.isArray(l.targets)) {
            return { error: `desk-plan: bad load entry ${JSON.stringify(l.loadId)}` }
        }
        const targets: DeskLoadTarget[] = []
        for (const t of l.targets as unknown[]) {
            const x = t as Record<string, unknown> | null
            if (!x || typeof x !== "object" || !isInt(x.ch, 1, 32) || !isNum(x.level) || x.level < 0 || x.level > 1 || typeof x.on !== "boolean") {
                return { error: `desk-plan: bad target in load ${l.loadId}` }
            }
            targets.push({ ch: x.ch, level: x.level, on: x.on })
        }
        if (l.loadKey !== undefined && !isStr(l.loadKey)) return { error: `desk-plan: bad loadKey in load ${l.loadId}` }
        loads.push({
            loadId: l.loadId,
            ...(isStr(l.loadKey) ? { loadKey: l.loadKey } : {}),
            bus: l.bus,
            uid: l.uid,
            notBefore: l.notBefore,
            notAfter: l.notAfter,
            targets,
        })
    }
    return {
        plan: {
            generation: r.generation,
            setlistId: isStr(r.setlistId) ? r.setlistId : "",
            planRevision: isNum(r.planRevision) ? r.planRevision : 0,
            serviceStartMs: isNum(r.serviceStartMs) ? r.serviceStartMs : r.freezeAtMs,
            freezeAtMs: r.freezeAtMs,
            ...(isNum(r.serviceEndMs) ? { serviceEndMs: r.serviceEndMs } : {}),
            channels,
            buses,
            loads,
        },
    }
}

/** The plan, or null when the document is missing or invalid. */
export function parseDeskPlan(raw: unknown): DeskPlan | null {
    const r = parseDeskPlanStrict(raw)
    return "plan" in r ? r.plan : null
}
