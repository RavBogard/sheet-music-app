import { describe, expect, it, vi } from "vitest"

const org = { orgId: "crc" }
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => org }))

import { isSearchable, publicRobots } from "@/lib/org/public-robots"

describe("which tenants show up in search engines", () => {
    it("the congregation's public pages do", async () => {
        org.orgId = "crc"
        expect(isSearchable("crc")).toBe(true)
        expect(await publicRobots()).toEqual({ index: true, follow: true })
    })

    it("the band's pages never do", async () => {
        org.orgId = "brotherslazaroff"
        expect(isSearchable("brotherslazaroff")).toBe(false)
        expect(await publicRobots()).toEqual({ index: false, follow: false })
    })
})
