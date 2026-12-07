import { describe, expect, it } from "vitest"
import { evaluateDeskPlan } from "../evaluate"

/**
 * The desk-plan line of the pre-service alert: inside the 20 to 40 minute
 * window only, for the service the desk plan belongs to.
 */

const MIN = 60_000
const START = 1_800_000_000_000
const plan = { generation: 4, setlistId: "s1" }
const at = (minutesBefore: number) => START - minutesBefore * MIN
const run = (over: Partial<Parameters<typeof evaluateDeskPlan>[0]> = {}, minutesBefore = 30) =>
    evaluateDeskPlan({
        plan,
        sync: { generation: 4, phase: "confirmed", at: at(31) },
        bridge: { lastSeen: at(minutesBefore) - 10_000, socketAlive: true },
        serviceSetlistId: "s1",
        serviceStartMs: START,
        now: at(minutesBefore),
        ...over,
    })

describe("desk plan line", () => {
    it("says nothing outside the 20 to 40 minute window, including after the start", () => {
        for (const m of [60, 41, 19, 0, -5]) expect(run({}, m)).toBeNull()
        for (const m of [40, 30, 20]) expect(run({}, m)).not.toBeNull()
    })

    it("confirmed is good news, not a problem", () => {
        expect(run()).toMatchObject({ problem: false, line: expect.stringContaining("confirmed") })
    })

    it("differences is a problem and counts them", () => {
        const r = run({ sync: { generation: 4, phase: "differences", at: at(31), items: [{ target: "ch:7:name", want: "Sarah Vox", got: "Gtr 2", status: "mismatch" }, { target: "ch:8:name", want: "A", got: "B", status: "mismatch" }, { target: "ch:9:name", want: "x", got: "x", status: "ok" }] } })
        expect(r).toMatchObject({ problem: true, signature: "desk-differences", line: expect.stringContaining("2 differences") })
    })

    it("a plan the desk has not caught up with, bridge answering, is not confirmed", () => {
        expect(run({ sync: { generation: 3, phase: "confirmed", at: at(90) } })).toMatchObject({ problem: true, signature: "desk-unconfirmed", line: expect.stringContaining("not confirmed") })
        // plan changed a while ago, the bridge answers but has not written anything for it
        expect(run({ plan: { generation: 4, setlistId: "s1", updatedAt: at(60) }, sync: { generation: 3, phase: "confirmed", at: at(90) } })).toMatchObject({ problem: true })
    })

    it("with the bridge not running it is only a note (the bridge verdict names the cause)", () => {
        expect(run({ bridge: { lastSeen: at(30) - 20 * MIN } })).toMatchObject({ problem: false })
        expect(run({ bridge: undefined })).toMatchObject({ problem: false })
    })

    it("no desk-sync document at all (the released bridge) gives no line and no problem", () => {
        expect(run({ sync: null })).toBeNull()
    })

    it("a plan the bridge is still picking up is a note, not an alert", () => {
        expect(run({ sync: { generation: 3, phase: "writing", at: at(31) } })).toMatchObject({ problem: false })
        expect(run({ plan: { generation: 4, setlistId: "s1", updatedAt: at(30) - 60_000 }, sync: { generation: 3, phase: "confirmed", at: at(90) } })).toMatchObject({ problem: false })
    })

    it("no plan, or a plan for another service, gives no line", () => {
        expect(run({ plan: null })).toBeNull()
        expect(run({ plan: { generation: 4, setlistId: "other" } })).toBeNull()
    })
})
