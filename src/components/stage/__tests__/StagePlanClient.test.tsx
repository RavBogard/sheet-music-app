import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn(), message: vi.fn() }) }))

import { apiFetch } from "@/lib/api-client"
import { StagePlanClient } from "@/components/stage/StagePlanClient"
import type { StagePlanPageData } from "@/lib/stage/page-data"
import { planContentView, roomView } from "@/lib/stage/view"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import type { StagePlan } from "@/types/stage"

// jsdom has no PointerEvent: a MouseEvent with a pointerId carries clientX/clientY.
if (typeof window !== "undefined" && !("PointerEvent" in window)) {
    class PointerEventPolyfill extends MouseEvent {
        pointerId: number
        constructor(type: string, init: PointerEventInit = {}) {
            super(type, init)
            this.pointerId = init.pointerId ?? 1
        }
    }
    ;(window as unknown as { PointerEvent: unknown }).PointerEvent = PointerEventPolyfill
}

function pageData(rev = 4): StagePlanPageData {
    const plan: StagePlan = {
        id: "plan__sl-1",
        orgId: "crc",
        setlistId: "sl-1",
        roomId: "room-1",
        layoutId: "lay-1",
        layoutName: "Shabbat band",
        layoutRev: 1,
        items: testItems(),
        people: { "p-vox": { name: "Dana", userId: "u-dana" } },
        status: "draft",
        revision: 1,
        shareId: "s".repeat(24),
        updatedAt: "2026-12-06T00:00:00Z",
        updatedBy: "u",
        rev,
    }
    return {
        setlist: { id: "sl-1", name: "Shabbat morning", serviceDate: "Dec 12, 2026" },
        view: { setlist: { id: "sl-1", name: "Shabbat morning" }, room: roomView(testRoom()), plan: planContentView(plan) },
        roomMissing: false,
        shareUrl: "https://centralreform.live/stage/s/ssssssssssssssssssssssss",
        layouts: [{ id: "lay-1", name: "Shabbat band", roomId: "room-1", roomName: "Sanctuary", suggested: true }],
    }
}

describe("StagePlanClient", () => {
    beforeEach(() => {
        // The drawing is 1120 units wide (1000 + margins); draw it 1120 px wide so 1 px = 1 unit.
        vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, width: 1120, height: 728, right: 1120, bottom: 728, x: 0, y: 0, toJSON: () => ({}) } as DOMRect)
        vi.mocked(apiFetch).mockResolvedValue(new Response(JSON.stringify({ ok: true, page: pageData(5) }), { status: 200 }))
    })
    afterEach(() => vi.restoreAllMocks())

    it("dragging a position in edit mode saves one move_item op with the plan's rev", async () => {
        render(<StagePlanClient initial={pageData(4)} canEdit />)
        fireEvent.click(screen.getByTestId("stage-edit-toggle"))
        const map = screen.getByTestId("stage-map")
        expect(map.dataset.editing).toBe("true")
        // p-vox sits at canvas (500, 120); the canvas is offset (60, 72) in the SVG.
        await act(async () => {
            fireEvent.pointerDown(map, { clientX: 560, clientY: 192, pointerId: 1 })
            fireEvent.pointerMove(map, { clientX: 580, clientY: 202, pointerId: 1 })
            fireEvent.pointerMove(map, { clientX: 600, clientY: 212, pointerId: 1 })
            fireEvent.pointerUp(map, { clientX: 600, clientY: 212, pointerId: 1 })
        })
        await waitFor(() => expect(apiFetch).toHaveBeenCalled())
        const [url, init] = vi.mocked(apiFetch).mock.calls[0]
        expect(url).toBe("/api/stage/plans/sl-1/edit")
        expect(JSON.parse(String(init?.body))).toEqual({ ops: [{ op: "move_item", itemId: "p-vox", x: 540, y: 140 }], expectedRev: 4 })
    })

    it("a press without movement opens the item's sheet instead of saving", async () => {
        render(<StagePlanClient initial={pageData(4)} canEdit />)
        fireEvent.click(screen.getByTestId("stage-edit-toggle"))
        const map = screen.getByTestId("stage-map")
        await act(async () => {
            fireEvent.pointerDown(map, { clientX: 560, clientY: 192, pointerId: 2 })
            fireEvent.pointerUp(map, { clientX: 561, clientY: 192, pointerId: 2 })
        })
        expect(await screen.findByTestId("stage-item-sheet")).toBeTruthy()
        expect(apiFetch).not.toHaveBeenCalled()
    })

    it("a reader sees the map and lists but no edit, layout or finalize controls", () => {
        render(<StagePlanClient initial={pageData(4)} canEdit={false} />)
        expect(screen.getByTestId("stage-map").dataset.editing).toBe("false")
        expect(screen.queryByTestId("stage-edit-toggle")).toBeNull()
        expect(screen.queryByTestId("stage-mark-final")).toBeNull()
        expect(screen.queryByTestId("stage-layout-picker")).toBeNull()
        expect(screen.getByTestId("stage-input-list")).toBeTruthy()
        expect(screen.getByTestId("stage-download")).toBeTruthy()
    })
})
