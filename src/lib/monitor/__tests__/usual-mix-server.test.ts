import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { saveUsualMixesForService } from "@/lib/monitor/usual-mix-server"

/** A db that fails the test if anything reaches it. */
const untouchable = new Proxy({}, { get: () => { throw new Error("db touched") } }) as unknown as FirebaseFirestore.Firestore

describe("saveUsualMixesForService skips a dead desk", () => {
    const START = 1_000_000_000
    const service = { setlistId: "s1", startMs: START, key: "s1@x" }
    const map = {
        room: testRoom(),
        snapshot: { items: testItems(), people: { "p-keys": { name: "Rae", userId: "u-rae" } }, extraInputs: [], notes: {} },
        grants: new Map([[2, [{ userId: "u-rae", userName: "Rae" }]]]),
    }
    const state = (level: number, on: boolean, extra: Record<string, unknown> = {}) => ({
        channels: [{ index: 5, name: "Keys" }],
        buses: [{ index: 2, fader: 0.7, sends: [{ channelIndex: 5, level, on }] }],
        ...extra,
    })

    it("bridge without a desk for the service: nothing saved", async () => {
        const r = await saveUsualMixesForService(untouchable, service, map, state(0.7, true, { x32Connected: false }), START + 60_000, START + 3 * 3_600_000)
        expect(r).toEqual({ saved: [], skipped: [{ bus: 2, reason: "desk_not_connected" }] })
        const stale = await saveUsualMixesForService(untouchable, service, map, state(0.7, true), START - 24 * 3_600_000, START + 3 * 3_600_000)
        expect(stale.skipped).toEqual([{ bus: 2, reason: "desk_not_connected" }])
    })

    it("every send for the person down or off: nothing saved", async () => {
        const r = await saveUsualMixesForService(untouchable, service, map, state(0, true), START + 60_000, START + 3 * 3_600_000)
        expect(r.saved).toEqual([])
        expect(r.skipped.map((s) => s.reason)).toEqual(["all_sends_down"])
    })
})
