import { render, screen } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { StageLists } from "@/components/stage/StageLists"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { planContentView, roomView } from "@/lib/stage/view"
import type { StagePlan } from "@/types/stage"

const plan = {
    id: "plan__s",
    orgId: "crc",
    setlistId: "s",
    roomId: "room-1",
    layoutId: "l",
    layoutName: "L",
    layoutRev: 1,
    items: testItems(),
    people: { "p-vox": { name: "Dana", userId: "u-dana" }, "p-gtr": { name: "Gil" } },
    status: "final",
    revision: 1,
    shareId: "s".repeat(24),
    updatedAt: "2026-12-06T00:00:00Z",
    updatedBy: "u",
    rev: 1,
} as StagePlan
const view = { setlist: { id: "s", name: "S" }, room: roomView(testRoom()), plan: planContentView(plan) }
const t = ((k: string) => k) as never

describe("sound view on the plan page", () => {
    it("marks a positioned person with no account, and shows the desk line", () => {
        render(<StageLists view={view} which="sound" t={t} unsignedIds={new Set(["p-gtr"])} deskLine="On the desk" />)
        expect(screen.getByTestId("stage-unsigned-p-gtr")).toBeTruthy()
        expect(screen.queryByTestId("stage-unsigned-p-vox")).toBeNull()
        expect(screen.getByTestId("stage-desk-status").textContent).toBe("On the desk")
    })

    it("the public share page (no extras) shows neither", () => {
        render(<StageLists view={view} which="sound" t={t} />)
        expect(screen.queryByTestId("stage-desk-status")).toBeNull()
        expect(screen.queryByTestId(/stage-unsigned/)).toBeNull()
    })
})
