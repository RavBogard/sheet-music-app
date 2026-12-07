import { beforeEach, describe, expect, it, vi } from "vitest"
import { render, screen, within } from "@testing-library/react"

const h = vi.hoisted(() => ({
    desk: { plan: null as Record<string, unknown> | null, sync: null as Record<string, unknown> | null, loading: false },
}))
vi.mock("@/hooks/use-desk-sync", () => ({ useDeskSync: () => h.desk }))
vi.mock("@/lib/users-firebase", () => ({ fetchTenantPeople: vi.fn(async () => ({ people: [] })) }))
vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }))
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { uid: "drew", email: "d@x" } }) }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import { BusAssignmentPanel } from "@/components/monitor/BusAssignmentPanel"
import { DeskSyncPanel } from "@/components/monitor/DeskSyncPanel"
import { useMonitorStore } from "@/lib/monitor-store"
import type { MonitorConfig } from "@/types/monitor"

const HOUR = 3_600_000

describe("BusAssignmentPanel: where each entry came from", () => {
    const now = Date.now()
    const config = {
        bridgeUrl: "",
        x32Address: "",
        x32Port: 0,
        monitorBuses: [1, 2, 3],
        busAssignments: {
            "1": [{ userId: "u-map", userName: "Mia", source: "stage-map", setlistId: "s1", startsAt: now - HOUR, expiresAt: now + 5 * HOUR }],
            "2": [{ userId: "u-hand", userName: "Hal", source: "manual", expiresAt: now + 5 * HOUR }],
            "3": [{ userId: "u-old", userName: "Ola" }],
        },
    } as MonitorConfig

    beforeEach(() => {
        useMonitorStore.setState({ buses: [] })
    })

    it("map entries are read-only, hand overrides and standing ones can be removed", () => {
        render(<BusAssignmentPanel config={config} />)
        const map = screen.getByTestId("assignment-1-u-map")
        const hand = screen.getByTestId("assignment-2-u-hand")
        const standing = screen.getByTestId("assignment-3-u-old")
        expect(map.getAttribute("data-source")).toBe("stage-map")
        expect(hand.getAttribute("data-source")).toBe("override")
        expect(standing.getAttribute("data-source")).toBe("standing")
        expect(within(map).queryByRole("button")).toBeNull()
        expect(within(hand).getByRole("button")).toBeTruthy()
        expect(within(standing).getByRole("button")).toBeTruthy()
        // the remove button is a 44px target with a catalogued name
        const rm = within(hand).getByRole("button")
        expect(rm.className).toContain("min-h-[44px]")
        expect(rm.getAttribute("aria-label")).toBe("Remove Hal")
        // every entry says how it got there
        for (const el of [map, hand, standing]) expect(within(el).getByTestId("assignment-caption").textContent?.length).toBeGreaterThan(0)
    })
})

describe("DeskSyncPanel", () => {
    const NOW = Date.now()
    const bridge = { lastSeen: NOW - 5_000, socketAlive: true } as never

    it("wording: confirmed on the desk, and a difference in plain words", () => {
        h.desk = {
            loading: false,
            plan: { generation: 3 },
            sync: {
                generation: 3,
                at: NOW,
                phase: "differences",
                items: [
                    { target: "ch:7:name", want: "Sarah Vox", got: "Gtr 2", status: "mismatch" },
                    { target: "ch:8:name", want: "Daniel", got: "Daniel", status: "ok" },
                ],
                loads: [{ loadId: "s1:3:5:u-1", status: "skipped-touched", clamped: 0 }],
            },
        }
        const { unmount } = render(<DeskSyncPanel bridge={bridge} />)
        expect(screen.getByTestId("desk-sync-status").textContent).toBe("The desk differs from the plan")
        expect(screen.getByTestId("desk-sync-differences").textContent).toBe("ch 7 name shows 'Gtr 2', plan says 'Sarah Vox'")
        expect(screen.getByTestId("desk-sync-loads").textContent).toContain("Mix 5")
        unmount()
        h.desk = { loading: false, plan: { generation: 3 }, sync: { generation: 3, at: NOW, phase: "confirmed", items: [], loads: [] } }
        render(<DeskSyncPanel bridge={bridge} />)
        expect(screen.getByTestId("desk-sync-status").textContent).toMatch(/^On the desk, checked /)
    })

    it("no desk-sync document yet: a neutral line, not an error", () => {
        h.desk = { loading: false, plan: { generation: 4 }, sync: null }
        render(<DeskSyncPanel bridge={bridge} />)
        expect(screen.getByTestId("desk-sync-status").getAttribute("data-status")).toBe("not_reported")
        expect(screen.getByTestId("desk-sync-status").textContent).toBe("The studio PC has not reported on the desk plan yet")
    })

    it("status follows the data: waiting for the studio PC, a refused plan shows its error", () => {
        h.desk = { loading: false, plan: { generation: 4 }, sync: { generation: 3, at: NOW - 60 * 60_000, phase: "confirmed", error: "desk-plan: bad generation" } }
        render(<DeskSyncPanel bridge={{ lastSeen: NOW - 30 * 60_000 } as never} />)
        expect(screen.getByTestId("desk-sync-status").getAttribute("data-status")).toBe("waiting_for_bridge")
        expect(screen.getByTestId("desk-sync-error").textContent).toContain("desk-plan: bad generation")
    })
})
