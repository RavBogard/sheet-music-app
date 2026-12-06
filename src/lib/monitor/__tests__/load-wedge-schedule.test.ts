import { beforeEach, describe, expect, it, vi } from "vitest"

const readStoredToday = vi.fn()
const buildToday = vi.fn()
vi.mock("@/lib/today/emit-today", () => ({ readStoredToday: (...a: unknown[]) => readStoredToday(...a), buildToday: (...a: unknown[]) => buildToday(...a) }))

import { loadWedgeSchedule } from "@/lib/monitor/load-service-schedule"

const TZ = "America/Chicago"

describe("loadWedgeSchedule", () => {
    beforeEach(() => {
        readStoredToday.mockReset()
        buildToday.mockReset()
    })

    it("in the small hours also reads yesterday, so a window past midnight keeps its grants", async () => {
        const now = Date.parse("2026-12-13T06:30:00Z") // 00:30 CST
        readStoredToday.mockResolvedValue({ generatedAt: new Date(now).toISOString(), services: [{ setlistId: "today", startsAt: "2026-12-13T16:00:00Z" }] })
        buildToday.mockResolvedValue({ services: [{ setlistId: "late", startsAt: "2026-12-13T04:00:00Z" }] })
        const out = await loadWedgeSchedule(now, TZ)
        expect(out.map((s) => s.setlistId)).toEqual(["late", "today"])
        expect((buildToday.mock.calls[0][1] as Date).getTime()).toBe(now - 24 * 3_600_000)
    })

    it("later in the day reads only today's", async () => {
        const now = Date.parse("2026-12-13T16:00:00Z") // 10:00 CST
        readStoredToday.mockResolvedValue({ generatedAt: new Date(now).toISOString(), services: [{ setlistId: "today" }] })
        expect((await loadWedgeSchedule(now, TZ)).map((s) => s.setlistId)).toEqual(["today"])
        expect(buildToday).not.toHaveBeenCalled()
    })

    it("a failed read throws (never read as no services)", async () => {
        const now = Date.parse("2026-12-13T06:30:00Z")
        readStoredToday.mockResolvedValue({ generatedAt: new Date(now).toISOString(), services: [] })
        buildToday.mockRejectedValue(new Error("firestore down"))
        await expect(loadWedgeSchedule(now, TZ)).rejects.toThrow("firestore down")
    })
})
