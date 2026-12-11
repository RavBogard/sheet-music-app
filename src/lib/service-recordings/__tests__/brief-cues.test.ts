/**
 * @vitest-environment node
 *
 * Service recording: the Overlays cue fetch for the service brief. Times and
 * moment ids only, the default tenant only, never while a service is running,
 * and a failed read is "no cues", never an error.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("server-only", () => ({}))
const history = vi.hoisted(() => ({ configured: true, result: { ok: true, rows: [] as unknown[], truncated: false } as unknown, calls: [] as Array<{ since: string; until: string }> }))
vi.mock("@/lib/performed/history-client", () => ({
    historyConfigured: () => history.configured,
    fetchHistory: async (a: { since: string; until: string }) => {
        history.calls.push(a)
        return history.result
    },
}))

import { overlayCuesFor } from "@/lib/service-recordings/brief"

const START = Date.parse("2026-12-11T00:30:00.000Z")
const svc = (over: Record<string, unknown> = {}) => ({ orgId: "crc", startedAt: new Date(START).toISOString(), endedAt: new Date(START + 2 * 3600_000).toISOString(), ...over }) as never

beforeEach(() => {
    history.configured = true
    history.calls = []
    history.result = {
        ok: true,
        truncated: false,
        rows: [
            { seq: 2, at: START + 20 * 60_000, action: "show", momentId: "moment-b", title: "Wording that must not travel" },
            { seq: 1, at: new Date(START + 10 * 60_000).toISOString(), action: "show", momentId: "moment-a" },
            { seq: 3, at: START + 30 * 60_000, action: "show", cueId: "cue-with-no-moment" },
            { seq: 4, at: START + 40 * 60_000, action: "show", momentId: "../bad id" },
            { seq: 5, at: START + 9 * 3600_000, action: "show", momentId: "moment-late" },
        ],
    }
})

describe("overlayCuesFor", () => {
    it("returns times and moment ids only, in time order, inside the service's window", async () => {
        const cues = await overlayCuesFor(svc())
        expect(cues).toEqual([
            { atMs: START + 10 * 60_000, momentId: "moment-a", kind: "prayer" },
            { atMs: START + 20 * 60_000, momentId: "moment-b", kind: "prayer" },
        ])
        expect(JSON.stringify(cues)).not.toContain("Wording")
        expect(history.calls).toHaveLength(1)
        expect(Date.parse(history.calls[0].since)).toBe(START - 5 * 60_000)
    })

    it("another tenant gets none and the history is never read for it", async () => {
        expect(await overlayCuesFor(svc({ orgId: "brotherslazaroff" }))).toEqual([])
        expect(history.calls).toHaveLength(0)
    })

    it("a running service, an unset connection or a failed read all answer none", async () => {
        expect(await overlayCuesFor(svc({ endedAt: undefined }))).toEqual([])
        history.configured = false
        expect(await overlayCuesFor(svc())).toEqual([])
        history.configured = true
        history.result = { ok: false, code: "history_timeout", message: "x" }
        expect(await overlayCuesFor(svc())).toEqual([])
    })
})
