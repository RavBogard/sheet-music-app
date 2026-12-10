// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest"

import { PathFirestore } from "@/lib/service-recordings/__tests__/fake-firestore"
import { seedArchive } from "@/lib/archive/__tests__/seed"

const h = vi.hoisted(() => ({
    org: "crc",
    flags: {} as Record<string, boolean>,
    user: null as null | Record<string, unknown>,
    db: null as unknown,
}))

vi.mock("next/navigation", () => ({
    notFound: () => {
        throw new Error("NEXT_NOT_FOUND")
    },
}))
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => ({ orgId: h.org, config: null }) }))
vi.mock("@/lib/org/features", () => ({ hasFeature: async (org: string) => h.flags[org] === true }))
vi.mock("@/lib/server-auth", () => ({ getServerUser: async () => h.user }))
vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => h.db }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/components/authed-query-provider", () => ({ AuthedQueryProvider: () => null }))
vi.mock("@/components/nav/AppNavigation", () => ({ AppNavigation: () => null }))

import ArchiveLayout from "@/app/archive/layout"
import ArchivePage from "@/app/archive/page"
import ServicePage from "@/app/archive/s/[id]/page"
import SongPage from "@/app/archive/song/[id]/page"
import { GET as indexGET } from "@/app/archive/index.json/route"
import robots from "@/app/robots"
import sitemap from "@/app/sitemap"
import type { SeedIds } from "@/lib/archive/__tests__/seed"
import type { ArchiveServicePage, ArchiveSongPage } from "@/lib/archive/types"

let ids: { crc: SeedIds; brotherslazaroff: SeedIds }

const member = (org: string, over: Record<string, unknown> = {}) => ({ isMember: true, orgId: org, role: "musician", ...over })

async function outcome(fn: () => Promise<unknown>): Promise<"found" | "not_found"> {
    try {
        await fn()
        return "found"
    } catch (e) {
        if ((e as Error).message === "NEXT_NOT_FOUND") return "not_found"
        throw e
    }
}

const params = (id: string) => ({ params: Promise.resolve({ id }) })
const everyPage = (svc: string, song: string) => [
    () => ArchiveLayout({ children: null }),
    () => ArchivePage(),
    () => ServicePage(params(svc)),
    () => SongPage(params(song)),
]

beforeEach(async () => {
    const fake = new PathFirestore()
    const store = { collection: (n: string) => ({ doc: (id: string) => ({ set: (d: Record<string, unknown>) => fake.collection(n).doc(id).set(d) }) }) }
    ids = { crc: await seedArchive(store, "crc", 100), brotherslazaroff: await seedArchive(store, "brotherslazaroff", 200) }
    h.db = fake
    h.org = "crc"
    h.flags = { crc: true, brotherslazaroff: true }
    h.user = null
})

describe("flag off: every page and the index are not found", () => {
    for (const org of ["crc", "brotherslazaroff"] as const) {
        it(org, async () => {
            h.org = org
            h.flags = {}
            h.user = member(org, { isBandLeader: true, isAdmin: true })
            const i = ids[org]
            for (const f of everyPage(i.service, `song-${org}-lecha`)) expect(await outcome(f)).toBe("not_found")
            expect((await indexGET()).status).toBe(404)
        })
    }

    it("the other tenant's flag does not turn this one on", async () => {
        h.org = "brotherslazaroff"
        h.flags = { crc: true }
        h.user = member("brotherslazaroff")
        expect(await outcome(() => ArchivePage())).toBe("not_found")
    })
})

describe("crc (auto): public, no sign-in", () => {
    it("pages render for a signed-out visitor and show only released public items", async () => {
        for (const f of everyPage(ids.crc.service, "song-crc-lecha")) expect(await outcome(f)).toBe("found")
        const list = (await ArchivePage()) as { props: { services: Array<{ id: string }> } }
        expect(list.props.services.map((s) => s.id)).toEqual([ids.crc.service])
        const svc = (await ServicePage(params(ids.crc.service))) as { props: { page: ArchiveServicePage } }
        const shown = [...svc.props.page.songs, ...svc.props.page.teachings].map((i) => i.id)
        expect(shown).not.toEqual(expect.arrayContaining(["crc-held"]))
        expect(shown.some((x) => /held|hidden|nomedia|membersvc/.test(x))).toBe(false)
        const song = (await SongPage(params("song-crc-lecha"))) as { props: { page: ArchiveSongPage } }
        expect(song.props.page.takes.every((t) => t.mediaUrl?.startsWith("/media/"))).toBe(true)
    })

    it("held, unreleased and members-visibility services are not found, even by id", async () => {
        for (const id of [ids.crc.held, ids.crc.unreleased, ids.crc.membersOnly]) expect(await outcome(() => ServicePage(params(id)))).toBe("not_found")
    })

    it("a brotherslazaroff service or song id on the crc host is not found", async () => {
        expect(await outcome(() => ServicePage(params(ids.brotherslazaroff.service)))).toBe("not_found")
        expect(await outcome(() => SongPage(params("song-brotherslazaroff-lecha")))).toBe("not_found")
    })

    it("the index is the host's, varies by host and may be cached publicly", async () => {
        const res = await indexGET()
        expect(res.status).toBe(200)
        expect(res.headers.get("vary")).toMatch(/host/i)
        expect(res.headers.get("cache-control")).toMatch(/public/)
        const body = JSON.stringify(await res.json())
        expect(body).toContain(ids.crc.service)
        expect(body).not.toContain(ids.brotherslazaroff.service)
        expect(body).not.toMatch(/Members only|No public copy/)
    })

    it("sitemap lists the archive and its public services, and robots allows it", async () => {
        const urls = (await sitemap()).map((e) => e.url)
        expect(urls.some((u) => u.endsWith("/archive"))).toBe(true)
        expect(urls.some((u) => u.endsWith(`/archive/s/${ids.crc.service}`))).toBe(true)
        for (const bad of [ids.crc.held, ids.crc.unreleased, ids.crc.membersOnly, ids.brotherslazaroff.service]) expect(urls.join("\n")).not.toContain(bad)
        const allow = (await robots()).rules as { allow: string[] }
        expect(allow.allow).toContain("/archive")
    })

    it("sitemap and robots say nothing about the archive while the flag is off", async () => {
        h.flags = {}
        expect((await sitemap()).some((e) => e.url.includes("/archive"))).toBe(false)
        expect(((await robots()).rules as { allow: string[] }).allow).not.toContain("/archive")
    })
})

describe("brotherslazaroff (members): nothing public", () => {
    beforeEach(() => {
        h.org = "brotherslazaroff"
    })

    it("a signed-out visitor gets not found everywhere, never a redirect", async () => {
        for (const f of everyPage(ids.brotherslazaroff.service, "song-brotherslazaroff-lecha")) expect(await outcome(f)).toBe("not_found")
        const res = await indexGET()
        expect(res.status).toBe(404)
        expect(res.headers.get("location")).toBeNull()
    })

    it("a signed-in member of this tenant sees released items of either visibility", async () => {
        h.user = member("brotherslazaroff")
        for (const f of everyPage(ids.brotherslazaroff.service, "song-brotherslazaroff-lecha")) expect(await outcome(f)).toBe("found")
        const list = (await ArchivePage()) as { props: { services: Array<{ id: string }> } }
        expect(list.props.services.map((s) => s.id)).toEqual([ids.brotherslazaroff.membersOnly, ids.brotherslazaroff.service])
        expect(await outcome(() => ServicePage(params(ids.brotherslazaroff.membersOnly)))).toBe("found")
        for (const bad of [ids.brotherslazaroff.held, ids.brotherslazaroff.unreleased, ids.crc.service]) expect(await outcome(() => ServicePage(params(bad)))).toBe("not_found")
    })

    it("a signed-in person who is not a member of this tenant, or has no role, gets not found", async () => {
        h.user = member("crc")
        expect(await outcome(() => ArchivePage())).toBe("not_found")
        h.user = member("brotherslazaroff", { isMember: false, role: "pending" })
        expect(await outcome(() => ArchivePage())).toBe("not_found")
    })

    it("the index is private and varies by host and cookie", async () => {
        h.user = member("brotherslazaroff")
        const res = await indexGET()
        expect(res.status).toBe(200)
        expect(res.headers.get("cache-control")).toMatch(/private|no-store/)
        expect(res.headers.get("vary")).toMatch(/host/i)
        const body = JSON.stringify(await res.json())
        expect(body).not.toContain(ids.crc.service)
    })

    it("sitemap and robots carry nothing of the archive", async () => {
        const urls = (await sitemap()).map((e) => e.url).join("\n")
        expect(urls).not.toContain("/archive")
        expect(urls).not.toContain(ids.brotherslazaroff.service)
        expect(((await robots()).rules as { allow: string[] }).allow).not.toContain("/archive")
    })
})
