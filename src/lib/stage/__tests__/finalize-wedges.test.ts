import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("firebase-admin/auth", () => ({ getAuth: vi.fn() }))
vi.mock("../store", () => ({
    finalizePlan: vi.fn(async () => ({ ok: true, plan: { id: "plan__s1", setlistId: "s1", status: "final", revision: 1 } })),
}))
vi.mock("../settings", () => ({ readStageSettings: vi.fn(async () => ({ emailEnabled: false, recipients: [] })) }))
vi.mock("../page-data", () => ({ buildPageView: vi.fn(), shareUrlFor: vi.fn(), tenantClock: vi.fn() }))
vi.mock("../sheet", () => ({ renderStageSheetPdf: vi.fn() }))

import { finalizeAndNotify, wedgesAfterFinalize, type FinalizeContext } from "../finalize"
import { testRoom } from "./fixtures"

const db = {} as FirebaseFirestore.Firestore
const linked = { ...testRoom(), consoleLinked: true }

function ctx(room = linked): FinalizeContext {
    return {
        plan: { id: "plan__s1", setlistId: "s1", rev: 4 } as FinalizeContext["plan"],
        room,
        setlistName: "Shabbat",
        revisionWouldBe: 1,
        changes: { facilities: [], sound: [] },
        emails: [],
        emailEnabled: false,
    }
}

describe("wedge grants after a finalize", () => {
    const reconcile = vi.fn()
    beforeEach(() => reconcile.mockReset())

    it("a failing grant reconcile never fails the finalize; the result says it failed", async () => {
        const failing = async (): Promise<never> => {
            throw new Error("config/monitor unavailable")
        }
        const out = await finalizeAndNotify(db, "crc", "u-leader", "s1", 4, ctx(), { reconcileWedges: failing })
        expect(out.ok).toBe(true)
        if (!out.ok) return
        expect(out.plan.status).toBe("final")
        expect(out.wedges).toEqual({ status: "failed", reason: "config/monitor unavailable" })
    })

    it("Brothers Lazaroff, or a room not linked to the console, never reaches the reconcile", async () => {
        expect(await wedgesAfterFinalize(db, "brotherslazaroff", linked, { reconcileWedges: reconcile })).toEqual({ status: "not_linked" })
        expect(await wedgesAfterFinalize(db, "crc", { ...linked, consoleLinked: false }, { reconcileWedges: reconcile })).toEqual({ status: "not_linked" })
        expect(await wedgesAfterFinalize(db, "crc", null, { reconcileWedges: reconcile })).toEqual({ status: "not_linked" })
        expect(reconcile).not.toHaveBeenCalled()
    })

    it("a crc console-linked room reconciles and reports", async () => {
        reconcile.mockResolvedValue({ ok: true, services: [], granted: 2, removedManual: [], expiredDropped: 0, changedBuses: [1], deskPlan: null })
        const out = await wedgesAfterFinalize(db, "crc", linked, { reconcileWedges: reconcile })
        expect(out).toMatchObject({ status: "reconciled", granted: 2, changedBuses: [1] })
    })
})
