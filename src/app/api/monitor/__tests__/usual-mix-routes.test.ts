// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextResponse } from "next/server"

/**
 * Slice C routes: POST /api/monitor/mixes/recall with source "usual" (load my
 * usual mix) and POST /api/monitor/usual-mix (save it). Own wedge only, from
 * an active grant; an engineer gets no one else's mix. The stage plan store and
 * the roles are faked; the Firestore stand-in is path keyed.
 */

const h = vi.hoisted(() => ({
    roles: {} as Record<string, { effectiveRole: string | null; soundEngineer: boolean }>,
    db: null as unknown,
}))
vi.mock("@/lib/org/access", () => ({
    getTenantAccess: vi.fn(async (uid: string) => h.roles[uid] ?? { effectiveRole: null, soundEngineer: false }),
}))
vi.mock("@/lib/api-wrapper", () => ({
    // Runs the route's own zod schema like the real wrapper, so a bad body is a 400.
    createApiHandler: (fn: (ctx: unknown) => unknown, opts?: { schema?: { safeParse: (v: unknown) => { success: boolean; data?: unknown } } }) => async (ctx: { body?: unknown }) => {
        if (opts?.schema) {
            const parsed = opts.schema.safeParse(ctx.body)
            if (!parsed.success) return NextResponse.json({ error: "invalid body" }, { status: 400 })
            ctx.body = parsed.data
        }
        return fn(ctx)
    },
}))
vi.mock("@/lib/org/mixer", async (orig) => ({ ...(await orig<typeof import("@/lib/org/mixer")>()), mixerOn: vi.fn(async () => true) }))
vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => h.db }))
vi.mock("@/lib/stage/store", async () => {
    const { testItems } = await import("@/lib/stage/__tests__/fixtures")
    const snapshot = { items: testItems(), people: { "p-keys": { name: "Rae", userId: "rae" } }, extraInputs: [], notes: {} }
    return {
        getPlan: vi.fn(async (_db: unknown, _org: string, setlistId: string) =>
            setlistId === "s1" ? { setlistId: "s1", roomId: "room-1", status: "final", revision: 1, ...snapshot, finalSnapshot: snapshot } : null,
        ),
        getRoom: vi.fn(async () => (await import("@/lib/stage/__tests__/fixtures")).testRoom()),
        planSnapshot: (p: unknown) => p,
    }
})

type Data = Record<string, unknown>
class Fake {
    docs = new Map<string, Data>()
    private seq = 0
    collection(path: string) {
        return new Coll(this, path)
    }
    doc(path: string) {
        return new Doc(this, path)
    }
    nextId() {
        return `id${++this.seq}`
    }
    batch() {
        const ops: Array<() => void> = []
        return { set: (ref: Doc, data: Data) => void ops.push(() => this.docs.set(ref.path, { ...data })), commit: async () => ops.forEach((o) => o()) }
    }
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn({ get: (ref: Doc) => ref.get(), set: (ref: Doc, data: Data) => void this.docs.set(ref.path, { ...data }) })
    }
    under(path: string) {
        return [...this.docs.entries()].filter(([p]) => p.startsWith(`${path}/`) && !p.slice(path.length + 1).includes("/"))
    }
}
class Doc {
    constructor(readonly db: Fake, readonly path: string) {}
    get id() {
        return this.path.split("/").pop()!
    }
    collection(name: string) {
        return new Coll(this.db, `${this.path}/${name}`)
    }
    async get() {
        const d = this.db.docs.get(this.path)
        return { exists: !!d, id: this.id, data: () => d, get: (f: string) => d?.[f] }
    }
    async set(data: Data) {
        this.db.docs.set(this.path, { ...data })
    }
}
class Coll {
    constructor(readonly db: Fake, readonly path: string) {}
    doc(id?: string) {
        return new Doc(this.db, `${this.path}/${id ?? this.db.nextId()}`)
    }
    async get() {
        const docs = this.db.under(this.path).map(([p, d]) => ({ id: p.split("/").pop()!, data: () => d, get: (f: string) => d[f] }))
        return { docs, empty: docs.length === 0 }
    }
}

const PENDING = "monitor-live/commands/pending"
const USUAL = "monitor-live/usual/people"
let db: Fake

beforeEach(() => {
    db = new Fake()
    h.db = db
    h.roles = {
        rae: { effectiveRole: "musician", soundEngineer: false },
        david: { effectiveRole: "musician", soundEngineer: false },
        daniel: { effectiveRole: "musician", soundEngineer: false },
        drew: { effectiveRole: "musician", soundEngineer: true },
    }
    const now = Date.now()
    const grant = (userId: string, positionId: string) => ({ userId, userName: userId, source: "stage-map", setlistId: "s1", planRevision: 1, positionId, startsAt: now - 60_000, expiresAt: now + 3_600_000 })
    db.docs.set("config/monitor", {
        monitorBuses: [1, 2, 3, 4, 5],
        busAssignments: {
            "1": [grant("david", "p-gtr"), grant("daniel", "p-vox")],
            "2": [grant("rae", "p-keys")],
            "3": [{ userId: "david", userName: "David" }],
        },
    })
    db.docs.set("monitor-live/state", {
        channels: [{ index: 5, name: "Keys" }],
        buses: [
            { index: 1, fader: 0.5, sends: [{ channelIndex: 3, level: 0.4, on: true }] },
            { index: 2, fader: 0.6, sends: [{ channelIndex: 5, level: 0.2, on: true }] },
            { index: 3, fader: 0.5, sends: [{ channelIndex: 5, level: 0.2, on: true }] },
        ],
        updatedAt: now,
    })
})

const post = async (path: "recall" | "usual", uid: string, body: unknown) => {
    const mod = path === "recall" ? await import("@/app/api/monitor/mixes/recall/route") : await import("@/app/api/monitor/usual-mix/route")
    const res = await (mod.POST as unknown as (c: unknown) => Promise<Response>)({ auth: { uid, orgId: "crc" }, body })
    return { status: res.status, json: (await res.json()) as Record<string, any> }
}
const saveUsual = (uid: string, extra: Record<string, unknown> = {}) => {
    db.docs.set(`${USUAL}/${uid}`, { meDb: -10, others: {}, updatedAt: 1000, updatedFrom: { setlistId: "s0", bus: 2 }, history: [], ...extra })
}

describe("recall with source usual", () => {
    it("a body with neither a snapshotId nor source usual is refused", async () => {
        expect((await post("recall", "rae", { busIndex: 2 })).status).toBe(400)
    })

    it("dry run on your own wedge plans your usual mix and writes nothing", async () => {
        saveUsual("rae")
        const r = await post("recall", "rae", { source: "usual", busIndex: 2 })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ ok: true, dryRun: true, busIndex: 2 })
        expect(r.json.changes).toHaveLength(1)
        expect(r.json.changes[0]).toMatchObject({ target: "send", channelIndex: 5, after: { level: 0.5 } })
        expect(db.under(PENDING)).toHaveLength(0)
    })

    it("a confirmed load writes ordinary commands under the musician's own uid", async () => {
        saveUsual("rae")
        const r = await post("recall", "rae", { source: "usual", busIndex: 2, dryRun: false })
        expect(r.json).toMatchObject({ ok: true, committed: true })
        const written = db.under(PENDING).map(([, d]) => d)
        expect(written.length).toBeGreaterThan(0)
        expect(written.every((c) => c.uid === "rae" && c.busIndex === 2)).toBe(true)
    })

    it("held to the wedge limit: a usual mix louder than the ceiling is lowered", async () => {
        saveUsual("rae", { meDb: 0 })
        const r = await post("recall", "rae", { source: "usual", busIndex: 2 })
        expect(r.json.changes[0].after.level).toBeLessThanOrEqual(0.7)
        expect(r.json.usual.heldAtLimit).toBe(1)
    })

    it("refused with no active grant on that bus, and not served to the engineer for someone else's wedge", async () => {
        saveUsual("rae")
        saveUsual("drew")
        // david owns buses 1 and 3, not 2
        expect((await post("recall", "david", { source: "usual", busIndex: 2 })).json.error.machine_code).toBe("monitor_bus_forbidden")
        // the engineer may ride bus 2, but is not in its grant
        const drew = await post("recall", "drew", { source: "usual", busIndex: 2, dryRun: false })
        expect(drew.status).toBe(403)
        expect(drew.json.error.machine_code).toBe("usual_mix_no_grant")
        expect(db.under(PENDING)).toHaveLength(0)
    })

    it("an expired grant is no grant", async () => {
        saveUsual("rae")
        const cfg = db.docs.get("config/monitor")! as { busAssignments: Record<string, Array<Record<string, unknown>>> }
        cfg.busAssignments["2"][0].expiresAt = Date.now() - 1
        const r = await post("recall", "rae", { source: "usual", busIndex: 2 })
        expect(r.status).toBe(403)
    })

    it("a hand-assigned wedge has no plan behind it; no usual mix yet is a plain 404", async () => {
        saveUsual("david")
        expect((await post("recall", "david", { source: "usual", busIndex: 3 })).json.error.machine_code).toBe("usual_mix_no_plan")
        expect((await post("recall", "rae", { source: "usual", busIndex: 2 })).json.error.machine_code).toBe("usual_mix_none")
    })
})

describe("save my usual mix", () => {
    it("stores the live levels on your own wedge as the newest, keeping the old one in history", async () => {
        saveUsual("rae", { updatedAt: 1000 })
        const r = await post("usual", "rae", { busIndex: 2 })
        expect(r.json).toMatchObject({ ok: true, busIndex: 2 })
        const stored = db.docs.get(`${USUAL}/rae`) as { meDb: number; history: unknown[]; updatedFrom: { setlistId: string; bus: number } }
        expect(stored.meDb).toBeCloseTo(-38, 0) // fader position 0.2 on the desk's law
        expect(stored.updatedFrom).toEqual({ setlistId: "s1", bus: 2 })
        expect(stored.history).toHaveLength(1)
    })

    it("refused when the desk is not connected", async () => {
        const st = db.docs.get("monitor-live/state")!
        st.x32Connected = false
        const r = await post("usual", "rae", { busIndex: 2 })
        expect(r.json.error.machine_code).toBe("monitor_state_unavailable")
        expect(db.docs.has(`${USUAL}/rae`)).toBe(false)
    })

    it("only your own wedge, and not a shared one", async () => {
        expect((await post("usual", "david", { busIndex: 2 })).json.error.machine_code).toBe("usual_mix_no_grant")
        const shared = await post("usual", "david", { busIndex: 1 })
        expect(shared.status).toBe(409)
        expect(shared.json.error.machine_code).toBe("usual_mix_shared_wedge")
        expect(db.docs.has(`${USUAL}/david`)).toBe(false)
    })
})
