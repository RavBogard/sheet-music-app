// @vitest-environment node
/**
 * Service recording E: feeds, chapters, embeds and oEmbed, for both tenants.
 * The host's tenant and the feature flag are mocked at their sources; the
 * readers, routes and renderers are real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "@/lib/service-recordings/__tests__/fake-firestore"
import { seedArchive, SREC, type SeedIds } from "./seed"

let db = new PathFirestore()
const who = vi.hoisted(() => ({ host: "crc", on: new Set<string>(["crc", "brotherslazaroff"]), reqHost: "centralreform.live" }))

vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => db }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => ({ orgId: who.host, config: null }) }))
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: who.reqHost }) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return {
        getOrgConfig: async (orgId: string) => {
            const c = codeOrgConfig(orgId)
            return c ? { ...c, features: { ...c.features, serviceRecordings: who.on.has(orgId) } } : null
        },
        orgConfigSource: () => "code",
    }
})

import { GET as servicesFeed } from "@/app/archive/feed/services.xml/route"
import { GET as teachingsFeed } from "@/app/archive/feed/teachings.xml/route"
import { GET as testFeed } from "@/app/archive/feed/test/[token]/services.xml/route"
import { GET as chapters } from "@/app/archive/feed/chapters/[file]/route"
import { GET as oembed } from "@/app/api/oembed/route"
import { getEmbedLatest, getEmbedService, getEmbedTeaching } from "../embed"
import { episodeGuid } from "../feeds"

const ctx = <T extends Record<string, string>>(p: T) => ({ params: Promise.resolve(p) })
let crc: SeedIds
let bl: SeedIds

function patch(path: string, over: Record<string, unknown>) {
    db.seed(path, { ...(db.read(path) ?? {}), ...over })
}

beforeEach(async () => {
    db = new PathFirestore()
    who.host = "crc"
    who.reqHost = "centralreform.live"
    who.on = new Set(["crc", "brotherslazaroff"])
    vi.stubEnv("ARCHIVE_FEED_TEST_TOKEN", "")
    const store = { collection: (n: string) => ({ doc: (id: string) => ({ set: (d: Record<string, unknown>) => db.collection(n).doc(id).set(d) }) }) }
    crc = await seedArchive(store, "crc", 100)
    bl = await seedArchive(store, "brotherslazaroff", 200)
    for (const [org, ids] of [["crc", crc], ["brotherslazaroff", bl]] as const) {
        patch(`service_recordings/${ids.service}`, { mix: { object: `${org}/service/${ids.service}/mix/mix.mp3`, size: 12345, ext: "mp3", sha256: "x", crc32c: "y", storageClass: "STANDARD" }, startedAt: { seconds: 1, nanoseconds: 0 }, endedAt: { seconds: 3601, nanoseconds: 0 } })
        // teachings: a sermon (seeded), a B'nei Mitzvah and a short one
        const teach = (id: string, over: Record<string, unknown>) => {
            db.seed(`recordings/${id}`, { ...(db.read(`recordings/${org}-teach`) as object), ...over })
            db.seed(`recordings/${id}/private/media`, { orgId: org, serviceRecordingId: ids.service, object: `${org}/service/${ids.service}/clip/${id}.mp3`, size: 777, sha256: "s", crc32c: "c", ext: "mp3" })
        }
        db.seed(`recordings/${org}-teach/private/media`, { orgId: org, serviceRecordingId: ids.service, object: `${org}/service/${ids.service}/clip/t.mp3`, size: 555, sha256: "s", crc32c: "c", ext: "mp3" })
        patch(`recordings/${org}-teach`, { publicMedia: "teach-aaaaaa.mp3" })
        teach(`${org}-bm`, { teachingKind: "bnei_mitzvah", title: "Dvar of Jamie Student", speaker: "Jamie Student", publicMedia: "bm-aaaaaa.mp3" })
        teach(`${org}-short`, { teachingKind: "short", title: "Short thought", publicMedia: "short-aaaaaa.mp3" })
        teach(`${org}-held-t`, { status: "held", title: "Held Teaching", publicMedia: "heldt-aaaaaa.mp3" })
    }
})

const FORBIDDEN = ["storagePath", "secret-", "private-original", "/box/", "ingestKey", "sha256", "recorderId", "flac", "Withheld Song", "Held Teaching", "Members only", "brotherslazaroff"]

describe("services feed", () => {
    it("lists exactly the released public service with a public mix, with enclosure, size and chapters link", async () => {
        const res = await servicesFeed()
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8")
        expect(res.headers.get("cache-control")).toBe("public, s-maxage=300")
        expect(res.headers.get("vary")).toBe("Host")
        const xml = await res.text()
        expect(xml.match(/<item>/g)).toHaveLength(1)
        expect(xml).toContain(`<guid isPermaLink="false">crc:service:${crc.service}</guid>`)
        expect(xml).toMatch(/<enclosure url="https:\/\/centralreform\.live\/media\/mix-crc-[^"]+\.mp3" length="12345" type="audio\/mpeg"\/>/)
        expect(xml).toContain("<itunes:duration>3600</itunes:duration>")
        expect(xml).toContain(`url="https://centralreform.live/archive/feed/chapters/${crc.service}.json"`)
        expect(xml).not.toContain("<itunes:image")
        expect(xml).not.toContain("<itunes:owner")
        expect(xml).not.toContain("itunes:block")
        for (const f of FORBIDDEN) expect(xml).not.toContain(f)
        for (const id of [crc.held, crc.unreleased, crc.membersOnly, bl.service]) expect(xml).not.toContain(id)
    })

    it("leaves a service out when its size is unknown or its type disagrees (never length 0)", async () => {
        patch(`service_recordings/${crc.service}`, { mix: { object: "x", size: 0, ext: "mp3" } })
        expect(await (await servicesFeed()).text()).not.toContain("<item>")
        patch(`service_recordings/${crc.service}`, { mix: { object: "x", size: 10, ext: "flac" } })
        expect(await (await servicesFeed()).text()).not.toContain("<item>")
        patch(`service_recordings/${crc.service}`, { mix: undefined })
        expect(await (await servicesFeed()).text()).not.toContain("<item>")
    })

    it("guid does not change when the public mix is re-cut or renamed", async () => {
        const before = await (await servicesFeed()).text()
        patch(`service_recordings/${crc.service}`, { publicMix: "mix-recut-zzzzzz.mp3", name: "Renamed" })
        const after = await (await servicesFeed()).text()
        const g = (x: string) => /<guid[^>]*>([^<]+)</.exec(x)![1]
        expect(g(after)).toBe(g(before))
        expect(after).toContain("mix-recut-zzzzzz.mp3")
        expect(episodeGuid("crc", "service", "srec-1")).toBe("crc:service:srec-1")
    })

    it("escapes hostile titles", async () => {
        patch(`service_recordings/${crc.service}`, { name: `A & B <x> ]]> "q" \u0001 שלום` })
        const xml = await (await servicesFeed()).text()
        expect(xml).toContain("A &amp; B &lt;x&gt; ]]&gt; &quot;q&quot;  שלום")
        expect(xml).not.toContain("\u0001")
    })
})

describe("teachings feed", () => {
    it("has the sermon only: a released public B'nei Mitzvah teaching with a public copy is in no feed; stable guid by recording id", async () => {
        // The B'nei Mitzvah teaching is released, public and has a public copy of known size: only its kind keeps it out.
        expect((await getEmbedTeaching(db as never, "crc", "crc-bm"))?.id).toBe("crc-bm")
        const xml = await (await teachingsFeed()).text()
        expect(xml.match(/<item>/g)).toHaveLength(1)
        expect(xml).toContain("<guid isPermaLink=\"false\">crc:teaching:crc-teach</guid>")
        expect(xml).not.toContain("crc-bm")
        expect(xml).not.toContain("B&apos;nei Mitzvah")
        for (const f of ["Jamie", "bm-aaaaaa", "Short thought", "crc-short", ...FORBIDDEN.filter((x) => x !== "Withheld Song")]) expect(xml).not.toContain(f)
        expect(xml).not.toContain("podcast:chapters")
        expect(xml).toMatch(/length="555"/)
    })

    it("guid is unchanged by a change to publicMedia", async () => {
        const g = async () => /crc:teaching:crc-teach/.test(await (await teachingsFeed()).text())
        expect(await g()).toBe(true)
        patch("recordings/crc-teach", { publicMedia: "teach-recut-bbbbbb.mp3" })
        expect(await g()).toBe(true)
    })

    it("a teaching with no size is left out", async () => {
        db.seed("recordings/crc-teach/private/media", { orgId: "crc", serviceRecordingId: crc.service, ext: "mp3" })
        expect(await (await teachingsFeed()).text()).not.toContain("<item>")
    })
})

describe("tenant gate", () => {
    it("brotherslazaroff gets a plain 404 on every route, flag on or off", async () => {
        who.host = "brotherslazaroff"
        vi.stubEnv("ARCHIVE_FEED_TEST_TOKEN", "t".repeat(20))
        const unknown = await chapters(new Request("http://x"), ctx({ file: "nope" }))
        for (const res of [
            await servicesFeed(),
            await teachingsFeed(),
            await testFeed(new Request("http://x"), ctx({ token: "t".repeat(20) })),
            await chapters(new Request("http://x"), ctx({ file: `${bl.service}.json` })),
            await oembed(new NextRequest(`https://brotherslazaroff.live/api/oembed?url=${encodeURIComponent(`https://brotherslazaroff.live/archive/s/${bl.service}`)}`)),
        ]) {
            expect(res.status).toBe(404)
            expect(await res.text()).toBe(await unknown.clone().text())
        }
        expect((await getEmbedService(db as never, "brotherslazaroff", bl.service))?.id).toBe(bl.service) // readers are tenant-scoped; the route gate (embedContext) is what closes BL
    })

    it("crc with its flag off gets 404", async () => {
        who.on.delete("crc")
        expect((await servicesFeed()).status).toBe(404)
        expect((await teachingsFeed()).status).toBe(404)
    })
})

describe("test feed", () => {
    const TOKEN = "correct-horse-battery"
    it("serves blocked, noindex feed only with the right token", async () => {
        vi.stubEnv("ARCHIVE_FEED_TEST_TOKEN", TOKEN)
        const ok = await testFeed(new Request("http://x"), ctx({ token: TOKEN }))
        expect(ok.status).toBe(200)
        expect(ok.headers.get("x-robots-tag")).toContain("noindex")
        expect(await ok.text()).toContain("<itunes:block>Yes</itunes:block>")
        expect((await testFeed(new Request("http://x"), ctx({ token: "wrong-wrong-wrong-wrong" }))).status).toBe(404)
        expect((await testFeed(new Request("http://x"), ctx({ token: "" }))).status).toBe(404)
    })
    it("unset or short token never matches", async () => {
        expect((await testFeed(new Request("http://x"), ctx({ token: "" }))).status).toBe(404)
        vi.stubEnv("ARCHIVE_FEED_TEST_TOKEN", "short")
        expect((await testFeed(new Request("http://x"), ctx({ token: "short" }))).status).toBe(404)
    })
})

describe("chapters document", () => {
    it("is the marks the page shows: the withheld mark stays withheld", async () => {
        const res = await chapters(new Request("http://x"), ctx({ file: `${crc.service}.json` }))
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toContain("application/json+chapters")
        const text = await res.text()
        const doc = JSON.parse(text)
        expect(doc.chapters.map((c: { title: string }) => c.title)).toEqual(["Opening", "Lecha Dodi"])
        expect(text).not.toContain("Withheld Song")
    })
    it("404 for unreleased, members-only, other tenant's and malformed ids", async () => {
        for (const f of [crc.held, crc.unreleased, crc.membersOnly, bl.service, "srec-bad", "../x"]) {
            expect((await chapters(new Request("http://x"), ctx({ file: `${f}.json` }))).status).toBe(404)
        }
        expect((await chapters(new Request("http://x"), ctx({ file: crc.service }))).status).toBe(404)
    })
})

describe("embed readers", () => {
    it("service embed: chapters without the withheld mark; held, unreleased, members-only and other tenants absent", async () => {
        const e = (await getEmbedService(db as never, "crc", crc.service))!
        expect(e.chapters.map((c) => c.title)).toEqual(["Opening", "Lecha Dodi"])
        expect(e.src).toMatch(/^\/media\//)
        for (const id of [crc.held, crc.unreleased, crc.membersOnly, bl.service]) expect(await getEmbedService(db as never, "crc", id)).toBeNull()
    })
    it("latest is the newest public service with a mix", async () => {
        expect((await getEmbedLatest(db as never, "crc"))?.id).toBe(crc.service)
        patch(`service_recordings/${crc.service}`, { publicMix: undefined })
        expect(await getEmbedLatest(db as never, "crc")).toBeNull()
    })
    it("teaching embed: live teaching only, generic title for B'nei Mitzvah, no cross-tenant", async () => {
        expect((await getEmbedTeaching(db as never, "crc", "crc-teach"))?.title).toBe("Sermon")
        const bm = (await getEmbedTeaching(db as never, "crc", "crc-bm"))!
        expect(bm.title).toBe("B'nei Mitzvah · 2026-12-04")
        expect(JSON.stringify(bm)).not.toContain("Jamie")
        for (const id of ["crc-held-t", "brotherslazaroff-teach", "crc-r1", "nope"]) expect(await getEmbedTeaching(db as never, "crc", id)).toBeNull()
    })
})

describe("oEmbed", () => {
    const call = (url: string, extra = "") => oembed(new NextRequest(`https://centralreform.live/api/oembed?url=${encodeURIComponent(url)}${extra}`))
    it("answers a rich iframe for a service and a teaching on the tenant's own host", async () => {
        const res = await call(`https://centralreform.live/archive/s/${crc.service}`, "&format=json")
        expect(res.status).toBe(200)
        const j = await res.json()
        expect(j.type).toBe("rich")
        expect(j.html).toContain(`src="https://centralreform.live/embed/s/${crc.service}"`)
        expect((await call("https://www.centralreform.live/archive/t/crc-teach")).status).toBe(200)
    })
    it("404 for another host, scheme, path, id, tenant or a hidden item", async () => {
        const bad = [
            `https://evil.example/archive/s/${crc.service}`,
            `https://centralreform.live.evil.example/archive/s/${crc.service}`,
            `http://centralreform.live/archive/s/${crc.service}`,
            `https://user@centralreform.live/archive/s/${crc.service}`,
            `https://centralreform.live/archive/song/x`,
            `https://centralreform.live/archive/s/${crc.service}/review`,
            `https://centralreform.live/archive/s/${bl.service}`,
            `https://centralreform.live/archive/s/${crc.held}`,
            `https://centralreform.live/archive/s/${crc.membersOnly}`,
            `https://centralreform.live/archive/t/crc-held-t`,
            `https://centralreform.live/archive/t/brotherslazaroff-teach`,
            "not a url",
        ]
        for (const u of bad) expect((await call(u)).status, u).toBe(404)
        expect((await oembed(new NextRequest("https://centralreform.live/api/oembed"))).status).toBe(404)
    })
    it("never reflects input into the html", async () => {
        const j = await (await call(`https://centralreform.live/archive/s/${crc.service}?x="><script>`)).json()
        expect(j.html).not.toContain("script")
    })
})

void SREC
