import { describe, it, expect, afterEach } from "vitest"
import {
    DeskSyncReconciler,
    DESK_SYNC_WRITE_COLOURS,
    RAMP_STEP_MS,
    SERVICE_LENGTH_MS,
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
    async load() { return this.doc }
    async save(d: DeskSync) { this.doc = d; this.history.push(d) }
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

function setup(opts: { now?: number; desk?: FakeDesk; store?: MemStore; touched?: boolean; ceilings?: unknown; colours?: boolean } = {}) {
    const desk = opts.desk ?? new FakeDesk()
    const store = opts.store ?? new MemStore()
    const clock = { t: opts.now ?? 500_000 }
    const sleeps: number[] = []
    const r = new DeskSyncReconciler({
        desk,
        store,
        isActive: () => active.v,
        getCeilings: () => opts.ceilings,
        wasBusTouchedSince: () => opts.touched ?? false,
        now: () => clock.t,
        sleep: async (ms) => { sleeps.push(ms) },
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
        clock.t = FREEZE + SERVICE_LENGTH_MS - 1
        await r.run("t2")
        expect(desk.writes).toEqual([])
        clock.t = FREEZE + SERVICE_LENGTH_MS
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
        notBefore: 100_000,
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
