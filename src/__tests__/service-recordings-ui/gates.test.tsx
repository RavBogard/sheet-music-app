import { beforeEach, describe, expect, it, vi } from "vitest"

const h = vi.hoisted(() => ({ org: "crc", flags: {} as Record<string, boolean>, user: null as null | Record<string, unknown> }))

vi.mock("next/navigation", () => ({
    notFound: () => {
        throw new Error("NEXT_NOT_FOUND")
    },
    redirect: (to: string) => {
        throw new Error(`REDIRECT ${to}`)
    },
}))
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => ({ orgId: h.org }) }))
vi.mock("@/lib/org/features", () => ({ hasFeature: async (org: string) => h.flags[org] === true }))
vi.mock("@/lib/server-auth", () => ({ getServerUser: async () => h.user }))
vi.mock("@/components/service-recordings/RecordersClient", () => ({ RecordersClient: () => null }))

import RecordersLayout from "@/app/(main)/recorders/layout"
import RecordersPage from "@/app/(main)/recorders/page"
import { codeOrgConfig } from "@/lib/org/config-code"

async function result(fn: () => Promise<unknown>): Promise<string> {
    try {
        await fn()
        return "page"
    } catch (e) {
        return (e as Error).message
    }
}

beforeEach(() => {
    h.org = "crc"
    h.flags = { crc: true, brotherslazaroff: true }
    h.user = { isBandLeader: true, isSoundEngineer: false, isAdmin: false, orgId: "crc" }
})

describe("recorders page gates", () => {
    it("is in code off for both tenants (production stays off until hardware exists)", () => {
        expect(codeOrgConfig("crc")!.features.serviceRecordings).toBe(false)
        expect(codeOrgConfig("brotherslazaroff")!.features.serviceRecordings).toBe(false)
    })

    it("layout: 404 with the feature off, for each tenant; page with it on", async () => {
        for (const org of ["crc", "brotherslazaroff"]) {
            h.org = org
            h.flags = { [org]: true }
            expect(await result(() => RecordersLayout({ children: null }))).toBe("page")
            h.flags = {}
            expect(await result(() => RecordersLayout({ children: null }))).toBe("NEXT_NOT_FOUND")
        }
    })

    it("layout: the other tenant's flag does not turn this one on", async () => {
        h.org = "brotherslazaroff"
        h.flags = { crc: true }
        expect(await result(() => RecordersLayout({ children: null }))).toBe("NEXT_NOT_FOUND")
    })

    it("page: band leader, engineer and admin see it; a member or a signed-out visitor does not", async () => {
        expect(await result(RecordersPage)).toBe("page")
        h.user = { isBandLeader: false, isSoundEngineer: true, isAdmin: false, orgId: "crc" }
        expect(await result(RecordersPage)).toBe("page")
        h.user = { isBandLeader: true, isSoundEngineer: false, isAdmin: true, orgId: "crc" }
        expect(await result(RecordersPage)).toBe("page")
        h.user = { isBandLeader: false, isSoundEngineer: false, isAdmin: false, orgId: "crc" }
        expect(await result(RecordersPage)).toBe("NEXT_NOT_FOUND")
        h.user = null
        expect(await result(RecordersPage)).toBe("REDIRECT /login")
    })
})
