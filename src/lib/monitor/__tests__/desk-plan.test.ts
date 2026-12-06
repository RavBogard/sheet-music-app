import { describe, expect, it } from "vitest"

import type { BusAssignment } from "@/types/monitor"
import type { StagePlanSnapshot } from "@/types/stage"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { asciiName, consoleStripName, deriveDeskPlan, deskPlanProblems, WEDGE_COLOUR_BY_BUS, X32_COLOUR } from "@/lib/monitor/desk-plan"
import type { UsualMix } from "@/lib/monitor/usual-mix"

const snap: StagePlanSnapshot = {
    items: testItems(),
    people: {
        "p-vox": { name: "Bartholomew Smith", userId: "u-bart" },
        "p-gtr": { name: "Sam Lee", userId: "u-sam" },
        "p-keys": { name: "Rae", userId: "u-rae" },
    },
    extraInputs: [],
    notes: {},
}
const opts = { setlistId: "s1", planRevision: 2, serviceStartMs: 10_000, serviceEndMs: 20_000, monitorBuses: [1, 2, 3, 4, 5] }
const grant = (userId: string): BusAssignment => ({ userId, userName: userId, source: "stage-map", startsAt: 1_000, expiresAt: 20_000 })

describe("consoleStripName", () => {
    it("is first name plus instrument word, at most 12 characters, keeping the word", () => {
        expect(consoleStripName("Daniel Bogard", "Gtr")).toBe("Daniel Gtr")
        expect(consoleStripName("Bartholomew Smith", "Vox")).toBe("Bartholo Vox")
        expect(consoleStripName("Bartholomew Smith", "Vox").length).toBeLessThanOrEqual(12)
    })
})

describe("deriveDeskPlan", () => {
    it("names strips (12 characters), one colour per wedge shared with its people, white otherwise", () => {
        const plan = deriveDeskPlan(testRoom(), snap, new Map(), new Map(), undefined, opts)
        expect(plan.channels).toEqual([
            { ch: 1, name: "Bartholo Vox", color: WEDGE_COLOUR_BY_BUS[1] },
            { ch: 3, name: "Sam Gtr", color: WEDGE_COLOUR_BY_BUS[1] },
            { ch: 5, name: "Rae Keys", color: WEDGE_COLOUR_BY_BUS[2] },
        ])
        expect(plan.buses).toEqual([
            { bus: 1, name: "Bartholomew", color: WEDGE_COLOUR_BY_BUS[1] },
            { bus: 2, name: "Rae", color: WEDGE_COLOUR_BY_BUS[2] },
        ])
        expect(plan.channels.every((c) => c.name.length <= 12)).toBe(true)
        expect(plan.freezeAtMs).toBe(10_000)
    })

    it("a fixed consoleName wins, and an input in use with nobody named is white", () => {
        const room = testRoom()
        room.patch.inputs = room.patch.inputs.map((i) => (i.id === "in-gtr" ? { ...i, consoleName: "Ac Gtr" } : i))
        const s2 = { ...snap, people: { "p-gtr": { name: "Sam Lee", userId: "u-sam" } } }
        const plan = deriveDeskPlan(room, s2, new Map(), new Map(), undefined, opts)
        expect(plan.channels.find((c) => c.ch === 3)?.name).toBe("Ac Gtr")
        expect(plan.channels.find((c) => c.ch === 1)).toEqual({ ch: 1, name: "Vocal 1", color: X32_COLOUR.white })
    })

    it("loads a usual mix only for a wedge with one granted person who has one", () => {
        const mix: UsualMix = { uid: "u-rae", meDb: -6, others: {}, updatedAt: 0, updatedFrom: { setlistId: "s0", bus: 2 }, history: [] }
        const grants = new Map([
            [1, [grant("u-bart"), grant("u-sam")]],
            [2, [grant("u-rae")]],
        ])
        const plan = deriveDeskPlan(testRoom(), snap, grants, new Map([["u-rae", mix], ["u-bart", { ...mix, uid: "u-bart" }]]), undefined, opts)
        expect(plan.loads.map((l) => ({ id: l.loadId, bus: l.bus, notBefore: l.notBefore, notAfter: l.notAfter }))).toEqual([
            { id: "s1:2:2:u-rae", bus: 2, notBefore: 1_000, notAfter: 10_000 },
        ])
        expect(plan.loads[0].loadKey).toBe("s1:2:u-rae") // no revision: a re-finalize does not reload
    })

    it("names, colours and loads only buses in monitorBuses, carries serviceEndMs, and passes the bridge's checks", () => {
        const mix: UsualMix = { uid: "u-rae", meDb: -6, others: {}, updatedAt: 0, updatedFrom: { setlistId: "s0", bus: 2 }, history: [] }
        const plan = deriveDeskPlan(testRoom(), snap, new Map([[2, [grant("u-rae")]]]), new Map([["u-rae", mix]]), undefined, { ...opts, monitorBuses: [1] })
        expect(plan.buses.map((b) => b.bus)).toEqual([1])
        expect(plan.loads).toEqual([])
        expect(plan.channels.find((c) => c.ch === 5)?.color).toBe(X32_COLOUR.white)
        expect(plan.serviceEndMs).toBe(20_000)
        expect(deskPlanProblems(plan, [1])).toEqual([])
        expect(deskPlanProblems({ ...plan, buses: [{ bus: 4, name: "X", color: 2 }] }, [1])).toEqual(["buses[0]"])
        expect(deskPlanProblems({ ...plan, channels: [{ ch: 1, name: "José", color: 1 }] }, [1])).toEqual(["channels[0]"])
    })

    it("rejects what the bridge rejects: end not after freeze, duplicate load ids, a fractional bus, targets not an array", () => {
        const mix: UsualMix = { uid: "u-rae", meDb: -6, others: {}, updatedAt: 0, updatedFrom: { setlistId: "s0", bus: 2 }, history: [] }
        const plan = deriveDeskPlan(testRoom(), snap, new Map([[2, [grant("u-rae")]]]), new Map([["u-rae", mix]]), undefined, opts)
        expect(deskPlanProblems(plan, opts.monitorBuses)).toEqual([])
        expect(deskPlanProblems({ ...plan, serviceEndMs: plan.freezeAtMs }, opts.monitorBuses)).toEqual(["service end"])
        const load = plan.loads[0]
        expect(deskPlanProblems({ ...plan, loads: [load, load] }, opts.monitorBuses)).toEqual(["loads[1]"])
        expect(deskPlanProblems({ ...plan, loads: [{ ...load, bus: 2.5 }] }, opts.monitorBuses)).toEqual(["loads[0]"])
        expect(deskPlanProblems({ ...plan, loads: [{ ...load, targets: null as never }] }, opts.monitorBuses)).toEqual(["loads[0]"])
        expect(deskPlanProblems({ ...plan, loads: [{ ...load, notBefore: load.notAfter + 1 }] }, opts.monitorBuses)).toEqual(["loads[0]"])
        expect(deskPlanProblems({ ...plan, loads: [{ ...load, loadKey: "" }] }, opts.monitorBuses)).toEqual(["loads[0]"])
    })

    it("strip names are ASCII", () => {
        expect(asciiName("José דני")).toBe("Jose")
        const s2 = { ...snap, people: { ...snap.people, "p-gtr": { name: "José Lee", userId: "u-sam" } } }
        const plan = deriveDeskPlan(testRoom(), s2, new Map(), new Map(), undefined, opts)
        expect(plan.channels.find((c) => c.ch === 3)?.name).toBe("Jose Gtr")
        expect(plan.channels.every((c) => /^[ -~]+$/.test(c.name))).toBe(true)
    })
})
