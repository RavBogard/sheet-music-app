import { beforeEach, describe, expect, it, vi } from "vitest"

import { PathFirestore } from "@/lib/service-recordings/__tests__/fake-firestore"
import { seedArchive } from "@/lib/archive/__tests__/seed"

const h = vi.hoisted(() => ({ db: null as unknown, flags: {} as Record<string, boolean>, role: "musician" as string | null }))

vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => h.db }))
vi.mock("@/lib/org/features", () => ({ hasFeature: async (org: string) => h.flags[org] === true }))
vi.mock("@/lib/org/access", () => ({
    getTenantAccess: async () => ({ role: h.role, effectiveRole: h.role, po: false, soundEngineer: false }),
    hasTenantRole: (a: { role: string | null }) => a.role !== null && a.role !== "denied",
}))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { getServiceRecordingTool, listServiceRecordingsTool } from "../service-recordings"
import { FEATURE_TOOLS } from "@/lib/mcp/tenant-tools"
import type { SeedIds } from "@/lib/archive/__tests__/seed"

let ids: { crc: SeedIds; brotherslazaroff: SeedIds }

beforeEach(async () => {
    const fake = new PathFirestore()
    const store = { collection: (n: string) => ({ doc: (id: string) => ({ set: (d: Record<string, unknown>) => fake.collection(n).doc(id).set(d) }) }) }
    ids = { crc: await seedArchive(store, "crc", 100), brotherslazaroff: await seedArchive(store, "brotherslazaroff", 200) }
    h.db = fake
    h.flags = { crc: true, brotherslazaroff: true }
    h.role = "musician"
})

const isErr = (r: unknown) => (r as { ok?: boolean }).ok === false

describe("archive MCP tools", () => {
    it("belong to the serviceRecordings feature", () => {
        expect(FEATURE_TOOLS.serviceRecordings).toEqual(expect.arrayContaining(["list_service_recordings", "get_service_recording"]))
    })

    for (const org of ["crc", "brotherslazaroff"] as const) {
        it(`${org}: flag off refuses both tools`, async () => {
            h.flags = {}
            expect(isErr(await listServiceRecordingsTool("u", {}, org))).toBe(true)
            expect(isErr(await getServiceRecordingTool("u", { serviceRecordingId: ids[org].service }, org))).toBe(true)
        })

        it(`${org}: lists only this tenant's released services; get returns only shown items`, async () => {
            const list = (await listServiceRecordingsTool("u", {}, org)) as { ok: boolean; services: Array<{ id: string }> }
            const other = org === "crc" ? "brotherslazaroff" : "crc"
            const got = list.services.map((s) => s.id)
            expect(got).toContain(ids[org].service)
            for (const bad of [ids[org].held, ids[org].unreleased, ids[other].service]) expect(got).not.toContain(bad)
            const one = JSON.stringify(await getServiceRecordingTool("u", { serviceRecordingId: ids[org].service }, org))
            expect(one).not.toMatch(/-held|-hidden|storagePath|secret-|\/box\/|sha256/)
            expect(isErr(await getServiceRecordingTool("u", { serviceRecordingId: ids[other].service }, org))).toBe(true)
        })
    }

    it("a caller with no role in the tenant is refused", async () => {
        h.role = null
        expect(isErr(await listServiceRecordingsTool("u", {}, "crc"))).toBe(true)
    })

    it("searches by spelling variant and filters by year", async () => {
        const hit = (await listServiceRecordingsTool("u", { query: "lekha dodi" }, "crc")) as { total: number }
        expect(hit.total).toBe(1)
        const none = (await listServiceRecordingsTool("u", { year: 2020 }, "crc")) as { total: number }
        expect(none.total).toBe(0)
    })
})
