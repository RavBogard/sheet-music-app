import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, Timestamp } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { editStagePlan, finalizeStagePlan, saveStageLayout, saveStageRoom, setStagePlan } from "@/lib/mcp/tools/stage-maps"
import { reconcileWedgeGrants } from "@/lib/monitor/wedge-grants-server"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { encodePoints } from "@/lib/stage/store"

/**
 * Wedge control from the plan against the Firestore emulator:
 *  - a Brothers Lazaroff finalize, even of a console-linked room, writes
 *    nothing to config/monitor or monitor-live/*;
 *  - the CRC reconcile writes stage-map grants, retires a standing hand
 *    assignment on a granted bus, keeps Drew's time-boxed override, drops
 *    expired entries, publishes the desk plan, and a second run writes nothing;
 *  - a Brothers Lazaroff plan in the schedule is never read as CRC's.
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
            "1": [{ userId: "u-old", userName: "Old Hand" }],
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

    it("the crc reconcile grants from the final plan, retires standing hand assignments, and is idempotent", async () => {
        const room = { ...testRoom(), consoleLinked: true }
        await db().collection("stage_rooms").doc("room-1").set(encodePoints(room))
        const finalSnapshot = {
            items: testItems(),
            people: { "p-vox": { name: "Dana Cohen", userId: "u-dana" }, "p-gtr": { name: "Sam", userId: "u-sam" }, "p-keys": { name: "Rae" } },
            extraInputs: [],
            notes: {},
        }
        const plan = { orgId: "crc", setlistId: "s-crc", roomId: "room-1", layoutId: "l", layoutName: "L", layoutRev: 1, items: [], people: {}, status: "final", revision: 2, finalSnapshot, finalAt: Timestamp.fromMillis(NOW - 86_400_000), shareId: "x".repeat(24), rev: 5 }
        await db().collection("stage_plans").doc("plan__s-crc").set(encodePoints(plan))
        // A Brothers Lazaroff plan for a setlist id that is in crc's schedule: never read as crc's.
        await db().collection("stage_rooms").doc("room-bl").set(encodePoints({ ...room, id: "room-bl", orgId: BL }))
        await db().collection("stage_plans").doc("plan__s-bl").set(encodePoints({ ...plan, orgId: BL, setlistId: "s-bl", roomId: "room-bl", finalSnapshot: { ...finalSnapshot, people: { "p-keys": { name: "X", userId: "u-bl" } } } }))

        const deps = { loadSchedule: schedule, mixerEnabled: async () => true, timeZone: "America/Chicago" }
        const first = await reconcileWedgeGrants(db(), NOW, deps)
        expect(first.skipped).toBeUndefined()
        expect(first.services.map((s) => s.setlistId)).toEqual(["s-crc"])
        expect(first.services[0].noAccount.map((p) => p.name)).toEqual(["Rae"])
        expect(first.removedManual).toEqual([{ bus: 1, userId: "u-old", userName: "Old Hand" }])

        const cfg = (await db().collection("config").doc("monitor").get()).data()!
        const bus1 = cfg.busAssignments["1"] as Any[]
        expect(bus1.map((a) => [a.userId, a.source])).toEqual([["u-dana", "stage-map"], ["u-sam", "stage-map"]])
        for (const a of bus1) {
            expect(typeof a.startsAt).toBe("number")
            expect(typeof a.expiresAt).toBe("number")
        }
        expect(cfg.busAssignments["2"]).toEqual(MONITOR.busAssignments["2"]) // Drew's override stays
        expect(cfg.busAssignments["3"]).toBeNull() // expired grant dropped
        expect(JSON.stringify(cfg.busAssignments)).not.toContain("u-bl")

        const desk = (await db().collection("monitor-live").doc("desk-plan").get()).data()!
        expect(desk).toMatchObject({ generation: 1, setlistId: "s-crc", planRevision: 2, serviceStartMs: Date.parse(START) })
        expect(desk.channels.map((c: Any) => c.name)).toEqual(["Dana Vox", "Sam Gtr", "Rae Keys"])

        const second = await reconcileWedgeGrants(db(), NOW, deps)
        expect(second.changedBuses).toEqual([])
        expect(second.deskPlan).toEqual({ generation: 1, changed: false, setlistId: "s-crc" })
    })
})
