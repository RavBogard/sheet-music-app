// @vitest-environment node
import { describe, expect, it } from "vitest"

import { MAX_CHAIRS_PER_SEATING, MAX_CHAIRS_TOTAL } from "@/lib/stage/derive"
import { applyPlanOps } from "@/lib/stage/ops"
import { renderStageSvg } from "@/lib/stage/render"
import { MAX_EXTRA_INPUTS, StageItemsSchema } from "@/lib/stage/schema"
import type { StageItem } from "@/types/stage"
import { testItems, testRoom } from "./fixtures"

const seating = (id: string, rows: number, perRow: number): StageItem => ({ id, kind: "seating", x: 500, y: 300, shape: "rows", rows, chairs: [perRow] })

describe("chair caps", () => {
    it("the schema refuses a seating block over the per-block cap", () => {
        const r = StageItemsSchema.safeParse([seating("big", 60, 200)])
        expect(r.success).toBe(false)
        expect(r.error?.issues.some((i) => i.message.includes(String(MAX_CHAIRS_PER_SEATING)))).toBe(true)
        expect(StageItemsSchema.safeParse([seating("ok", 10, 200)]).success).toBe(true)
    })

    it("the schema refuses a map over the total cap, even when each block is within its own", () => {
        const items = [1, 2, 3].map((k) => seating(`b${k}`, 10, 200)) // 3 x 2000 = 6000
        const r = StageItemsSchema.safeParse(items)
        expect(r.success).toBe(false)
        expect(r.error?.issues.some((i) => i.message.includes(String(MAX_CHAIRS_TOTAL)))).toBe(true)
    })

    it("the renderer stops drawing chairs past the caps and prints the count instead", () => {
        const items = [seating("huge", 60, 200), seating("a", 10, 200), seating("b", 10, 200), seating("c", 10, 200)]
        const svg = renderStageSvg(testRoom(), { items, people: {} }, { view: "facilities" })
        const chairRects = (svg.match(/width="14" height="12"/g) ?? []).length
        expect(chairRects).toBeLessThanOrEqual(MAX_CHAIRS_TOTAL)
        expect(svg).toContain("12000 chairs (not drawn)")
        expect((svg.match(/data-drawn="false"/g) ?? []).length).toBe(2) // the huge block, and the block past the budget
    })
})

describe("plan edits cannot grow the document unchecked", () => {
    const plan = () => ({ items: testItems(), people: {}, extraInputs: [], notes: {} })

    it("update_item refuses unknown keys and stores only the parsed item", () => {
        const r = applyPlanOps(plan(), [{ op: "update_item", itemId: "f-lectern", patch: { junk: "x".repeat(1000) } }])
        expect(r.ok).toBe(false)
        const ok = applyPlanOps(plan(), [{ op: "update_item", itemId: "f-lectern", patch: { label: "Bimah" } }])
        if (!ok.ok) throw new Error(ok.message)
        expect(ok.next.items.find((i) => i.id === "f-lectern")).toMatchObject({ label: "Bimah" })
    })

    it("update_item cannot push a seating block over the chair cap", () => {
        const r = applyPlanOps(plan(), [{ op: "update_item", itemId: "seat-l", patch: { rows: 60, chairs: [200] } }])
        expect(r).toMatchObject({ ok: false, index: 0 })
    })

    it(`a plan holds at most ${MAX_EXTRA_INPUTS} extra inputs`, () => {
        const ops = Array.from({ length: MAX_EXTRA_INPUTS + 1 }, (_, k) => ({ op: "add_extra_input" as const, input: { id: `x${k}`, source: `Src ${k}` } }))
        const r = applyPlanOps(plan(), ops)
        expect(r).toMatchObject({ ok: false, index: MAX_EXTRA_INPUTS })
        expect(applyPlanOps(plan(), ops.slice(0, MAX_EXTRA_INPUTS)).ok).toBe(true)
    })
})
