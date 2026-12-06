import { describe, expect, it } from "vitest"

import { applyPlanOps } from "@/lib/stage/ops"
import { canonicalInstrument, fillPeople, type PersonCandidate } from "@/lib/stage/people"
import type { StageItem } from "@/types/stage"
import { testItems } from "./fixtures"

const cand = (name: string, instrument?: string, source: PersonCandidate["source"] = "musicians"): PersonCandidate => ({
    name,
    ...(instrument ? { instrument } : {}),
    source,
})

describe("fillPeople", () => {
    it("fills a position only on exactly one instrument/role match, and reports the rest", () => {
        const { people, report } = fillPeople(testItems(), [cand("Dana", "voice"), cand("Sam", "acoustic_guitar", "assignment"), cand("Lee", "cello")])
        expect(people["p-vox"]).toEqual({ name: "Dana" })
        expect(people["p-gtr"]).toEqual({ name: "Sam" })
        expect(people["p-keys"]).toBeUndefined()
        expect(report.unfilled.map((u) => u.itemId)).toEqual(["p-keys"])
        expect(report.unplaced.map((u) => u.name)).toEqual(["Lee"])
        expect(report.filled.find((f) => f.itemId === "p-gtr")?.source).toBe("assignment")
    })

    it("never guesses between two matching people", () => {
        const { people, report } = fillPeople(testItems(), [cand("Sam", "guitar"), cand("Alex", "electric guitar")])
        expect(people["p-gtr"]).toBeUndefined()
        expect(report.ambiguous).toEqual([{ itemId: "p-gtr", role: "Guitar", candidates: ["Sam", "Alex"] }])
    })

    it("a person with no instrument is never placed", () => {
        const { people, report } = fillPeople(testItems(), [cand("Pat")])
        expect(Object.keys(people)).toEqual([])
        expect(report.unplaced.map((u) => u.name)).toEqual(["Pat"])
    })

    it("keeps people already set on positions that still exist, and does not place them twice", () => {
        const { people, report } = fillPeople(testItems(), [cand("Dana", "voice"), cand("Robin", "vocals")], { "p-vox": { name: "Robin" } })
        expect(people["p-vox"]).toEqual({ name: "Robin" })
        expect(report.filled.find((f) => f.itemId === "p-vox")?.source).toBe("kept")
        expect(report.unplaced.map((u) => u.name)).toEqual(["Dana"])
    })

    it("dedupes the same person from musicians and assignments", () => {
        const { people } = fillPeople(testItems(), [
            { name: "Dana", instrument: "voice", userId: "u1", source: "musicians" },
            { name: "Dana", instrument: "voice", userId: "u1", source: "assignment" },
        ])
        expect(people["p-vox"]).toEqual({ name: "Dana", userId: "u1" })
    })

    it("canonicalises loose instrument words", () => {
        expect(canonicalInstrument("Acoustic_Guitar")).toBe("guitar")
        expect(canonicalInstrument("Vocal Lead")).toBe("vocals")
        expect(canonicalInstrument("Piano")).toBe("keys")
    })
})

describe("applyPlanOps", () => {
    const plan = () => ({ items: testItems(), people: { "p-vox": { name: "Dana" } }, extraInputs: [], notes: {} })

    it("applies ops in order and summarises them", () => {
        const r = applyPlanOps(plan(), [
            { op: "move_item", itemId: "f-lectern", x: 520 },
            { op: "set_person", itemId: "p-gtr", person: { name: "Sam" } },
            { op: "add_item", item: { id: "lb-2", kind: "label", x: 10, y: 10, text: "Exit" } },
            { op: "set_note", key: "facilities", text: "Chairs by 5" },
            { op: "add_extra_input", input: { id: "x1", source: "Flute" } },
        ])
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(r.next.items.find((i) => i.id === "f-lectern")).toMatchObject({ x: 520, y: 60 })
        expect(r.next.people["p-gtr"]).toEqual({ name: "Sam" })
        expect(r.next.notes?.facilities).toBe("Chairs by 5")
        expect(r.next.extraInputs?.map((x) => x.id)).toEqual(["x1"])
        expect(r.summary).toHaveLength(5)
    })

    it("removing a wedge clears the positions pointing at it; removing a position clears its person", () => {
        const r = applyPlanOps(plan(), [
            { op: "remove_item", itemId: "wg-1" },
            { op: "remove_item", itemId: "p-vox" },
        ])
        if (!r.ok) throw new Error(r.message)
        const gtr = r.next.items.find((i) => i.id === "p-gtr") as Extract<StageItem, { kind: "position" }>
        expect(gtr.wedgeId).toBeUndefined()
        expect(r.next.people["p-vox"]).toBeUndefined()
    })

    it("refuses the whole batch on the first bad op, naming it, and leaves the input untouched", () => {
        const input = plan()
        const r = applyPlanOps(input, [
            { op: "move_item", itemId: "f-lectern", x: 1 },
            { op: "update_item", itemId: "f-lectern", patch: { kind: "label" } },
        ])
        expect(r).toMatchObject({ ok: false, index: 1 })
        expect(input.items.find((i) => i.id === "f-lectern")).toMatchObject({ x: 500 })
        expect(applyPlanOps(input, [{ op: "set_person", itemId: "wg-1", person: { name: "X" } }])).toMatchObject({ ok: false, index: 0 })
        expect(applyPlanOps(input, [{ op: "add_item", item: { id: "p-vox", kind: "power", x: 1, y: 1 } }])).toMatchObject({ ok: false })
    })
})
