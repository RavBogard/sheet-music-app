import { describe, it, expect, vi } from "vitest"

// ConfigManager's constructor initializes firebase-admin. Stub it so this unit
// test never touches a real Firebase app: `apps` is non-empty so the
// initializeApp branch is skipped, and firestore() returns a throwaway. Both
// getUserBus and isAuthorized are pure over the in-memory config, so nothing
// else from firebase-admin is exercised.
vi.mock("firebase-admin", () => ({
    apps: [{ name: "[DEFAULT]" }],
    firestore: vi.fn(() => ({})),
}))

import { ConfigManager, activeOccupants } from "../config"
import type { BusAssignment, MonitorConfig } from "../types"

type BusAssignments = MonitorConfig["busAssignments"]

function managerWith(busAssignments: BusAssignments): ConfigManager {
    const cm = new ConfigManager()
    ;(cm as unknown as { config: MonitorConfig }).config = {
        bridgeUrl: "wss://localhost:9001",
        x32Address: "192.168.1.100",
        x32Port: 10023,
        monitorBuses: [1, 2, 3, 4],
        busAssignments,
    }
    return cm
}

const guitar: BusAssignment = { userId: "uid-guitar", userName: "Guitar" }
const bass: BusAssignment = { userId: "uid-bass", userName: "Bass" }
const keys: BusAssignment = { userId: "uid-keys", userName: "Keys" }

describe("ConfigManager.getUserBus — array-aware bus assignment (BR-04)", () => {
    it("resolves the bus for the ARRAY shape the in-app panel writes (single occupant)", () => {
        // The exact shape BusAssignmentPanel.saveAssignments writes
        // (busAssignments[bus] = BusAssignment[]). Pre-fix this returned null
        // because `assignment.userId` on an array is undefined → the BR-04
        // musician lockout.
        const cm = managerWith({ "2": [guitar] })
        expect(cm.getUserBus("uid-guitar")).toBe(2)
    })

    it("resolves co-owned buses (multiple users in one array)", () => {
        const cm = managerWith({ "3": [bass, keys] })
        expect(cm.getUserBus("uid-bass")).toBe(3)
        expect(cm.getUserBus("uid-keys")).toBe(3)
    })

    it("still resolves the legacy single-object shape", () => {
        const cm = managerWith({ "1": guitar })
        expect(cm.getUserBus("uid-guitar")).toBe(1)
    })

    it("handles a mix of array and single-object entries", () => {
        const cm = managerWith({ "1": guitar, "4": [bass, keys] })
        expect(cm.getUserBus("uid-guitar")).toBe(1)
        expect(cm.getUserBus("uid-keys")).toBe(4)
    })

    it("returns null for an unassigned user", () => {
        const cm = managerWith({ "2": [guitar] })
        expect(cm.getUserBus("uid-nobody")).toBeNull()
    })

    it("skips null bus entries without throwing", () => {
        const cm = managerWith({ "2": null, "3": [bass] })
        expect(cm.getUserBus("uid-bass")).toBe(3)
        expect(cm.getUserBus("uid-nobody")).toBeNull()
    })

    it("authorizes a non-engineer musician whose bus is array-assigned — the BR-04 lockout", () => {
        const cm = managerWith({ "2": [guitar] })
        // role=musician, soundEngineer=false: the exact non-engineer path that
        // resolved to false before the fix (getUserBus returned null → no
        // has-bus access → command rejected as "Unauthorized").
        expect(cm.isAuthorized("uid-guitar", "musician", false)).toBe(true)
        expect(cm.isAuthorized("uid-nobody", "musician", false)).toBe(false)
    })
})

describe("grant windows: an expired or not-yet-started grant gives no control", () => {
    const NOW = 1_000_000
    const windowed = (startsAt?: number, expiresAt?: number): BusAssignment => ({
        userId: "uid-w",
        userName: "W",
        source: "stage-map",
        startsAt,
        expiresAt,
    })

    it("an entry with no window is always active", () => {
        expect(activeOccupants([guitar], NOW)).toEqual([guitar])
        expect(activeOccupants(guitar, 0)).toEqual([guitar])
        expect(activeOccupants(null, NOW)).toEqual([])
    })

    it("filters by window, per occupant", () => {
        const live = windowed(NOW - 10, NOW + 10)
        const expired = { ...windowed(NOW - 100, NOW - 1), userId: "uid-old" }
        const future = { ...windowed(NOW + 1, NOW + 100), userId: "uid-new" }
        expect(activeOccupants([live, expired, future, guitar], NOW).map((a) => a.userId)).toEqual(["uid-w", "uid-guitar"])
    })

    it("getUserBuses and isAuthorized refuse an expired grant and a future one", () => {
        const cm = managerWith({ "2": [windowed(NOW - 100, NOW - 1)], "3": [windowed(NOW + 1, NOW + 100)] })
        expect(cm.getUserBuses("uid-w", NOW)).toEqual([])
        expect(cm.getUserBuses("uid-w", NOW - 50)).toEqual([2])
        expect(cm.getUserBuses("uid-w", NOW + 50)).toEqual([3])
        // Real clock: both windows are long past or not started relative to epoch NOW values
        const past = managerWith({ "2": [windowed(1, 2)] })
        expect(past.isAuthorized("uid-w")).toBe(false)
        expect(past.getUserBus("uid-w")).toBeNull()
    })

    it("a window field that is present but not a finite number makes the grant inactive", () => {
        const bad = (f: Partial<BusAssignment>) => ({ userId: "u", userName: "U", ...f }) as BusAssignment
        expect(activeOccupants([bad({ expiresAt: NaN })], NOW)).toEqual([])
        expect(activeOccupants([bad({ startsAt: "x" as unknown as number })], NOW)).toEqual([])
        expect(activeOccupants([bad({ expiresAt: null as unknown as number })], NOW)).toEqual([])
        expect(activeOccupants([bad({ expiresAt: Infinity })], NOW)).toEqual([])
        expect(activeOccupants([bad({})], NOW)).toHaveLength(1)
        expect(activeOccupants([bad({ startsAt: NOW, expiresAt: NOW })], NOW)).toHaveLength(1)
    })
})
