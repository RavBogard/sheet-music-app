/**
 * Desk sync (monitors from the map, slice B).
 *
 * The server publishes `monitor-live/desk-plan`: what the desk should look like
 * for the next service. This reconciler compares the desk with the plan, writes
 * the differences, reads every value back and publishes the outcome as
 * `monitor-live/desk-sync`. It is idempotent: a retry is just another run.
 *
 * Runs only while this bridge holds the lease and the console socket is alive:
 * on a desk-plan change, on `reconnected`, once after the first full sync, and
 * when a usual-mix load window opens.
 *
 * What it may write: channel name/colour, name/colour of the buses listed in
 * the plan, and sends inside a usual-mix load. Never preamps, phantom, routing,
 * EQ, dynamics, mains, matrices, mute groups or bus masters.
 *
 * Freeze: from `freezeAtMs` (service start) until the service has ended
 * (+ 2 h) it writes NOTHING and publishes phase 'frozen' with a read-only diff.
 */

import type { Firestore } from "firebase-admin/firestore"
import { clampToCeiling } from "./ceilings"
import {
    parseDeskPlanStrict,
    type DeskLoad,
    type DeskPlan,
    type DeskSync,
    type DeskSyncItem,
    type DeskSyncLoad,
    type DeskSyncValue,
} from "./desk-types"

/**
 * Colour writing is OFF until the X32 colour addresses (`/ch/NN/config/color`,
 * `/bus/NN/config/color`, index 0-15) are verified on the real desk. Names are
 * always on. Flip this after the desk check.
 */
export const DESK_SYNC_WRITE_COLOURS = false

/** Write freeze lasts this long after the service start when the plan carries no end. */
export const FREEZE_AFTER_START_MS = 4 * 60 * 60 * 1000
/** A load is not started unless it can finish this long before the freeze. */
export const LOAD_TIME_ALLOWANCE_MS = 10_000
export const NAME_MAX = 12
export const LEVEL_TOLERANCE = 0.01
export const MAX_IN_FLIGHT = 12
export const RAMP_STEPS = 5
export const RAMP_STEP_MS = 150
/** More unconfirmed or mismatching sends than this after a load = `failed`. */
export const MAX_UNCONFIRMED_SENDS = 3

const MAX_CH = 32
const MAX_BUS = 16

/** The slice of X32Client the reconciler uses (a fake in tests). */
export interface DeskPort {
    isConnected(): boolean
    queryChannelName(ch: number): Promise<string>
    queryBusName(bus: number): Promise<string>
    queryChannelColor(ch: number): Promise<number>
    queryBusColor(bus: number): Promise<number>
    setChannelName(ch: number, name: string): void
    setBusName(bus: number, name: string): void
    setChannelColor(ch: number, color: number): void
    setBusColor(bus: number, color: number): void
    querySendLevel(ch: number, bus: number): Promise<number>
    querySendOn(ch: number, bus: number): Promise<boolean>
    setSendLevel(ch: number, bus: number, value: number): void
    setSendOn(ch: number, bus: number, on: boolean): void
}

export interface SaveOptions {
    /** Load keys whose incoming record this process is advancing. */
    advance: string[]
    /** Load keys still in the current plan: their records are never pruned. */
    keep: string[]
    /** False when this bridge does not hold the lease: generation, items and error are left as stored. */
    holdsLease: boolean
}

export interface DeskSyncStore {
    load(): Promise<DeskSync | null>
    /**
     * Save by merging: stored load records are never erased (a stored record wins
     * unless its key is in `advance`, and a stored terminal status is never changed),
     * freeze windows and bus touch times are unioned. Use `mergeDeskSync`.
     */
    save(doc: DeskSync, opts: SaveOptions): Promise<void>
    /**
     * Atomically record `started` for the load id. False (and nothing written) if
     * any record for it already exists. Use `claimInto`.
     */
    claimLoad(loadId: string, notAfter: number): Promise<boolean>
}

export interface DeskSyncDeps {
    desk: DeskPort
    store: DeskSyncStore
    /** True while this bridge holds the lease. */
    isActive: () => boolean
    /** The bridge config's monitorBuses: nothing is written for any other bus. */
    getMonitorBuses: () => number[]
    /** `config/monitor.ceilings`, raw. */
    getCeilings: () => unknown
    /** True if a send or master on the bus was set by command at or after `sinceMs`. */
    wasBusTouchedSince: (bus: number, sinceMs: number) => boolean
    /** Per-bus last command time in this process; the reconciler persists it so another bridge sees it. */
    getBusTouches?: () => Record<number, number>
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    bridgeVersion?: string
    writeColours?: boolean
    /** Called after a pass that wrote something (publishes fresh state). */
    onWritten?: () => Promise<void> | void
    log?: (msg: string, err?: unknown) => void
}

type Item = {
    /** Set when the bridge refuses to write this item; it is read and reported only. */
    refuse?: string
    target: string
    want: DeskSyncValue
    read: () => Promise<DeskSyncValue>
    write: () => void
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const ASCII = /^[\x20-\x7e]*$/
const clamp01 = (n: number) => Math.max(0, Math.min(1, n))

function same(want: DeskSyncValue, got: DeskSyncValue | null): boolean {
    if (got === null) return false
    if (typeof want === "number" && typeof got === "number") return Math.abs(want - got) < 1e-9
    return want === got
}

async function runPooled(tasks: Array<() => Promise<void>>, cap: number): Promise<void> {
    let next = 0
    const worker = async () => {
        for (let i = next++; i < tasks.length; i = next++) await tasks[i]()
    }
    await Promise.all(Array.from({ length: Math.min(cap, tasks.length) }, worker))
}

/** How long to wait before retrying a load that could not start (store read, claim or save failed). */
export const LOAD_RETRY_MS = 15_000
const LOAD_RECORD_KEEP_MS = 24 * 60 * 60 * 1000

/** Once-ever identity of a load: its loadKey when the plan has one, else its loadId. */
const keyOf = (l: { loadId: string; loadKey?: string }) => l.loadKey ?? l.loadId

function windowEnd(plan: DeskPlan): number {
    // An end at or before the start is invalid: use start + 4 h, never an empty window.
    return typeof plan.serviceEndMs === "number" && plan.serviceEndMs > plan.freezeAtMs
        ? plan.serviceEndMs
        : plan.freezeAtMs + FREEZE_AFTER_START_MS
}

/**
 * Merge an outgoing desk-sync document into the stored one. Load records are
 * never erased: stored records win unless this process is advancing that load
 * (`advance`). Freeze windows are unioned and pruned once ended.
 */
export function mergeDeskSync(existing: DeskSync | null, incoming: DeskSync, opts: SaveOptions, now: number): DeskSync {
    const loads = new Map<string, DeskSyncLoad>()
    for (const l of existing?.loads ?? []) if (l && typeof l.loadId === "string") loads.set(l.loadId, l)
    for (const l of incoming.loads ?? []) {
        const stored = loads.get(l.loadId)
        if (!stored) loads.set(l.loadId, l)
        else if (opts.advance.includes(l.loadId) && !isTerminal(stored.status)) loads.set(l.loadId, l)
    }
    const wins = new Map<number, number>()
    for (const w of [...(existing?.freezeWindows ?? []), ...(incoming.freezeWindows ?? [])]) {
        if (w && Number.isFinite(w.from) && Number.isFinite(w.until)) wins.set(w.from, Math.max(w.until, wins.get(w.from) ?? 0))
    }
    const touched: Record<string, number> = {}
    for (const src of [existing?.busTouched, incoming.busTouched]) {
        for (const [bus, t] of Object.entries(src ?? {})) {
            if (Number.isFinite(t) && t > now - LOAD_RECORD_KEEP_MS) touched[bus] = Math.max(t, touched[bus] ?? 0)
        }
    }
    const status = existing && !opts.holdsLease
        ? { generation: existing.generation, at: existing.at, phase: existing.phase, items: existing.items, bridgeVersion: existing.bridgeVersion, error: existing.error }
        : {}
    const merged: DeskSync = {
        ...incoming,
        ...status,
        loads: [...loads.values()].filter(
            (l) => opts.keep.includes(l.loadId) || l.notAfter === undefined || l.notAfter > now - LOAD_RECORD_KEEP_MS,
        ),
        freezeWindows: [...wins].filter(([, until]) => until > now).map(([from, until]) => ({ from, until })),
        busTouched: touched,
    }
    if (merged.error === undefined) delete merged.error
    return merged
}

const isTerminal = (s: string) => s !== "started"

/** The stored document with a `started` record added, or null if the load already has a record. */
export function claimInto(existing: DeskSync | null, loadId: string, notAfter: number, now: number): DeskSync | null {
    if (existing?.loads?.some((l) => l.loadId === loadId)) return null
    const base: DeskSync = existing ?? { generation: 0, at: now, phase: "idle", items: [], loads: [], bridgeVersion: "" }
    return { ...base, loads: [...(base.loads ?? []), { loadId, status: "started", clamped: 0, notAfter }] }
}

export class DeskSyncReconciler {
    /** The newest desk-plan document received (raw); evaluated at the start of every pass. */
    private latestRaw: unknown = null
    private lastGoodPlan: DeskPlan | null = null
    /** Why the newest plan is rejected. While set, nothing is written to the desk. */
    private planError: string | null = null
    /** Every write-freeze window seen (start -> end); a newer plan never lifts one. */
    private freezeWindows = new Map<number, number>()
    private windowsDirty = false
    /** True after a failed save, until a later save succeeds: no load starts meanwhile. */
    private saveLatched = false
    /** Loads whose in-memory record this process is advancing in the store. */
    private mine = new Set<string>()
    /** Bus touch times read from desk-sync (other bridges, earlier runs). */
    private storedTouches = new Map<number, number>()
    /** The raw plan this pass is working from; a different latestRaw aborts every write. */
    private passRaw: unknown = null
    /** Wake times of the pass in progress (so a thrown pass still schedules one). */
    private wakes: number[] = []
    private readonly startedAt: number
    private enabled = false
    private current: Promise<void> | null = null
    private rerun = false
    private hasRun = false
    private restored = false
    private lastGeneration = 0
    private results = new Map<string, DeskSyncLoad>()
    private wakeTimer: ReturnType<typeof setTimeout> | null = null
    private readonly now: () => number
    private readonly sleep: (ms: number) => Promise<void>
    private readonly writeColours: boolean
    private readonly log: (msg: string, err?: unknown) => void

    constructor(private readonly deps: DeskSyncDeps) {
        this.now = deps.now ?? Date.now
        this.startedAt = this.now()
        this.sleep = deps.sleep ?? defaultSleep
        this.writeColours = deps.writeColours ?? DESK_SYNC_WRITE_COLOURS
        this.log = deps.log ?? ((m, e) => console.warn(m, e ?? ""))
    }

    /** Called with the raw desk-plan doc on every change. */
    setPlan(raw: unknown): void {
        this.latestRaw = raw
        // Remember its freeze window now, even if a newer plan replaces it before any pass.
        const parsed = raw === null || raw === undefined ? null : parseDeskPlanStrict(raw)
        if (parsed && "plan" in parsed) this.noteWindow(parsed.plan)
        if (this.enabled) void this.run("plan-changed")
    }

    /** Parse and check the newest plan. A rejected plan means no writes at all (fail closed). */
    private evaluate(): { plan: DeskPlan | null; error: string | null } {
        const raw = this.latestRaw
        if (raw === null || raw === undefined) return { plan: null, error: null }
        const parsed = parseDeskPlanStrict(raw)
        if ("error" in parsed) return { plan: null, error: parsed.error }
        const cfg = this.configError(parsed.plan)
        if (cfg) return { plan: null, error: cfg }
        this.noteWindow(parsed.plan)
        return { plan: parsed.plan, error: null }
    }

    private noteWindow(plan: DeskPlan): void {
        const from = plan.freezeAtMs
        const until = windowEnd(plan)
        if (until > (this.freezeWindows.get(from) ?? 0)) {
            this.freezeWindows.set(from, until)
            this.windowsDirty = true
        }
    }

    /** Buses outside the bridge's monitorBuses are never written. */
    private configError(plan: DeskPlan): string | null {
        const ok = new Set(this.deps.getMonitorBuses())
        for (const b of plan.buses) if (!ok.has(b.bus)) return `desk-plan: bus ${b.bus} is not a monitor bus`
        for (const l of plan.loads) if (!ok.has(l.bus)) return `desk-plan: load ${l.loadId} is for bus ${l.bus}, not a monitor bus`
        return null
    }

    /** Inside any write-freeze window (service start until its end). */
    private isFrozen(t: number): boolean {
        for (const [from, until] of this.freezeWindows) if (t >= from && t < until) return true
        return false
    }

    /** Start-up is done: from now on plan changes trigger runs. */
    enable(): void {
        this.enabled = true
    }

    /** The run owed after the first full sync; skipped if a run already happened. */
    async runFirst(): Promise<void> {
        this.enable()
        if (!this.hasRun) await this.run("first-sync")
    }

    /** This bridge just became active: re-read desk-sync before anything is written. */
    onLeaseAcquired(): Promise<void> {
        this.restored = false
        return this.run("lease-acquired")
    }

    stop(): void {
        this.enabled = false
        if (this.wakeTimer) clearTimeout(this.wakeTimer)
        this.wakeTimer = null
    }

    /** Never throws. Overlapping calls fold into one follow-up pass and wait for it. */
    run(reason: string): Promise<void> {
        if (!this.enabled) return Promise.resolve()
        if (this.current) {
            this.rerun = true
            return this.current
        }
        this.current = (async () => {
            try {
                do {
                    this.rerun = false
                    await this.pass(reason)
                } while (this.rerun)
            } catch (err) {
                this.log("[DeskSync] pass failed:", err)
                // Still wake up later so loads waiting in their window retry.
                this.scheduleWake([...this.wakes, this.now() + LOAD_RETRY_MS])
            } finally {
                this.current = null
            }
        })()
        return this.current
    }

    /** Lease held and console socket alive (reads and publishing). */
    private canRun(): boolean {
        return this.deps.isActive() && this.deps.desk.isConnected()
    }

    /** Every desk write re-checks this, so nothing reaches the desk during the freeze. */
    private canWrite(): boolean {
        return this.restored && this.passRaw === this.latestRaw && this.canRun() && !this.isFrozen(this.now())
    }

    /** True if a command moved a send or master on the bus at or after `sinceMs` (this process or a stored touch). */
    private touchedSince(bus: number, sinceMs: number): boolean {
        return this.deps.wasBusTouchedSince(bus, sinceMs) || (this.storedTouches.get(bus) ?? 0) >= sinceMs
    }

    private currentTouches(): Record<string, number> {
        const out: Record<string, number> = {}
        for (const [bus, t] of this.storedTouches) out[String(bus)] = t
        for (const [bus, t] of Object.entries(this.deps.getBusTouches?.() ?? {})) {
            out[bus] = Math.max(t, out[bus] ?? 0)
        }
        return out
    }

    /** Fold a stored desk-sync into memory: records, generation and freeze windows. */
    private absorb(doc: DeskSync | null): void {
        if (!doc) return
        this.lastGeneration = Math.max(this.lastGeneration, doc.generation ?? 0)
        for (const w of doc.freezeWindows ?? []) {
            if (w && Number.isFinite(w.from) && Number.isFinite(w.until) && w.until > (this.freezeWindows.get(w.from) ?? 0)) {
                this.freezeWindows.set(w.from, w.until)
            }
        }
        for (const [bus, t] of Object.entries(doc.busTouched ?? {})) {
            const n = Number(bus)
            if (Number.isFinite(n) && Number.isFinite(t) && t > (this.storedTouches.get(n) ?? 0)) this.storedTouches.set(n, t)
        }
        for (const l of doc.loads ?? []) {
            if (!l || typeof l.loadId !== "string") continue
            if (isTerminal(l.status)) {
                // A stored terminal status is final, whoever wrote it.
                this.results.set(l.loadId, l)
            } else if (!this.results.has(l.loadId)) {
                // Someone else claimed it and never finished here: skipped, never resumed.
                // Not ours to advance in the store.
                this.results.set(l.loadId, { ...l, status: "skipped-late" })
            }
        }
    }

    /** The start-up read. Until it succeeds nothing is written to the desk or saved. */
    private async ensureRestored(): Promise<boolean> {
        if (this.restored) return true
        try {
            this.absorb(await this.deps.store.load())
            this.restored = true
        } catch (err) {
            this.log("[DeskSync] could not read desk-sync; writing nothing until it can be read:", err)
        }
        return this.restored
    }

    private buildItems(plan: DeskPlan): Item[] {
        const d = this.deps.desk
        const items: Item[] = []
        const seen = new Set<string>()
        for (const c of plan.channels) {
            if (!Number.isInteger(c.ch) || c.ch < 1 || c.ch > MAX_CH) continue
            const name = (c.name ?? "").slice(0, NAME_MAX)
            if (name && !seen.has(`ch:${c.ch}:name`)) {
                seen.add(`ch:${c.ch}:name`)
                items.push({
                    refuse: ASCII.test(name) ? undefined : "name has characters the desk cannot show",
                    target: `ch:${c.ch}:name`,
                    want: name,
                    read: () => d.queryChannelName(c.ch),
                    write: () => d.setChannelName(c.ch, name),
                })
            }
            if (this.writeColours && !seen.has(`ch:${c.ch}:color`)) {
                seen.add(`ch:${c.ch}:color`)
                items.push({
                    target: `ch:${c.ch}:color`,
                    want: c.color,
                    read: () => d.queryChannelColor(c.ch),
                    write: () => d.setChannelColor(c.ch, c.color),
                })
            }
        }
        for (const b of plan.buses) {
            if (!Number.isInteger(b.bus) || b.bus < 1 || b.bus > MAX_BUS) continue
            const name = (b.name ?? "").slice(0, NAME_MAX)
            if (name && !seen.has(`bus:${b.bus}:name`)) {
                seen.add(`bus:${b.bus}:name`)
                items.push({
                    refuse: ASCII.test(name) ? undefined : "name has characters the desk cannot show",
                    target: `bus:${b.bus}:name`,
                    want: name,
                    read: () => d.queryBusName(b.bus),
                    write: () => d.setBusName(b.bus, name),
                })
            }
            if (this.writeColours && !seen.has(`bus:${b.bus}:color`)) {
                seen.add(`bus:${b.bus}:color`)
                items.push({
                    target: `bus:${b.bus}:color`,
                    want: b.color,
                    read: () => d.queryBusColor(b.bus),
                    write: () => d.setBusColor(b.bus, b.color),
                })
            }
        }
        return items
    }

    private async pass(reason: string): Promise<void> {
        if (!this.canRun()) return
        if (!(await this.ensureRestored())) {
            this.scheduleWake([this.now() + LOAD_RETRY_MS])
            return
        }
        const { plan, error } = this.evaluate()
        this.passRaw = this.latestRaw
        if (plan) this.lastGoodPlan = plan
        this.wakes = []
        this.planError = error
        if (this.saveLatched) await this.publish(plan, "writing", [], this.lastGeneration) // probe; clears the latch on success
        if (error) {
            // Fail closed: the newest plan is rejected, so write nothing, not even names.
            await this.publish(null, "differences", [], this.lastGeneration)
            return
        }
        if (!plan) return
        this.hasRun = true
        const start = this.now()
        this.log(`[DeskSync] pass (${reason}) generation ${plan.generation}${this.isFrozen(start) ? " FROZEN" : ""}`)

        const out: DeskSyncItem[] = []
        let wrote = false
        let preparing: Promise<boolean> | null = null
        // Before the first write of a pass, save the freeze windows seen so a restart keeps them.
        const prepareWrites = async (): Promise<boolean> => {
            preparing ??= this.publish(plan, "writing", [], this.lastGeneration)
            await preparing
            return this.restored && !this.windowsDirty && this.canWrite()
        }
        const tasks = this.buildItems(plan).map((item) => async () => {
            const readSafe = async (): Promise<DeskSyncValue | null> => {
                try {
                    return await item.read()
                } catch {
                    return null
                }
            }
            let got = await readSafe()
            if (same(item.want, got)) {
                out.push({ target: item.target, want: item.want, got, status: "ok" })
                return
            }
            if (item.refuse) {
                out.push({ target: item.target, want: item.want, got, status: "mismatch", reason: item.refuse })
                return
            }
            // First write, then one bounded retry; lease, socket and freeze are re-checked before each write.
            for (let attempt = 0; attempt < 2 && !same(item.want, got); attempt++) {
                if (!this.canWrite()) break
                if (!(await prepareWrites()) || !this.canWrite()) break // re-checked synchronously before the write
                item.write()
                wrote = true
                got = await readSafe()
            }
            out.push({
                target: item.target,
                want: item.want,
                got,
                status: same(item.want, got) ? "ok" : got === null ? "unconfirmed" : "mismatch",
            })
        })
        await runPooled(tasks, MAX_IN_FLIGHT)
        out.sort((a, b) => (a.target < b.target ? -1 : a.target > b.target ? 1 : 0))

        // Usual-mix loads.
        const wakes = this.wakes
        for (const load of plan.loads) {
            const key = keyOf(load)
            if (this.results.has(key)) continue
            const t = this.now()
            if (t < load.notBefore) {
                wakes.push(load.notBefore)
                continue
            }
            const settle = (status: DeskSyncLoad["status"]) => {
                this.results.set(key, { loadId: key, status, clamped: 0, notAfter: load.notAfter })
                this.mine.add(key)
            }
            const retryLater = () => {
                if (t < load.notAfter) wakes.push(t + LOAD_RETRY_MS)
            }
            if (t > load.notAfter) {
                settle("skipped-late")
                continue
            }
            // A restarted bridge never loads into a window that was already open.
            if (load.notBefore < this.startedAt) {
                settle("skipped-late")
                continue
            }
            // Not started unless it can finish before any write freeze begins.
            if (this.isFrozen(t + LOAD_TIME_ALLOWANCE_MS)) {
                settle("skipped-late")
                continue
            }
            if (!this.canWrite()) continue
            if (this.saveLatched) {
                retryLater()
                continue
            }
            if (this.touchedSince(load.bus, load.notBefore)) {
                settle("skipped-touched")
                if (!(await this.publish(plan, "writing", out, this.lastGeneration))) {
                    wakes.push(this.now() + LOAD_RETRY_MS)
                    break
                }
                continue
            }
            // Fresh server read: any bridge that recorded this load stops us (lease bounces, other hosts).
            try {
                this.absorb(await this.deps.store.load())
            } catch (err) {
                this.log("[DeskSync] fresh desk-sync read failed; load not started:", err)
                retryLater()
                continue
            }
            if (this.results.has(key)) continue
            if (!this.canWrite()) continue
            if (!(await prepareWrites())) {
                retryLater()
                continue
            }
            // Hand-set rule again, right before the claim (after the awaits above).
            if (this.touchedSince(load.bus, load.notBefore)) {
                settle("skipped-touched")
                if (!(await this.publish(plan, "writing", out, this.lastGeneration))) {
                    wakes.push(this.now() + LOAD_RETRY_MS)
                    break
                }
                continue
            }
            // Claim it (compare-and-set on the load key) BEFORE the first console write.
            let claimed = false
            try {
                claimed = await this.deps.store.claimLoad(key, load.notAfter)
            } catch (err) {
                this.saveLatched = true
                this.log("[DeskSync] could not claim load; not started:", err)
                retryLater()
                continue
            }
            if (!claimed) {
                // Someone else holds it; the next fresh read shows what they recorded.
                continue
            }
            this.results.set(key, { loadId: key, status: "started", clamped: 0, notAfter: load.notAfter })
            this.mine.add(key)
            let res: DeskSyncLoad
            try {
                res = (await this.applyLoad(load)) ?? { loadId: load.loadId, status: "failed", clamped: 0 }
            } catch (err) {
                // Lease, socket or freeze hit mid-load. It stays unfinished: never resumed.
                this.log(`[DeskSync] load ${load.loadId} interrupted:`, err)
                res = { loadId: load.loadId, status: "failed", clamped: 0 }
            }
            this.results.set(key, { ...res, loadId: key, notAfter: load.notAfter })
            wrote = true
            // Persist before the next load; if that fails, no further load starts until a save succeeds.
            if (!(await this.publish(plan, "writing", out, this.lastGeneration))) {
                wakes.push(this.now() + LOAD_RETRY_MS)
                break
            }
        }

        if (wrote) {
            try {
                await this.deps.onWritten?.()
            } catch (err) {
                this.log("[DeskSync] onWritten failed:", err)
            }
        }
        if (this.passRaw !== this.latestRaw) {
            // A newer plan arrived mid-pass: the rerun handles it; nothing stale is published.
            this.scheduleWake(wakes)
            return
        }
        this.lastGeneration = plan.generation
        const frozen = this.isFrozen(start) || this.isFrozen(this.now())
        const allOk = out.every((i) => i.status === "ok")
        const phase = frozen ? "frozen" : allOk ? "confirmed" : "differences"
        await this.publish(plan, phase, out, plan.generation)
        this.scheduleWake(wakes)
    }

    private scheduleWake(wakes: number[]): void {
        if (this.wakeTimer) clearTimeout(this.wakeTimer)
        this.wakeTimer = null
        if (wakes.length === 0 || !this.enabled) return
        const delay = Math.min(Math.max(Math.min(...wakes) - this.now(), 0) + 250, 2 ** 31 - 1)
        this.wakeTimer = setTimeout(() => void this.run("load-window"), delay)
        ;(this.wakeTimer as { unref?: () => void }).unref?.()
    }

    /** Returns false if the document could not be saved. Only called after the start-up read. */
    private async publish(
        plan: DeskPlan | null,
        phase: DeskSync["phase"],
        items: DeskSyncItem[],
        generation: number,
    ): Promise<boolean> {
        if (!this.restored) return false
        const loads = (plan?.loads ?? []).map((l) => this.results.get(keyOf(l))).filter((l): l is DeskSyncLoad => !!l)
        const now = this.now()
        const doc: DeskSync = {
            generation,
            at: now,
            phase,
            items,
            loads,
            bridgeVersion: this.deps.bridgeVersion ?? "unknown",
            freezeWindows: [...this.freezeWindows].filter(([, until]) => until > now).map(([from, until]) => ({ from, until })),
            busTouched: this.currentTouches(),
        }
        if (this.planError) doc.error = this.planError
        try {
            await this.deps.store.save(doc, {
                advance: [...this.mine],
                keep: (plan ?? this.lastGoodPlan)?.loads.map(keyOf) ?? [],
                holdsLease: this.deps.isActive(),
            })
            this.saveLatched = false
            this.windowsDirty = false
            return true
        } catch (err) {
            this.saveLatched = true
            this.log("[DeskSync] publishing desk-sync failed:", err)
            return false
        }
    }

    /**
     * Apply one usual-mix load: read the bus fresh, mute and pull down first,
     * then ramp the rest up in RAMP_STEPS steps RAMP_STEP_MS apart, then read
     * back. Every target is clamped again by the ceilings. Throws if the lease
     * or socket is lost (the caller leaves the load unmarked so it resumes).
     */
    private async applyLoad(load: DeskLoad): Promise<DeskSyncLoad | null> {
        const d = this.deps.desk
        const bus = load.bus
        if (!Number.isInteger(bus) || bus < 1 || bus > MAX_BUS || !this.deps.getMonitorBuses().includes(bus)) {
            return { loadId: load.loadId, status: "failed", clamped: 0 }
        }
        const ceilings = this.deps.getCeilings()
        let clamped = 0
        const byCh = new Map<number, { ch: number; level: number; on: boolean }>()
        for (const t of load.targets) {
            if (!Number.isInteger(t.ch) || t.ch < 1 || t.ch > MAX_CH || !Number.isFinite(t.level)) continue
            const r = clampToCeiling(ceilings, "send", clamp01(t.level), bus, t.ch)
            byCh.set(t.ch, { ch: t.ch, level: r.value, on: t.on })
        }
        // Count clamps once per target after dedupe.
        for (const t of load.targets) {
            if (byCh.has(t.ch) && clamp01(t.level) > clampToCeiling(ceilings, "send", 1, bus, t.ch).value) clamped++
        }
        const wants = [...byCh.values()]
        const guard = () => {
            if (!this.canWrite()) throw new Error("lease, console or freeze stopped the load")
        }

        // Fresh read. A send that cannot be read is left alone and counts as unconfirmed.
        const cur = new Map<number, { level: number; on: boolean }>()
        let unread = 0
        await runPooled(
            wants.map((w) => async () => {
                try {
                    const [level, on] = await Promise.all([d.querySendLevel(w.ch, bus), d.querySendOn(w.ch, bus)])
                    cur.set(w.ch, { level, on })
                } catch {
                    unread++
                }
            }),
            MAX_IN_FLIGHT,
        )
        if (unread > MAX_UNCONFIRMED_SENDS) {
            return { loadId: load.loadId, status: "failed", clamped }
        }
        const live = wants.filter((w) => cur.has(w.ch))
        // A load with nothing to apply is never 'applied'.
        if (live.length === 0) return { loadId: load.loadId, status: "failed", clamped }

        // 1. Mutes and pull-downs. Hand-set rule once more, right before the first send write.
        guard()
        if (this.touchedSince(bus, load.notBefore)) return { loadId: load.loadId, status: "skipped-touched", clamped }
        const unmute: Array<{ ch: number }> = []
        const ramp: Array<{ ch: number; start: number; end: number }> = []
        for (const w of live) {
            const c = cur.get(w.ch)!
            if (!w.on) {
                if (c.on) { guard(); d.setSendOn(w.ch, bus, false) }
                continue
            }
            const start = Math.min(c.level, w.level)
            if (w.level < c.level - LEVEL_TOLERANCE) { guard(); d.setSendLevel(w.ch, bus, w.level) }
            if (!c.on) unmute.push({ ch: w.ch })
            if (w.level > start + LEVEL_TOLERANCE) ramp.push({ ch: w.ch, start, end: w.level })
        }

        // 2. Unmute (at a level no higher than before), then ramp up.
        guard()
        for (const u of unmute) { guard(); d.setSendOn(u.ch, bus, true) }
        for (let i = 1; i <= RAMP_STEPS; i++) {
            guard()
            for (const r of ramp) { guard(); d.setSendLevel(r.ch, bus, r.start + ((r.end - r.start) * i) / RAMP_STEPS) }
            if (i < RAMP_STEPS) await this.sleep(RAMP_STEP_MS)
        }

        // 3. Read back.
        let bad = unread
        await runPooled(
            live.map((w) => async () => {
                try {
                    const on = await d.querySendOn(w.ch, bus)
                    if (on !== w.on) {
                        bad++
                        return
                    }
                    if (w.on) {
                        const level = await d.querySendLevel(w.ch, bus)
                        if (Math.abs(level - w.level) > LEVEL_TOLERANCE) bad++
                    }
                } catch {
                    bad++
                }
            }),
            MAX_IN_FLIGHT,
        )
        return { loadId: load.loadId, status: bad > MAX_UNCONFIRMED_SENDS ? "failed" : "applied", clamped }
    }
}

/** Firestore-backed store for `monitor-live/desk-sync` (Admin SDK, transactions). */
export function createFirestoreDeskSyncStore(db: Firestore, now: () => number = Date.now): DeskSyncStore {
    const ref = () => db.doc("monitor-live/desk-sync")
    return {
        async load() {
            const snap = await ref().get()
            return snap.exists ? (snap.data() as DeskSync) : null
        },
        async save(doc, opts) {
            await db.runTransaction(async (tx) => {
                const snap = await tx.get(ref())
                tx.set(ref(), mergeDeskSync(snap.exists ? (snap.data() as DeskSync) : null, doc, opts, now()))
            })
        },
        async claimLoad(loadId, notAfter) {
            return db.runTransaction(async (tx) => {
                const snap = await tx.get(ref())
                const next = claimInto(snap.exists ? (snap.data() as DeskSync) : null, loadId, notAfter, now())
                if (!next) return false
                tx.set(ref(), next)
                return true
            })
        },
    }
}
