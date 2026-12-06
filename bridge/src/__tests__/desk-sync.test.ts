import { describe, it, expect, afterEach } from "vitest"
import {
    DeskSyncReconciler,
    DESK_SYNC_WRITE_COLOURS,
    RAMP_STEP_MS,
    FREEZE_AFTER_START_MS,
    type DeskPort,
    type DeskSyncStore,
} from "../desk-sync"
import type { DeskPlan, DeskSync } from "../desk-types"

/** In-memory console. Records every write in order; can ignore writes to chosen targets. */
class FakeDesk implements DeskPort {
    connected = true
    chNames = new Map<number, string>()
    busNames = new Map<number, string>()
    chColors = new Map<number, number>()
    busColors = new Map<number, number>()
    sends = new Map<string, { level: number; on: boolean }>()
    writes: string[] = []
    stuck = new Set<string>()
    onNameWrite: (() => void) | null = null
    /** Throw from the Nth send write onward (simulates losing the console mid-load). */
    failSendWritesAfter = Infinity
    private sendWrites = 0

    isConnected() { return this.connected }
    async queryChannelName(ch: number) { return this.chNames.get(ch) ?? `Ch ${ch}` }
    async queryBusName(bus: number) { return this.busNames.get(bus) ?? `Bus ${bus}` }
    async queryChannelColor(ch: number) { return this.chColors.get(ch) ?? 0 }
    async queryBusColor(bus: number) { return this.busColors.get(bus) ?? 0 }
    setChannelName(ch: number, name: string) {
        this.writes.push(`ch:${ch}:name`)
        this.onNameWrite?.()
        if (!this.stuck.has(`ch:${ch}:name`)) this.chNames.set(ch, name)
    }
    setBusName(bus: number, name: string) {
        this.writes.push(`bus:${bus}:name`)
        this.busNames.set(bus, name)
    }
    setChannelColor(ch: number, c: number) { this.writes.push(`ch:${ch}:color`); this.chColors.set(ch, c) }
    setBusColor(bus: number, c: number) { this.writes.push(`bus:${bus}:color`); this.busColors.set(bus, c) }
    send(ch: number, bus: number) {
        const k = `${ch}:${bus}`
        if (!this.sends.has(k)) this.sends.set(k, { level: 0, on: true })
        return this.sends.get(k)!
    }
    async querySendLevel(ch: number, bus: number) { return this.send(ch, bus).level }
    async querySendOn(ch: number, bus: number) { return this.send(ch, bus).on }
    setSendLevel(ch: number, bus: number, v: number) {
        if (++this.sendWrites > this.failSendWritesAfter) throw new Error("console lost")
        this.writes.push(`level:${ch}:${bus}:${v.toFixed(3)}`)
        this.send(ch, bus).level = v
    }
    setSendOn(ch: number, bus: number, on: boolean) {
        if (++this.sendWrites > this.failSendWritesAfter) throw new Error("console lost")
        this.writes.push(`on:${ch}:${bus}:${on}`)
        this.send(ch, bus).on = on
    }
}

class MemStore implements DeskSyncStore {
    doc: DeskSync | null = null
    history: DeskSync[] = []
    failLoad = false
    /** Fail every save once a document with at least this many loads is saved. */
    failSaveWithLoads = Infinity
    async load() {
        if (this.failLoad) throw new Error("read failed")
        return this.doc
    }
    async save(d: DeskSync) {
        if (d.loads.length >= this.failSaveWithLoads) throw new Error("save failed")
        this.doc = d
        this.history.push(d)
    }
}

const FREEZE = 1_000_000
const plan = (over: Partial<DeskPlan> = {}): DeskPlan => ({
    generation: 3,
    setlistId: "sl1",
    planRevision: 2,
    serviceStartMs: FREEZE,
    freezeAtMs: FREEZE,
    channels: [
        { ch: 1, name: "Daniel Gtr", color: 3 },
        { ch: 7, name: "Sarah Vox", color: 5 },
    ],
    buses: [{ bus: 5, name: "Horn", color: 3 }],
    loads: [],
    ...over,
})

function setup(opts: { now?: number; desk?: FakeDesk; store?: MemStore; touched?: boolean; ceilings?: unknown; colours?: boolean; buses?: number[]; onSleep?: (c: { t: number }) => void } = {}) {
    const desk = opts.desk ?? new FakeDesk()
    const store = opts.store ?? new MemStore()
    const clock = { t: opts.now ?? 500_000 }
    const sleeps: number[] = []
    const r = new DeskSyncReconciler({
        desk,
        store,
        isActive: () => active.v,
        getMonitorBuses: () => opts.buses ?? [1, 2, 3, 4, 5, 6],
        getCeilings: () => opts.ceilings,
        wasBusTouchedSince: () => opts.touched ?? false,
        now: () => clock.t,
        sleep: async (ms) => { sleeps.push(ms); opts.onSleep?.(clock) },
        writeColours: opts.colours ?? false,
        log: () => {},
    })
    const active = { v: true }
    return { desk, store, r, clock, sleeps, active }
}

const live: DeskSyncReconciler[] = []
afterEach(() => { live.splice(0).forEach((r) => r.stop()) })

describe("desk sync: names", () => {
    it("converges from a mismatched desk and publishes confirmed", async () => {
        const { desk, store, r } = setup()
        live.push(r)
        desk.chNames.set(7, "Gtr 2")
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.chNames.get(1)).toBe("Daniel Gtr")
        expect(desk.chNames.get(7)).toBe("Sarah Vox")
        expect(desk.busNames.get(5)).toBe("Horn")
        expect(store.doc?.phase).toBe("confirmed")
        expect(store.doc?.generation).toBe(3)
        expect(store.doc?.items.every((i) => i.status === "ok")).toBe(true)
        expect(store.history.some((h) => h.phase === "writing")).toBe(true)
    })

    it("a second run writes nothing", async () => {
        const { desk, r } = setup()
        live.push(r)
        r.setPlan(plan())
        await r.runFirst()
        desk.writes.length = 0
        await r.run("two")
        expect(desk.writes).toEqual([])
    })

    it("writes only names while colour writing is off, and never touches buses outside the plan", async () => {
        expect(DESK_SYNC_WRITE_COLOURS).toBe(false)
        const { desk, r } = setup()
        live.push(r)
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.writes.every((w) => w.endsWith(":name"))).toBe(true)
        expect(desk.writes.filter((w) => w.startsWith("bus:")).every((w) => w === "bus:5:name")).toBe(true)
    })

    it("writes colours when the flag is on", async () => {
        const { desk, r } = setup({ colours: true })
        live.push(r)
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.chColors.get(7)).toBe(5)
        expect(desk.busColors.get(5)).toBe(3)
    })

    it("truncates names to 12 characters", async () => {
        const { desk, r } = setup()
        live.push(r)
        r.setPlan(plan({ channels: [{ ch: 2, name: "Averyveryverylongname", color: 0 }] }))
        await r.runFirst()
        expect(desk.chNames.get(2)).toBe("Averyveryver")
    })

    it("is frozen from the start time until the service has ended, writing nothing", async () => {
        const { desk, store, r, clock } = setup({ now: FREEZE })
        live.push(r)
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc?.phase).toBe("frozen")
        expect(store.doc?.items.some((i) => i.status === "mismatch")).toBe(true)
        clock.t = FREEZE + 3 * 60 * 60 * 1000 // still frozen: no plan end, so start + 4 h
        await r.run("t2")
        expect(desk.writes).toEqual([])
        clock.t = FREEZE + FREEZE_AFTER_START_MS
        await r.run("t3")
        expect(desk.writes.length).toBeGreaterThan(0)
    })

    it("reports a mismatch with both values after one retry", async () => {
        const { desk, store, r } = setup()
        live.push(r)
        desk.stuck.add("ch:7:name")
        r.setPlan(plan())
        await r.runFirst()
        const item = store.doc!.items.find((i) => i.target === "ch:7:name")!
        expect(item).toMatchObject({ want: "Sarah Vox", got: "Ch 7", status: "mismatch" })
        expect(desk.writes.filter((w) => w === "ch:7:name")).toHaveLength(2)
        expect(store.doc?.phase).toBe("differences")
    })

    it("does nothing without the lease or without a live console", async () => {
        const { desk, store, r, active } = setup()
        live.push(r)
        r.setPlan(plan())
        active.v = false
        await r.runFirst()
        active.v = true
        desk.connected = false
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc).toBeNull()
    })
})

describe("desk sync: usual-mix loads", () => {
    const load = (over = {}) => ({
        loadId: "sl1:2:5:u1",
        bus: 5,
        uid: "u1",
        notBefore: 500_000,
        notAfter: FREEZE,
        targets: [
            { ch: 1, level: 0.9, on: true }, // ramp up, clamped to 0.5
            { ch: 2, level: 0.2, on: true }, // pull down
            { ch: 3, level: 0.4, on: false }, // mute
        ],
        ...over,
    })
    const seed = (d: FakeDesk) => {
        d.sends.set("1:5", { level: 0.1, on: true })
        d.sends.set("2:5", { level: 0.6, on: true })
        d.sends.set("3:5", { level: 0.3, on: true })
    }

    it("pulls down and mutes first, ramps up in 5 steps 150 ms apart, clamps, reads back", async () => {
        const { desk, store, r, sleeps } = setup({ ceilings: { default: { send: 0.5, master: 0.7 } } })
        live.push(r)
        seed(desk)
        r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await r.runFirst()
        const sendWrites = desk.writes.filter((w) => w.startsWith("level:") || w.startsWith("on:"))
        const firstRamp = sendWrites.findIndex((w) => w.startsWith("level:1:5"))
        const downs = sendWrites.slice(0, firstRamp)
        expect(downs).toEqual(expect.arrayContaining(["on:3:5:false", "level:2:5:0.200"]))
        expect(sendWrites.slice(firstRamp).every((w) => w.startsWith("level:1:5"))).toBe(true)
        const ramp = sendWrites.slice(firstRamp).map((w) => Number(w.split(":")[3]))
        expect(ramp).toHaveLength(5)
        expect([...ramp].sort((a, b) => a - b)).toEqual(ramp)
        expect(ramp[4]).toBeCloseTo(0.5, 3)
        expect(sleeps).toEqual([RAMP_STEP_MS, RAMP_STEP_MS, RAMP_STEP_MS, RAMP_STEP_MS])
        expect(desk.send(1, 5).level).toBeCloseTo(0.5, 3)
        expect(desk.send(3, 5).on).toBe(false)
        expect(store.doc?.loads).toEqual([{ loadId: "sl1:2:5:u1", status: "applied", clamped: 1 }])
    })

    it("applies a load only once per loadId", async () => {
        const { desk, r } = setup()
        live.push(r)
        seed(desk)
        r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await r.runFirst()
        desk.writes.length = 0
        await r.run("again")
        expect(desk.writes).toEqual([])
    })

    it("skips a load when someone moved the bus by command", async () => {
        const { desk, store, r } = setup({ touched: true })
        live.push(r)
        seed(desk)
        r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc?.loads[0].status).toBe("skipped-touched")
    })

    it("skips a late load and waits for an early one", async () => {
        const late = setup({ now: 900_000 })
        live.push(late.r)
        seed(late.desk)
        late.r.setPlan(plan({ channels: [], buses: [], loads: [load({ notAfter: 800_000 })] }))
        await late.r.runFirst()
        expect(late.store.doc?.loads[0].status).toBe("skipped-late")
        expect(late.desk.writes).toEqual([])

        const early = setup({ now: 50_000 })
        live.push(early.r)
        seed(early.desk)
        early.r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await early.r.runFirst()
        expect(early.desk.writes).toEqual([])
        expect(early.store.doc?.loads).toEqual([])
    })

    it("resumes after a restart: not marked applied until read back, then done once", async () => {
        const store = new MemStore()
        const desk = new FakeDesk()
        seed(desk)
        desk.failSendWritesAfter = 2 // console lost partway through
        const a = setup({ desk, store })
        live.push(a.r)
        a.r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await a.r.runFirst()
        expect(store.doc?.loads ?? []).toEqual([])

        desk.failSendWritesAfter = Infinity
        const b = setup({ desk, store }) // a new process, same Firestore doc
        live.push(b.r)
        b.r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await b.r.runFirst()
        expect(store.doc?.loads[0].status).toBe("applied")
        expect(desk.send(2, 5).level).toBeCloseTo(0.2, 3)

        const c = setup({ desk, store }) // restarts again: already applied, writes nothing
        live.push(c.r)
        desk.writes.length = 0
        c.r.setPlan(plan({ channels: [], buses: [], loads: [load()] }))
        await c.r.runFirst()
        expect(desk.writes).toEqual([])
    })

    it("never writes a load while frozen", async () => {
        const { desk, r } = setup({ now: FREEZE + 1 })
        live.push(r)
        seed(desk)
        r.setPlan(plan({ channels: [], buses: [], loads: [load({ notAfter: FREEZE + 10 })] }))
        await r.runFirst()
        expect(desk.writes).toEqual([])
    })
})

describe("desk sync: review fixes", () => {
    const seed = (d: FakeDesk) => {
        d.sends.set("1:5", { level: 0.1, on: true })
        d.sends.set("2:5", { level: 0.6, on: true })
    }
    const ld = (over = {}) => ({
        loadId: "sl1:2:5:u1", bus: 5, uid: "u1", notBefore: 500_000, notAfter: FREEZE,
        targets: [{ ch: 1, level: 0.4, on: true }, { ch: 2, level: 0.2, on: true }],
        ...over,
    })
    const bare = (loads: unknown[]) => plan({ channels: [], buses: [], loads: loads as DeskPlan["loads"] })

    it("1: does not start a load that cannot finish before the freeze, even if notAfter is later", async () => {
        const { desk, store, r } = setup({ now: FREEZE - 5_000 })
        live.push(r)
        seed(desk)
        r.setPlan(bare([ld({ notAfter: FREEZE + 10_000 })]))
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc?.loads[0].status).toBe("skipped-late")
    })

    it("1: stops writing mid-ramp when the freeze begins", async () => {
        const { desk, store, r } = setup({ now: FREEZE - 60_000, onSleep: (c) => { c.t = FREEZE } })
        live.push(r)
        seed(desk)
        r.setPlan(bare([ld({ notAfter: FREEZE + 10_000, notBefore: FREEZE - 60_000 })]))
        await r.runFirst()
        const rampWrites = desk.writes.filter((w) => w.startsWith("level:1:5"))
        expect(rampWrites).toHaveLength(1) // first step only; the freeze hit during the first sleep
        expect(store.doc?.loads ?? []).toEqual([])
    })

    it("1: a name write stops when the freeze begins between read and retry", async () => {
        const { desk, r, clock } = setup()
        live.push(r)
        desk.stuck.add("ch:7:name")
        desk.onNameWrite = () => { clock.t = FREEZE }
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.writes.filter((w) => w === "ch:7:name")).toHaveLength(1)
    })

    it("2a: runs no loads until the previous desk-sync was read, but still writes names", async () => {
        const store = new MemStore()
        store.failLoad = true
        const { desk, r } = setup({ store })
        live.push(r)
        seed(desk)
        r.setPlan(plan({ loads: [ld()] }))
        await r.runFirst()
        expect(desk.writes.some((w) => w.startsWith("level:") || w.startsWith("on:"))).toBe(false)
        expect(desk.chNames.get(7)).toBe("Sarah Vox")
        store.failLoad = false
        await r.run("later")
        expect(store.doc?.loads[0].status).toBe("applied")
    })

    it("2b: saves each load before the next and runs no more after a failed save", async () => {
        const store = new MemStore()
        store.failSaveWithLoads = 1
        const { desk, r } = setup({ store })
        live.push(r)
        seed(desk)
        desk.sends.set("1:1", { level: 0.1, on: true })
        r.setPlan(bare([ld(), ld({ loadId: "sl1:2:1:u2", bus: 1, uid: "u2" })]))
        await r.runFirst()
        expect(desk.writes.some((w) => w.startsWith("level:1:1:"))).toBe(false)
        expect(desk.writes.some((w) => w.startsWith("level:1:5:"))).toBe(true)
    })

    it("2c: a restarted bridge never loads into a window that was already open", async () => {
        const { desk, store, r } = setup({ now: 700_000 }) // process starts after notBefore (500_000)
        live.push(r)
        seed(desk)
        r.setPlan(bare([ld()]))
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc?.loads[0].status).toBe("skipped-late")
    })

    it("4: a plan with any bad entry is rejected whole, the old plan stays, and the error shows", async () => {
        const { desk, store, r } = setup()
        live.push(r)
        r.setPlan(plan())
        await r.runFirst()
        desk.writes.length = 0
        r.setPlan({ ...plan({ generation: 9 }), channels: [{ ch: 1, name: "Ok", color: 0 }, { ch: 99, name: "Bad", color: 0 }] })
        await r.run("x")
        expect(desk.writes).toEqual([])
        expect(store.doc?.phase).toBe("differences")
        expect(store.doc?.error).toMatch(/channel/)
        expect(store.doc?.generation).toBe(3)
        r.setPlan(plan({ generation: 10 }))
        await r.run("y")
        expect(store.doc?.error).toBeUndefined()
        expect(store.doc?.generation).toBe(10)
    })

    it("4: a bad target rejects the plan; a load with no targets is never applied", async () => {
        const bad = setup()
        live.push(bad.r)
        bad.r.setPlan({ ...bare([ld()]), loads: [{ ...ld(), targets: [{ ch: 1, level: 7, on: true }] }] })
        await bad.r.runFirst()
        expect(bad.store.doc?.error).toBeTruthy()

        const { desk, store, r } = setup()
        live.push(r)
        seed(desk)
        r.setPlan(bare([ld({ targets: [] })]))
        await r.runFirst()
        expect(store.doc?.loads[0].status).toBe("failed")
    })

    it("5: a bus that is not a monitor bus is rejected and nothing is written for it", async () => {
        const { desk, store, r } = setup({ buses: [1, 2, 3, 4] })
        live.push(r)
        seed(desk)
        r.setPlan(plan({ buses: [{ bus: 9, name: "Nope", color: 0 }] }))
        await r.runFirst()
        expect(desk.writes).toEqual([])
        expect(store.doc?.error).toMatch(/bus 9/)
        r.setPlan(bare([ld()])) // bus 5 is outside [1..4] too
        await r.run("x")
        expect(desk.writes).toEqual([])
    })

    it("7: a newer plan published during the service does not lift the freeze", async () => {
        const { desk, r, clock } = setup()
        live.push(r)
        r.setPlan(plan())
        clock.t = FREEZE + 1
        r.setPlan(plan({ generation: 4, freezeAtMs: FREEZE + 10 * 3_600_000, serviceStartMs: FREEZE + 10 * 3_600_000 }))
        await r.runFirst()
        expect(desk.writes).toEqual([])
    })

    it("7: uses the plan's own service end when it carries one", async () => {
        const { desk, r, clock } = setup({ now: FREEZE + 1 })
        live.push(r)
        r.setPlan(plan({ serviceEndMs: FREEZE + 60_000 }))
        await r.runFirst()
        expect(desk.writes).toEqual([])
        clock.t = FREEZE + 60_000
        await r.run("after")
        expect(desk.writes.length).toBeGreaterThan(0)
    })

    it("8: a non-ASCII name is never written and is reported with a reason", async () => {
        const { desk, store, r } = setup()
        live.push(r)
        r.setPlan(plan({ channels: [{ ch: 3, name: "S\u00f6ren Gtr", color: 0 }] }))
        await r.runFirst()
        await r.run("again")
        expect(desk.writes.filter((w) => w === "ch:3:name")).toHaveLength(0)
        expect(store.doc?.items.find((i) => i.target === "ch:3:name")).toMatchObject({ status: "mismatch" })
        expect(store.doc?.items.find((i) => i.target === "ch:3:name")?.reason).toBeTruthy()
    })

    it("8: no retry write if the lease is lost after the first write", async () => {
        const { desk, r, active } = setup()
        live.push(r)
        desk.stuck.add("ch:7:name")
        desk.onNameWrite = () => { active.v = false }
        r.setPlan(plan())
        await r.runFirst()
        expect(desk.writes.filter((w) => w === "ch:7:name")).toHaveLength(1)
    })
})
