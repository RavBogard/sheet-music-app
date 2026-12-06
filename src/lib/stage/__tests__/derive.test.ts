import { describe, expect, it } from "vitest"

import { chairsPerRow, inputList, monitorList, planDiff, seatingSummary, validate } from "@/lib/stage/derive"
import type { StageItem } from "@/types/stage"
import { testItems, testRoom } from "./fixtures"

const people = { "p-vox": { name: "Dana" }, "p-gtr": { name: "Sam" } }

describe("inputList", () => {
    it("lists referenced house inputs and extras by channel, with who uses them; the rest are not in use", () => {
        const plan = {
            items: testItems(),
            people,
            extraInputs: [{ id: "x-fl", channel: 2, source: "Flute (guest)" }],
        }
        const { inUse, notInUse } = inputList(testRoom(), plan)
        expect(inUse.map((r) => r.inputId)).toEqual(["in-vox1", "x-fl", "in-gtr", "in-keys"])
        expect(inUse.find((r) => r.inputId === "x-fl")?.extra).toBe(true)
        expect(inUse.find((r) => r.inputId === "in-vox1")?.usedBy).toEqual([
            { itemId: "p-vox", kind: "position", label: "Vocal Lead", person: "Dana" },
        ])
        expect(notInUse.map((r) => r.inputId)).toEqual(["in-spare"])
    })

    it("counts gear inputs as in use", () => {
        const items: StageItem[] = [{ id: "g", kind: "gear", x: 1, y: 1, type: "di", label: "DI", inputIds: ["in-spare"] }]
        expect(inputList(testRoom(), { items }).inUse.map((r) => r.inputId)).toEqual(["in-spare"])
    })
})

describe("monitorList", () => {
    it("maps each wedge to its mix and the people pointed at it", () => {
        const rows = monitorList(testRoom(), { items: testItems(), people })
        expect(rows.map((r) => [r.wedgeItemId, r.bus, r.positions.map((p) => p.person ?? p.label)])).toEqual([
            ["wg-1", 1, ["Dana", "Sam"]],
            ["wg-2", 2, ["Keys (keyboard)"]],
        ])
    })

    it("flags a wedge whose output is not in the patch", () => {
        const rows = monitorList(testRoom(), { items: [{ id: "w", kind: "wedge", x: 0, y: 0, outputId: "nope" }] })
        expect(rows[0].outputKnown).toBe(false)
    })
})

describe("seatingSummary", () => {
    it("totals chairs per block and overall; a short chairs array fills the remaining rows", () => {
        const s = seatingSummary({ items: testItems() })
        expect(s.blocks.map((b) => [b.itemId, b.chairs])).toEqual([
            ["seat-l", 32],
            ["seat-arc", 14],
        ])
        expect(s.total).toBe(46)
        expect(chairsPerRow({ rows: 4, chairs: [8] })).toEqual([8, 8, 8, 8])
    })
})

describe("validate", () => {
    it("a clean layout has only the walkway warning", () => {
        expect(validate(testRoom(), { items: testItems() }).map((w) => w.code)).toEqual(["cable_crosses_walkway"])
    })

    it("warns, never refuses: shared input, no input, wedge with no output, outside the canvas, unfilled role", () => {
        const items: StageItem[] = [
            { id: "a", kind: "position", x: 10, y: 10, role: "Vocal", inputIds: ["in-vox1"] },
            { id: "b", kind: "position", x: 20, y: 10, role: "Vocal 2", inputIds: ["in-vox1"] },
            { id: "c", kind: "position", x: 30, y: 10, role: "Shaker" },
            { id: "w", kind: "wedge", x: 40, y: 10, outputId: "missing" },
            { id: "far", kind: "label", x: 1200, y: 10, text: "off" },
        ]
        const codes = validate(testRoom(), { items, people: { a: { name: "Dana" } } }).map((w) => w.code)
        expect(codes).toEqual(
            expect.arrayContaining(["input_shared", "position_no_input", "wedge_no_output", "outside_canvas", "role_unfilled"]),
        )
        expect(codes.filter((c) => c === "role_unfilled")).toHaveLength(2)
    })

    it("does not report unfilled roles for a layout (no people)", () => {
        const items: StageItem[] = [{ id: "a", kind: "position", x: 10, y: 10, role: "Vocal", inputIds: ["in-vox1"] }]
        expect(validate(testRoom(), { items }).map((w) => w.code)).not.toContain("role_unfilled")
    })
})

describe("planDiff", () => {
    const before = { items: testItems(), people, notes: { facilities: "Chairs by 5pm" } }

    it("is empty on a first finalize and when nothing changed", () => {
        expect(planDiff(undefined, before)).toEqual([])
        expect(planDiff(before, structuredClone(before))).toEqual([])
    })

    it("tells facilities about chairs and furniture, not wedges or channels", () => {
        const after = structuredClone(before)
        const seat = after.items.find((i) => i.id === "seat-l")!
        if (seat.kind === "seating") seat.chairs = [10, 10, 16]
        after.items = after.items.filter((i) => i.id !== "wg-2" && i.id !== "f-lectern")
        const p = after.items.find((i) => i.id === "p-gtr")!
        if (p.kind === "position") p.inputIds = ["in-spare"]
        const lines = planDiff(before, after, "facilities")
        expect(lines.some((l) => l.includes("36 chairs") && l.includes("was 32"))).toBe(true)
        expect(lines.some((l) => l.startsWith("Removed") && l.includes("Lectern"))).toBe(true)
        expect(lines.some((l) => l.includes("wedge"))).toBe(false)
        expect(lines.some((l) => l.includes("inputs changed"))).toBe(false)
    })

    it("tells sound about people, inputs, wedges and extra inputs, not chairs", () => {
        const after = structuredClone(before)
        after.people = { ...people, "p-gtr": { name: "Alex" } }
        after.items = after.items.filter((i) => i.id !== "wg-2")
        const seat = after.items.find((i) => i.id === "seat-l")!
        if (seat.kind === "seating") seat.chairs = [1]
        const withExtra = { ...after, extraInputs: [{ id: "x", source: "Cello" }] }
        const lines = planDiff(before, withExtra, "sound", testRoom())
        expect(lines).toEqual(
            expect.arrayContaining([
                expect.stringContaining("Alex, was Sam"),
                expect.stringContaining("Removed wedge for Wedge 2"),
                expect.stringContaining("Extra input: Cello"),
            ]),
        )
        expect(lines.some((l) => l.includes("chairs"))).toBe(false)
    })

    it("reports moves", () => {
        const after = structuredClone(before)
        const f = after.items.find((i) => i.id === "f-lectern")!
        if (f.kind === "furniture") f.x += 100
        expect(planDiff(before, after, "facilities")).toEqual([expect.stringMatching(/^Moved .*Lectern/)])
    })
})
