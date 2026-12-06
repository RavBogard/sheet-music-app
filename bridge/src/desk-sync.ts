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
    parseDeskPlan,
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

export const SERVICE_LENGTH_MS = 2 * 60 * 60 * 1000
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

export interface DeskSyncStore {
    load(): Promise<DeskSync | null>
    save(doc: DeskSync): Promise<void>
}

export interface DeskSyncDeps {
    desk: DeskPort
    store: DeskSyncStore
    /** True while this bridge holds the lease. */
    isActive: () => boolean
    /** `config/monitor.ceilings`, raw. */
    getCeilings: () => unknown
    /** True if a send or master on the bus was set by command at or after `sinceMs`. */
    wasBusTouchedSince: (bus: number, sinceMs: number) => boolean
    now?: () => number
    sleep?: (ms: number) => Promise<void>
    bridgeVersion?: string
    writeColours?: boolean
    /** Called after a pass that wrote something (publishes fresh state). */
    onWritten?: () => Promise<void> | void
    log?: (msg: string, err?: unknown) => void
}

type Item = {
    target: string
    want: DeskSyncValue
    read: () => Promise<DeskSyncValue>
    write: () => void
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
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

export class DeskSyncReconciler {
    private plan: DeskPlan | null = null
    private enabled = false
    private running = false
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
        this.sleep = deps.sleep ?? defaultSleep
        this.writeColours = deps.writeColours ?? DESK_SYNC_WRITE_COLOURS
        this.log = deps.log ?? ((m, e) => console.warn(m, e ?? ""))
    }

    /** Called with the raw desk-plan doc on every change. */
    setPlan(raw: unknown): void {
        this.plan = parseDeskPlan(raw)
        if (this.enabled) void this.run("plan-changed")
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

    stop(): void {
        this.enabled = false
        if (this.wakeTimer) clearTimeout(this.wakeTimer)
        this.wakeTimer = null
    }

    /** Never throws. Overlapping calls fold into one follow-up pass. */
    async run(reason: string): Promise<void> {
        if (!this.enabled) return
        if (this.running) {
            this.rerun = true
            return
        }
        this.running = true
        try {
            do {
                this.rerun = false
                await this.pass(reason)
            } while (this.rerun)
        } catch (err) {
            this.log("[DeskSync] pass failed:", err)
        } finally {
            this.running = false
        }
    }

    private canWrite(): boolean {
        return this.deps.isActive() && this.deps.desk.isConnected()
    }

    private async restoreResults(): Promise<void> {
        if (this.restored) return
        try {
            const doc = await this.deps.store.load()
            if (doc) {
                this.lastGeneration = doc.generation ?? 0
                for (const l of doc.loads ?? []) {
                    if (l && typeof l.loadId === "string") this.results.set(l.loadId, l)
                }
            }
            this.restored = true
        } catch (err) {
            this.log("[DeskSync] could not read previous desk-sync (continuing):", err)
        }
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
        const plan = this.plan
        if (!plan || !this.canWrite()) return
        await this.restoreResults()
        this.hasRun = true
        const start = this.now()
        const frozen = start >= plan.freezeAtMs && start < plan.freezeAtMs + SERVICE_LENGTH_MS
        this.log(`[DeskSync] pass (${reason}) generation ${plan.generation}${frozen ? " FROZEN" : ""}`)

        const out: DeskSyncItem[] = []
        let wrote = false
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
            if (!frozen && this.canWrite()) {
                if (!wrote) {
                    wrote = true
                    await this.publish(plan, "writing", [], this.lastGeneration)
                }
                // First write, then one bounded retry.
                for (let attempt = 0; attempt < 2 && !same(item.want, got); attempt++) {
                    item.write()
                    got = await readSafe()
                }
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

        // Usual-mix loads (never while frozen).
        const wakes: number[] = []
        for (const load of plan.loads) {
            if (this.results.has(load.loadId)) continue
            const t = this.now()
            if (t < load.notBefore) {
                wakes.push(load.notBefore)
                continue
            }
            if (t > load.notAfter) {
                this.results.set(load.loadId, { loadId: load.loadId, status: "skipped-late", clamped: 0 })
                continue
            }
            if (frozen || !this.canWrite()) continue
            if (this.deps.wasBusTouchedSince(load.bus, load.notBefore)) {
                this.results.set(load.loadId, { loadId: load.loadId, status: "skipped-touched", clamped: 0 })
                continue
            }
            try {
                const res = await this.applyLoad(load)
                if (res) {
                    this.results.set(load.loadId, res)
                    wrote = true
                }
            } catch (err) {
                // Lease or socket lost mid-load: not marked, so the next run resumes it.
                this.log(`[DeskSync] load ${load.loadId} interrupted:`, err)
            }
        }

        if (wrote) {
            try {
                await this.deps.onWritten?.()
            } catch (err) {
                this.log("[DeskSync] onWritten failed:", err)
            }
        }
        this.lastGeneration = plan.generation
        const allOk = out.every((i) => i.status === "ok")
        await this.publish(plan, frozen ? "frozen" : allOk ? "confirmed" : "differences", out, plan.generation)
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

    private async publish(
        plan: DeskPlan,
        phase: DeskSync["phase"],
        items: DeskSyncItem[],
        generation: number,
    ): Promise<void> {
        const loads = plan.loads.map((l) => this.results.get(l.loadId)).filter((l): l is DeskSyncLoad => !!l)
        try {
            await this.deps.store.save({
                generation,
                at: this.now(),
                phase,
                items,
                loads,
                bridgeVersion: this.deps.bridgeVersion ?? "unknown",
            })
        } catch (err) {
            this.log("[DeskSync] publishing desk-sync failed:", err)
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
        if (!Number.isInteger(bus) || bus < 1 || bus > MAX_BUS) {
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
            if (!this.canWrite()) throw new Error("lease or console lost during load")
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

        // 1. Mutes and pull-downs.
        guard()
        const unmute: Array<{ ch: number }> = []
        const ramp: Array<{ ch: number; start: number; end: number }> = []
        for (const w of live) {
            const c = cur.get(w.ch)!
            if (!w.on) {
                if (c.on) d.setSendOn(w.ch, bus, false)
                continue
            }
            const start = Math.min(c.level, w.level)
            if (w.level < c.level - LEVEL_TOLERANCE) d.setSendLevel(w.ch, bus, w.level)
            if (!c.on) unmute.push({ ch: w.ch })
            if (w.level > start + LEVEL_TOLERANCE) ramp.push({ ch: w.ch, start, end: w.level })
        }

        // 2. Unmute (at a level no higher than before), then ramp up.
        guard()
        for (const u of unmute) d.setSendOn(u.ch, bus, true)
        for (let i = 1; i <= RAMP_STEPS; i++) {
            guard()
            for (const r of ramp) d.setSendLevel(r.ch, bus, r.start + ((r.end - r.start) * i) / RAMP_STEPS)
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

/** Firestore-backed store for `monitor-live/desk-sync` (Admin SDK). */
export function createFirestoreDeskSyncStore(db: Firestore): DeskSyncStore {
    const ref = () => db.doc("monitor-live/desk-sync")
    return {
        async load() {
            const snap = await ref().get()
            return snap.exists ? (snap.data() as DeskSync) : null
        },
        async save(doc) {
            await ref().set(doc)
        },
    }
}
