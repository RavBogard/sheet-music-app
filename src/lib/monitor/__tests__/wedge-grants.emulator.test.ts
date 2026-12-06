import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, Timestamp } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { editStagePlan, finalizeStagePlan, saveStageLayout, saveStageRoom, setStagePlan } from "@/lib/mcp/tools/stage-maps"
import { reconcileWedgeGrants } from "@/lib/monitor/wedge-grants-server"
import { handAssignBus } from "@/lib/monitor/hand-assign"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { encodePoints } from "@/lib/stage/store"

/**
 * Wedge control from the plan against the Firestore emulator:
 *  - a Brothers Lazaroff finalize, even of a console-linked room, writes
 *    nothing to config/monitor or monitor-live/*;
 *  - the CRC reconcile writes stage-map grants only once their window is open,
 *    lets an active hand assignment hold its bus, stamps a legacy entry with a
 *    manual expiry instead of deleting it, drops expired entries, publishes the
 *    desk plan, and a second run writes nothing;
 *  - a failed schedule read changes nothing; no upcoming service gives an idle plan;
 *  - a Brothers Lazaroff plan in the schedule is never read as CRC's;
 *  - the panel's hand assignment goes through the server, one slot, timed.
 */
describe("wedge grants (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)
    const BL = "brotherslazaroff"
    const BL_LEADER = "bl-leader"
    type Any = Record<string, any>
    const ok = (r: unknown) => {
        expect((r as Any).ok, JSON.stringify(r)).toBe(true)
        return r as Any
    }

    // Saturday 2026-12-12, 10:00 CST; the service starts 11:00 CST.
    const NOW = Date.parse("2026-12-12T16:00:00Z")
    const START = "2026-12-12T17:00:00Z"
    const schedule = async () => [
        { setlistId: "s-crc", eventDate: "2026-12-12", startsAt: START },
        { setlistId: "s-bl", eventDate: "2026-12-12", startsAt: START },
    ]
    const MONITOR = {
        bridgeUrl: "wss://bridge.example",
        x32Address: "10.0.0.2",
        x32Port: 10023,
        monitorBuses: [1, 2, 3, 4, 5],
        busAssignments: {
            "4": [{ userId: "u-old", userName: "Old Hand" }],
            "2": [{ userId: "u-drew-pick", userName: "Sub", source: "manual", expiresAt: NOW + 3_600_000 }],
            "3": [{ userId: "u-gone", userName: "Gone", source: "stage-map", setlistId: "s-old", startsAt: 1, expiresAt: NOW - 1 }],
        },
    }

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-wedge-grants" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const col of ["memberships", "setlists", "scheduling_assignments", "stage_rooms", "stage_layouts", "stage_plans", "monitor-live", "mcp_confirm_spent"]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        await db().collection("config").doc("monitor").set(MONITOR)
    })

    it("a Brothers Lazaroff finalize of a console-linked room touches neither config/monitor nor monitor-live", async () => {
        await db().collection("memberships").doc(`${BL}__${BL_LEADER}`).set({ orgId: BL, uid: BL_LEADER, role: "band_leader", status: "active" })
        await db().collection("setlists").doc("s-bl").set({ orgId: BL, name: "Gig", eventDate: new Date(START), musicians: [] })
        const r = testRoom()
        const room = ok(await saveStageRoom(BL_LEADER, { name: r.name, base: r.base, patch: r.patch, consoleLinked: true, dryRun: false, force: true }, BL))
        const layout = ok(await saveStageLayout(BL_LEADER, { roomId: room.room.id, name: "Band", items: testItems(), dryRun: false, force: true }, BL))
        ok(await setStagePlan(BL_LEADER, { setlistId: "s-bl", layoutId: layout.layout.id, dryRun: false, force: true }, BL))
        ok(await editStagePlan(BL_LEADER, { setlistId: "s-bl", ops: [{ op: "set_person", itemId: "p-vox", person: { name: "Dana", userId: "u-dana" } }], expectedRev: 1, dryRun: false, force: true }, BL))
        const preview = ok(await finalizeStagePlan(BL_LEADER, { setlistId: "s-bl" }, BL))
        const done = ok(await finalizeStagePlan(BL_LEADER, { setlistId: "s-bl", confirmToken: preview.confirmToken }, BL, { send: vi.fn(async () => ({ sent: [] })) }))
        expect(done.wedges).toEqual({ status: "not_linked" })
        expect((await db().collection("config").doc("monitor").get()).data()).toEqual(MONITOR)
        expect((await db().collection("monitor-live").get()).size).toBe(0)
    })

    const seedCrcPlan = async () => {
        const room = { ...testRoom(), consoleLinked: true }
        await db().collection("stage_rooms").doc("room-1").set(encodePoints(room))
        const finalSnapshot = {
            items: testItems(),
            people: { "p-vox": { name: "Dana Cohen", userId: "u-dana" }, "p-gtr": { name: "Sam", userId: "u-sam" }, "p-keys": { name: "Rae", userId: "u-rae" } },
            extraInputs: [],
            notes: {},
        }
        const plan = { orgId: "crc", setlistId: "s-crc", roomId: "room-1", layoutId: "l", layoutName: "L", layoutRev: 1, items: [], people: {}, status: "final", revision: 2, finalSnapshot, finalAt: Timestamp.fromMillis(NOW - 86_400_000), shareId: "x".repeat(24), rev: 5 }
        await db().collection("stage_plans").doc("plan__s-crc").set(encodePoints(plan))
        // A Brothers Lazaroff plan for a setlist id that is in crc's schedule: never read as crc's.
        await db().collection("stage_rooms").doc("room-bl").set(encodePoints({ ...room, id: "room-bl", orgId: BL }))
        await db().collection("stage_plans").doc("plan__s-bl").set(encodePoints({ ...plan, orgId: BL, setlistId: "s-bl", roomId: "room-bl", finalSnapshot: { ...finalSnapshot, people: { "p-keys": { name: "X", userId: "u-bl" } } } }))
    }
    const deps = { loadSchedule: schedule, mixerEnabled: async () => true, timeZone: "America/Chicago" }
    const config = async () => (await db().collection("config").doc("monitor").get()).data()!

    it("the crc reconcile grants from the final plan, lets hand assignments win, stamps legacy entries, and is idempotent", async () => {
        await seedCrcPlan()
        const first = await reconcileWedgeGrants(db(), NOW, deps)
        expect(first.skipped).toBeUndefined()
        expect(first.services.map((s) => s.setlistId)).toEqual(["s-crc"])
        expect(first.overriddenBuses).toEqual([2]) // Drew's override holds bus 2 over Rae's grant
        expect(first.stampedLegacy.map((l) => [l.bus, l.userId])).toEqual([[4, "u-old"]])

        const cfg = await config()
        const bus1 = cfg.busAssignments["1"] as Any[]
        expect(bus1.map((a) => [a.userId, a.source])).toEqual([["u-dana", "stage-map"], ["u-sam", "stage-map"]])
        for (const a of bus1) {
            expect(typeof a.startsAt).toBe("number")
            expect(typeof a.expiresAt).toBe("number")
        }
        expect(cfg.busAssignments["2"]).toEqual(MONITOR.busAssignments["2"]) // Drew's override stays, untouched
        expect(cfg.busAssignments["3"]).toBeNull() // expired grant dropped
        expect(cfg.busAssignments["4"]).toEqual([{ userId: "u-old", userName: "Old Hand", source: "manual", expiresAt: first.stampedLegacy[0].expiresAt }])
        expect(first.stampedLegacy[0].expiresAt).toBeGreaterThan(NOW + 86_400_000 - 1)
        expect(JSON.stringify(cfg.busAssignments)).not.toContain("u-bl")

        const desk = (await db().collection("monitor-live").doc("desk-plan").get()).data()!
        expect(desk).toMatchObject({ generation: 1, setlistId: "s-crc", planRevision: 2, serviceStartMs: Date.parse(START) })
        expect(desk.channels.map((c: Any) => c.name)).toEqual(["Dana Vox", "Sam Gtr", "Rae Keys"])
        expect(desk.buses.map((b: Any) => b.bus)).toEqual([1]) // the held bus is left alone

        const second = await reconcileWedgeGrants(db(), NOW, deps)
        expect(second.changedBuses).toEqual([])
        expect(second.stampedLegacy).toEqual([])
        expect(second.deskPlan).toEqual({ generation: 1, changed: false, setlistId: "s-crc" })
    })

    it("a grant is written only once its window is open (06:00 local)", async () => {
        await seedCrcPlan()
        const early = Date.parse("2026-12-12T11:00:00Z") // 05:00 CST
        const before = await reconcileWedgeGrants(db(), early, deps)
        expect(before.granted).toBe(0)
        expect(before.notYetOpen).toBe(2)
        expect((await config()).busAssignments["1"]).toBeUndefined()
        const open = await reconcileWedgeGrants(db(), Date.parse("2026-12-12T12:00:00Z"), deps) // 06:00 CST
        expect(open.granted).toBe(2)
        expect(((await config()).busAssignments["1"] as Any[]).map((a) => a.userId)).toEqual(["u-dana", "u-sam"])
    })

    it("a failed schedule read aborts the run and changes nothing", async () => {
        await seedCrcPlan()
        const failing = { ...deps, loadSchedule: async () => { throw new Error("schedule unavailable") } }
        await expect(reconcileWedgeGrants(db(), NOW, failing)).rejects.toThrow("schedule unavailable")
        expect(await config()).toEqual(MONITOR)
        expect((await db().collection("monitor-live").doc("desk-plan").get()).exists).toBe(false)
    })

    it("with no upcoming service the desk plan goes idle (empty, generation bumped) once", async () => {
        await db().collection("monitor-live").doc("desk-plan").set({ generation: 4, freezeAtMs: 1, setlistId: "old", channels: [{ ch: 1, name: "Old", color: 1 }], buses: [], loads: [] })
        const none = { ...deps, loadSchedule: async () => [] }
        const r = await reconcileWedgeGrants(db(), NOW, none)
        expect(r.deskPlan).toEqual({ generation: 5, changed: true, setlistId: "", idle: "no_upcoming_service" })
        const desk = (await db().collection("monitor-live").doc("desk-plan").get()).data()!
        expect(desk).toMatchObject({ generation: 5, channels: [], buses: [], loads: [] })
        expect(typeof desk.freezeAtMs).toBe("number")
        expect(desk.serviceEndMs).toBeUndefined()
        expect((await reconcileWedgeGrants(db(), NOW + 900_000, none)).deskPlan).toMatchObject({ generation: 5, changed: false })
    })

    it("the panel's hand assignment: engineer only, one slot, manual with an expiry", async () => {
        await db().collection("memberships").doc("crc__eng").set({ uid: "eng", tenantId: "crc", orgId: "crc", role: "musician", soundEngineer: true, status: "active" })
        await db().collection("memberships").doc("crc__mus").set({ uid: "mus", tenantId: "crc", orgId: "crc", role: "musician", status: "active" })
        await db().collection("users").doc("u-new").set({ displayName: "New Person" })
        const denied = await handAssignBus(db(), "mus", { busIndex: 5, uid: "u-new", action: "add" })
        expect(denied).toMatchObject({ ok: false, error: { machine_code: "monitor_access_denied" } })
        const added = (await handAssignBus(db(), "eng", { busIndex: 5, uid: "u-new", action: "add" })) as Any
        expect(added.ok).toBe(true)
        const cfg = await config()
        expect(cfg.busAssignments["5"]).toEqual([{ userId: "u-new", userName: "New Person", source: "manual", expiresAt: expect.any(Number) }])
        expect(cfg.busAssignments["2"]).toEqual(MONITOR.busAssignments["2"]) // other buses untouched
        await handAssignBus(db(), "eng", { busIndex: 5, uid: "u-new", action: "remove" })
        expect((await config()).busAssignments["5"]).toBeNull()
    })
})
