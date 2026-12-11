// @vitest-environment node
import { describe, expect, it } from "vitest"

import { decide, nextRecording, selfChecksDue, type ActiveRecording, type ControllerInput, type Decision } from "../controller"
import type { ScheduledService } from "../schedule"
import { startRequest, stopRequest, rq } from "../testing/fakes"

const MIN = 60_000
const T0 = Date.parse("2026-12-11T23:30:00Z") // a Friday 17:30 in Chicago

function svc(key: string, startsAt: number, tenant = "crc"): ScheduledService {
    return { key, tenant, name: `Service ${key}`, eventDate: "2026-12-11", startsAt }
}

function input(over: Partial<ControllerInput>): ControllerInput {
    return { now: T0, trigger: "both", tenants: ["crc", "bl"], schedule: [], done: new Set(), active: null, allSilentSince: null, requests: [], ...over }
}

const rec = (startedAt: number, origin: ActiveRecording["origin"] = { type: "schedule", key: "a" }, tenant = "crc"): ActiveRecording => ({ localId: "r1", tenant, origin, startedAt })
const types = (ds: Decision[]) => ds.map((d) => (d.type === "ack" ? `ack:${d.id}:${d.status}` : d.type === "stop" ? `stop:${d.reason}` : d.type === "skip" ? `skip:${d.reason}` : d.type))

describe("schedule start", () => {
    const s = svc("a", T0 + 60 * MIN)
    it("starts 20 minutes before startsAt, not earlier", () => {
        expect(decide(input({ now: T0 + 39 * MIN, schedule: [s] }))).toEqual([])
        const ds = decide(input({ now: T0 + 40 * MIN, schedule: [s] }))
        expect(ds).toEqual([expect.objectContaining({ type: "start", tenant: "crc", origin: { type: "schedule", key: "a" } })])
    })
    it("takes the tenant from the schedule entry", () => {
        const ds = decide(input({ now: T0 + 40 * MIN, schedule: [svc("b", T0 + 60 * MIN, "bl")] }))
        expect(ds[0]).toMatchObject({ type: "start", tenant: "bl" })
    })
    it("ignores a service whose tenant the recorder does not serve, and done services", () => {
        expect(decide(input({ now: T0 + 40 * MIN, schedule: [svc("x", T0 + 60 * MIN, "other")] }))).toEqual([])
        expect(decide(input({ now: T0 + 40 * MIN, schedule: [s], done: new Set(["a"]) }))).toEqual([])
    })
    it("does not use the schedule when the trigger is the button only", () => {
        expect(decide(input({ now: T0 + 40 * MIN, schedule: [s], trigger: "button" }))).toEqual([])
    })
    it("skips a service whose window passed while the agent was down", () => {
        expect(types(decide(input({ now: T0 + 40 * MIN + 150 * MIN, schedule: [s] })))).toEqual(["skip:missed"])
    })
})

describe("stop rules", () => {
    const start = T0
    it("a scheduled recording runs at least 2 h 30 even when silent from 1 h 10", () => {
        const silent = start + 70 * MIN
        expect(decide(input({ now: start + 149 * MIN, active: rec(start), allSilentSince: silent }))).toEqual([])
        expect(types(decide(input({ now: start + 150 * MIN, active: rec(start), allSilentSince: silent })))).toEqual(["stop:silence"])
    })
    it("keeps going past 2 h 30 while there is signal, then stops after 10 minutes of silence", () => {
        expect(decide(input({ now: start + 170 * MIN, active: rec(start), allSilentSince: null }))).toEqual([])
        expect(decide(input({ now: start + 179 * MIN, active: rec(start), allSilentSince: start + 170 * MIN }))).toEqual([])
        expect(types(decide(input({ now: start + 180 * MIN, active: rec(start), allSilentSince: start + 170 * MIN })))).toEqual(["stop:silence"])
    })
    it("silence before start + 60 min does not count", () => {
        const r = rec(start, { type: "request", requestId: rq(1) })
        expect(decide(input({ now: start + 69 * MIN, active: r, allSilentSince: start }))).toEqual([])
        expect(types(decide(input({ now: start + 70 * MIN, active: r, allSilentSince: start })))).toEqual(["stop:silence"])
    })
    it("hard cap at 4 hours, also when levels are unknown", () => {
        expect(decide(input({ now: start + 239 * MIN, active: rec(start), allSilentSince: null }))).toEqual([])
        expect(types(decide(input({ now: start + 240 * MIN, active: rec(start), allSilentSince: null })))).toEqual(["stop:hard_cap"])
    })
    it("two services in a day are two recordings", () => {
        const a = svc("a", start + 20 * MIN)
        const b = svc("b", start + 140 * MIN)
        const ds = decide(input({ now: start + 120 * MIN, active: rec(start), schedule: [a, b], done: new Set(["a"]) }))
        expect(types(ds)).toEqual(["stop:next_service", "start"])
        expect(ds[1]).toMatchObject({ origin: { type: "schedule", key: "b" } })
    })
    it("a running recording is never cut by ANOTHER tenant's schedule; that service is skipped as in use", () => {
        const b = svc("b", start + 140 * MIN, "bl")
        const ds = decide(input({ now: start + 120 * MIN, active: rec(start), schedule: [svc("a", start + 20 * MIN), b], done: new Set(["a"]) }))
        expect(types(ds)).toEqual(["skip:in_use"])
    })
    it("a button recording is not cut for the schedule", () => {
        const b = svc("b", start + 60 * MIN)
        const ds = decide(input({ now: start + 50 * MIN, active: rec(start, { type: "request", requestId: rq(1) }), schedule: [b] }))
        expect(ds).toEqual([])
    })
})

describe("requests", () => {
    const at = T0
    it("a stop for tenant A never stops tenant B's recording", () => {
        const ds = decide(input({ now: at + MIN, active: rec(at, { type: "request", requestId: rq(1) }, "bl"), requests: [stopRequest(rq(2), "crc", at)] }))
        expect(types(ds)).toEqual([`ack:${rq(2)}:failed`])
    })
    it("a stop for the recording's own tenant stops it", () => {
        const ds = decide(input({ now: at + MIN, active: rec(at, { type: "schedule", key: "a" }, "bl"), requests: [stopRequest(rq(2), "bl", at)] }))
        expect(types(ds)).toEqual(["stop:request", `ack:${rq(2)}:done`])
    })
    describe("a stop across tenants (both live tenants)", () => {
        const CRC = "crc"
        const BL = "brotherslazaroff"
        const both = [CRC, BL]
        const running = (tenant: string) => rec(at, { type: "request", requestId: rq(1) }, tenant)
        it("stops the other tenant's recording only when the app named that tenant in stopFor", () => {
            for (const [owner, asker] of [[BL, CRC], [CRC, BL]]) {
                const ok = decide(input({ now: at + MIN, tenants: both, active: running(owner), requests: [stopRequest(rq(2), asker, at, { stopFor: [owner] })] }))
                expect(types(ok)).toEqual(["stop:request", `ack:${rq(2)}:done`])
            }
        })
        it("refuses an unauthorised cross-tenant stop: no stopFor, another tenant named, or a tenant this recorder does not serve", () => {
            for (const extra of [{}, { stopFor: [] }, { stopFor: [CRC] }, { stopFor: ["other"] }, { stopFor: "brotherslazaroff" as unknown as string[] }, { stopFor: [7 as unknown as string] }]) {
                const ds = decide(input({ now: at + MIN, tenants: both, active: running(BL), requests: [stopRequest(rq(2), CRC, at, extra)] }))
                expect(types(ds)).toEqual([`ack:${rq(2)}:failed`])
            }
            // Named, but this recorder no longer lists that tenant.
            const gone = decide(input({ now: at + MIN, tenants: [CRC], active: running(BL), requests: [stopRequest(rq(2), CRC, at, { stopFor: [BL] })] }))
            expect(types(gone)).toEqual([`ack:${rq(2)}:failed`])
        })
    })
    it("a start while recording is ignored and acked failed", () => {
        const ds = decide(input({ now: at + MIN, active: rec(at), requests: [startRequest(rq(3), "crc", at)] }))
        expect(types(ds)).toEqual([`ack:${rq(3)}:failed`])
    })
    it("of two waiting starts the earliest-created wins; the other is acked failed", () => {
        const later = startRequest(rq(4), "crc", at + 5000)
        const earlier = startRequest(rq(5), "bl", at)
        const ds = decide(input({ now: at + 6000, requests: [later, earlier] }))
        expect(types(ds)).toEqual(["start", `ack:${rq(4)}:failed`])
        expect(ds[0]).toMatchObject({ tenant: "bl", origin: { type: "request", requestId: rq(5) } })
    })
    it("an expired request is acked failed with a reason", () => {
        const r = startRequest(rq(6), "crc", at - 200_000)
        expect(types(decide(input({ now: at, requests: [r] })))).toEqual([`ack:${rq(6)}:failed`])
    })
    it("judges expiry by the server's clock, so a fast local clock does not drop a press", () => {
        const r = startRequest(rq(10), "crc", at) // expires at + 2 min, server time
        const fast = at + 5 * MIN // our clock runs 5 minutes ahead
        expect(types(decide(input({ now: fast, requests: [r] })))).toEqual([`ack:${rq(10)}:failed`])
        expect(types(decide(input({ now: fast, serverNow: at + 30_000, requests: [r] })))).toEqual(["start"])
    })
    it("a button start is refused when another tenant's service starts recording within 30 minutes", () => {
        const other = svc("o", at + 50 * MIN, "bl") // start point at + 30 min
        expect(types(decide(input({ now: at - MIN, schedule: [other], requests: [startRequest(rq(11), "crc", at - MIN)] })))).toEqual(["start"])
        const ds = decide(input({ now: at, schedule: [other], requests: [startRequest(rq(12), "crc", at)] }))
        expect(types(ds)).toEqual([`ack:${rq(12)}:failed`])
        expect(JSON.stringify(ds)).not.toContain("bl")
    })
    it("a tenant's own schedule does not block its own button", () => {
        const own = svc("o", at + 50 * MIN, "crc")
        expect(types(decide(input({ now: at, schedule: [own], requests: [startRequest(rq(13), "crc", at)] })))).toEqual(["start"])
    })
    it("starts are refused when the Record button is off at the site", () => {
        expect(types(decide(input({ trigger: "schedule", requests: [startRequest(rq(7), "crc", at)] })))).toEqual([`ack:${rq(7)}:failed`])
    })
    it("a start for a tenant the recorder does not serve is refused", () => {
        expect(types(decide(input({ requests: [startRequest(rq(8), "other", at)] })))).toEqual([`ack:${rq(8)}:failed`])
    })
})

describe("announcements", () => {
    it("nextRecording names the start point and the tenant", () => {
        const s = svc("a", T0 + 60 * MIN, "bl")
        expect(nextRecording(input({ schedule: [s] }))).toEqual({ at: T0 + 40 * MIN, tenant: "bl" })
        expect(nextRecording(input({ schedule: [s], done: new Set(["a"]) }))).toBeNull()
    })
    it("self-checks fall due 60 and 25 minutes before", () => {
        const s = svc("a", T0 + 60 * MIN)
        expect(selfChecksDue(input({ now: T0 - MIN, schedule: [s] }), new Set())).toEqual([])
        expect(selfChecksDue(input({ now: T0, schedule: [s] }), new Set())).toEqual(["a@60"])
        expect(selfChecksDue(input({ now: T0 + 35 * MIN, schedule: [s] }), new Set(["a@60"]))).toEqual(["a@25"])
    })
})
