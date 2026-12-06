import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/error-reporting", () => ({ captureException: vi.fn() }))
vi.mock("@/env.mjs", () => ({ env: { CRON_SECRET: "s3cret" } }))
vi.mock("@/lib/firebase-admin", () => ({ initAdmin: vi.fn(() => true), getFirestore: vi.fn(() => ({})) }))
const t = vi.hoisted(() => ({ mixer: true }))
vi.mock("@/lib/org/mixer", () => ({ MIXER_ORG_ID: "crc", mixerOn: vi.fn(async () => t.mixer) }))
const reconcile = vi.hoisted(() => vi.fn())
vi.mock("@/lib/monitor/wedge-grants-server", () => ({ reconcileWedgeGrants: reconcile }))

import { GET } from "@/app/api/cron/wedge-sync/route"

const call = (auth?: string) => GET(new Request("https://x.test/api/cron/wedge-sync", auth ? { headers: { authorization: auth } } : {}))

describe("GET /api/cron/wedge-sync", () => {
    beforeEach(() => {
        t.mixer = true
        reconcile.mockReset()
    })

    it("refuses without the cron secret", async () => {
        expect((await call()).status).toBe(401)
        expect((await call("Bearer nope")).status).toBe(401)
        expect(reconcile).not.toHaveBeenCalled()
    })

    it("does nothing when crc's mixer is off", async () => {
        t.mixer = false
        expect(await (await call("Bearer s3cret")).json()).toEqual({ success: true, skipped: "feature_off" })
        expect(reconcile).not.toHaveBeenCalled()
    })

    it("reconciles and reports", async () => {
        reconcile.mockResolvedValue({ ok: true, services: [{ setlistId: "s1", planRevision: 2, buses: [{ bus: 1, people: ["Dana"] }] }], granted: 1, notYetOpen: 0, overriddenBuses: [], stampedLegacy: [], expiredDropped: 0, changedBuses: [1], deskPlan: { generation: 4, changed: true, setlistId: "s1" } })
        const body = await (await call("Bearer s3cret")).json()
        expect(body).toMatchObject({ success: true, granted: 1, changedBuses: [1], services: [{ setlistId: "s1", buses: [1] }], deskPlan: { generation: 4 } })
    })
})
