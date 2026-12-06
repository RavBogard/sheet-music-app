import { describe, expect, it } from "vitest"

import type { StagePlanSnapshot, StageRoom } from "@/types/stage"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { activeOccupants } from "@/lib/monitor/bus-index"
import { deriveWedgeGrants, grantWindow, GRANT_AFTER_END_MS, separateServiceWindows } from "@/lib/monitor/wedge-grants"
import { useMonitorStore } from "@/lib/monitor-store"
import { SERVICE_END_OFFSET_MS, ownedBuses } from "@/lib/monitor/service-snapshot"
import { getOwnedBuses, hasMonitorPageAccess } from "@/lib/mcp/server-monitor"
import type { MonitorConfig } from "@/types/monitor"

const WINDOW = { startsAt: 1_000, expiresAt: 9_000 }

function snapshot(people: StagePlanSnapshot["people"], items = testItems()): StagePlanSnapshot {
    return { items, people, extraInputs: [], notes: {} }
}

const plan = (snap: StagePlanSnapshot) => ({ setlistId: "s1", revision: 3, finalSnapshot: snap })

describe("deriveWedgeGrants", () => {
    it("two people at one wedge share its bus; each grant names the plan, position and window", () => {
        const g = deriveWedgeGrants(testRoom(), plan(snapshot({ "p-vox": { name: "Dana", userId: "u-dana" }, "p-gtr": { name: "Sam", userId: "u-sam" } })), WINDOW)
        expect([...g.grants.keys()]).toEqual([1])
        expect(g.grants.get(1)).toEqual([
            { userId: "u-dana", userName: "Dana", source: "stage-map", setlistId: "s1", planRevision: 3, positionId: "p-vox", startsAt: 1_000, expiresAt: 9_000 },
            { userId: "u-sam", userName: "Sam", source: "stage-map", setlistId: "s1", planRevision: 3, positionId: "p-gtr", startsAt: 1_000, expiresAt: 9_000 },
        ])
    })

    it("one person at two wedges holds both buses", () => {
        const items = testItems().map((i) => (i.id === "p-keys" ? { ...i, wedgeId: "wg-2" } : i))
        const g = deriveWedgeGrants(testRoom(), plan(snapshot({ "p-vox": { name: "Dana", userId: "u-dana" }, "p-keys": { name: "Dana", userId: "u-dana" } }, items)), WINDOW)
        expect(g.grants.get(1)?.map((a) => a.userId)).toEqual(["u-dana"])
        expect(g.grants.get(2)?.map((a) => a.userId)).toEqual(["u-dana"])
    })

    it("a person with no account gets no grant and is listed", () => {
        const g = deriveWedgeGrants(testRoom(), plan(snapshot({ "p-keys": { name: "Rae", contactId: "c-rae" } })), WINDOW)
        expect(g.grants.size).toBe(0)
        expect(g.noAccount).toEqual([{ positionId: "p-keys", name: "Rae", bus: 2, wedgeLabel: "Wedge 2" }])
    })

    it("a wedge item wired to a non-wedge output, or with no bus, grants nothing", () => {
        const room: StageRoom = testRoom()
        room.patch.outputs = [
            { id: "mix-1", kind: "main", label: "Main L/R", bus: 1 },
            { id: "mix-2", kind: "wedge", label: "Wedge 2" },
        ]
        const g = deriveWedgeGrants(room, plan(snapshot({ "p-vox": { name: "Dana", userId: "u-dana" }, "p-keys": { name: "Rae", userId: "u-rae" } })), WINDOW)
        expect(g.grants.size).toBe(0)
        expect(g.skipped.map((s) => s.reason).sort()).toEqual(["no_bus", "not_a_wedge_output"])
    })

    it("a bus outside 1-5 grants nothing", () => {
        const room: StageRoom = testRoom()
        room.patch.outputs = [
            { id: "mix-1", kind: "wedge", label: "Wedge 1", bus: 6 },
            { id: "mix-2", kind: "wedge", label: "Wedge 2", bus: 0 },
        ]
        const g = deriveWedgeGrants(room, plan(snapshot({ "p-vox": { name: "Dana", userId: "u-dana" }, "p-keys": { name: "Rae", userId: "u-rae" } })), WINDOW)
        expect(g.grants.size).toBe(0)
        expect(g.skipped.every((s) => s.reason === "bus_out_of_range")).toBe(true)
    })

    it("a plan with no final snapshot grants nothing", () => {
        expect(deriveWedgeGrants(testRoom(), { setlistId: "s1", revision: 0 }, WINDOW).grants.size).toBe(0)
    })
})

describe("grant window fields (bridge contract)", () => {
    it("a present non-number window field makes the entry inactive", () => {
        const bad = [
            { userId: "n", userName: "N", expiresAt: null },
            { userId: "s", userName: "S", startsAt: "100" },
        ] as unknown as Parameters<typeof activeOccupants>[0]
        expect(activeOccupants(bad, 150)).toEqual([])
    })

    it("grants carry numeric startsAt/expiresAt, never null or strings", () => {
        const g = deriveWedgeGrants(testRoom(), plan(snapshot({ "p-vox": { name: "Dana", userId: "u-dana" } })), WINDOW)
        for (const a of g.grants.get(1) ?? []) {
            expect(typeof a.startsAt).toBe("number")
            expect(typeof a.expiresAt).toBe("number")
            expect(JSON.stringify(a)).not.toContain("null")
        }
    })
})

describe("grantWindow", () => {
    const start = Date.parse("2026-12-12T16:00:00Z")
    const opens = Date.parse("2026-12-12T12:00:00Z")
    it("opens at 06:00 local, or at finalize when later; closes an hour after the service ends", () => {
        expect(grantWindow({ serviceStartMs: start, opensAtMs: opens, finalAtMs: opens - 1, serviceEndOffsetMs: SERVICE_END_OFFSET_MS })).toEqual({
            startsAt: opens,
            expiresAt: start + SERVICE_END_OFFSET_MS + GRANT_AFTER_END_MS,
        })
        expect(grantWindow({ serviceStartMs: start, opensAtMs: opens, finalAtMs: opens + 5, serviceEndOffsetMs: SERVICE_END_OFFSET_MS }).startsAt).toBe(opens + 5)
    })
})

describe("activeOccupants", () => {
    const slot = [
        { userId: "legacy", userName: "L" },
        { userId: "win", userName: "W", startsAt: 100, expiresAt: 200 },
        { userId: "", userName: "blank" },
    ]
    it("an entry with no window is always active; a windowed one only inside it", () => {
        expect(activeOccupants(slot, 50).map((a) => a.userId)).toEqual(["legacy"])
        expect(activeOccupants(slot, 100).map((a) => a.userId)).toEqual(["legacy", "win"])
        expect(activeOccupants(slot, 200).map((a) => a.userId)).toEqual(["legacy", "win"]) // inclusive end
        expect(activeOccupants(slot, 201).map((a) => a.userId)).toEqual(["legacy"])
        expect(activeOccupants({ userId: "one", userName: "O" }, 0)).toHaveLength(1)
        expect(activeOccupants(null, 0)).toEqual([])
    })

    it("server ownership, page access and the snapshot cron all go through it", () => {
        const config = { busAssignments: { "3": [{ userId: "u", userName: "U", source: "stage-map", startsAt: 100, expiresAt: 200 }] } } as unknown as MonitorConfig
        expect(getOwnedBuses(config, "u", 150)).toEqual([3])
        expect(getOwnedBuses(config, "u", 250)).toEqual([])
        expect(getOwnedBuses(config, "u", 200)).toEqual([3])
        expect(hasMonitorPageAccess({ isAdmin: false, isSoundEngineer: false }, config, "u", 250)).toBe(false)
        expect(hasMonitorPageAccess({ isAdmin: false, isSoundEngineer: false }, config, "u", 150)).toBe(true)
        expect(ownedBuses(config.busAssignments, 150)).toEqual([3])
        expect(ownedBuses(config.busAssignments, 50)).toEqual([])
    })
})

describe("separateServiceWindows", () => {
    const H = 3_600_000
    const day = Date.parse("2026-12-12T06:00:00Z") // 06:00 local stand-in
    const g = (startsAt: number, expiresAt: number) => [{ userId: "u", userName: "U", source: "stage-map" as const, startsAt, expiresAt }]
    it("10:00 and 18:00 on one bus: the 18:00 window opens just after the 10:00 one ends", () => {
        const morning = { serviceStartMs: day + 4 * H, grants: new Map([[1, g(day, day + 7 * H)]]) }
        const evening = { serviceStartMs: day + 12 * H, grants: new Map([[1, g(day, day + 15 * H)], [2, g(day, day + 15 * H)]]) }
        separateServiceWindows([evening, morning])
        expect(morning.grants.get(1)![0]).toMatchObject({ startsAt: day, expiresAt: day + 7 * H })
        expect(evening.grants.get(1)![0].startsAt).toBe(day + 7 * H + 1)
        expect(evening.grants.get(2)![0].startsAt).toBe(day) // a bus the morning did not use opens at 06:00
    })
    it("services under three hours apart: the later opens at its start and the earlier is cut short", () => {
        const a = { serviceStartMs: day + 4 * H, grants: new Map([[1, g(day, day + 7 * H)]]) }
        const b = { serviceStartMs: day + 5 * H, grants: new Map([[1, g(day, day + 8 * H)]]) }
        separateServiceWindows([a, b])
        expect(b.grants.get(1)![0].startsAt).toBe(day + 5 * H)
        expect(a.grants.get(1)![0].expiresAt).toBe(day + 5 * H - 1)
    })
})

describe("the app's own bus checks honour the window", () => {
    it("monitor-store gives no bus outside the window, the bus inside it", () => {
        const now = Date.now()
        useMonitorStore.setState({ userId: "u", preferredBusIndex: null })
        const cfg = (startsAt: number, expiresAt: number) =>
            ({ busAssignments: { "3": [{ userId: "u", userName: "U", source: "stage-map", startsAt, expiresAt }] } }) as unknown as MonitorConfig
        useMonitorStore.getState().setConfig(cfg(now + 60_000, now + 120_000))
        expect(useMonitorStore.getState().myBusIndex).toBeNull()
        expect(useMonitorStore.getState().myBusIndices).toEqual([])
        useMonitorStore.getState().setConfig(cfg(now - 60_000, now + 60_000))
        expect(useMonitorStore.getState().myBusIndex).toBe(3)
        useMonitorStore.getState().setConfig(cfg(now - 120_000, now - 60_000))
        expect(useMonitorStore.getState().myBusIndex).toBeNull()
    })
})
