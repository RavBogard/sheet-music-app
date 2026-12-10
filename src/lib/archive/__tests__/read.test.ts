import { describe, expect, it } from "vitest"

import { PathFirestore } from "@/lib/service-recordings/__tests__/fake-firestore"
import { buildArchiveIndex, getServicePage, getSetlistTakes, getSongPage, listServices } from "../read"
import { seedArchive, SREC } from "./seed"

type Db = Parameters<typeof listServices>[0]

async function world() {
    const fake = new PathFirestore()
    const store = { collection: (n: string) => ({ doc: (id: string) => ({ set: (d: Record<string, unknown>) => fake.collection(n).doc(id).set(d) }) }) }
    const crc = await seedArchive(store, "crc", 100)
    const bl = await seedArchive(store, "brotherslazaroff", 200)
    return { db: fake as unknown as Db, crc, bl }
}

const SECRETS = ["storagePath", "secret-", "private-original", "/box/", "ingestKey", "orgId", "object", "sha256", "stems", "flac", "brotherslazaroff", "recorderId"]

describe("archive readers: what shows", () => {
    it("crc public viewer: only released + public services of crc, newest first", async () => {
        const { db, crc } = await world()
        const list = await listServices(db, "crc", "public")
        expect(list.map((s) => s.id)).toEqual([crc.service])
    })

    it("members viewer on brotherslazaroff also sees its members-visibility service, still never unreleased or held", async () => {
        const { db, bl } = await world()
        const ids = (await listServices(db, "brotherslazaroff", "members")).map((s) => s.id)
        expect(ids).toEqual([bl.membersOnly, bl.service]) // newest eventDate first
        expect(ids).not.toContain(bl.held)
        expect(ids).not.toContain(bl.unreleased)
    })

    it("a tenant never sees the other tenant's services, with either viewer", async () => {
        const { db, crc, bl } = await world()
        for (const viewer of ["public", "members"] as const) {
            expect((await listServices(db, "crc", viewer)).map((s) => s.id)).not.toContain(bl.service)
            expect((await listServices(db, "brotherslazaroff", viewer)).map((s) => s.id)).not.toContain(crc.service)
        }
    })

    it("service page: songs in setlist order, teachings apart; held, hidden, unreleased-service and no-public-copy items absent", async () => {
        const { db, crc } = await world()
        const page = (await getServicePage(db, "crc", "public", crc.service))!
        expect(page.service.ledBy).toBe("Rabbi Test")
        expect(page.service.mediaUrl).toMatch(/^\/media\/mix-crc-.+\.mp3$/)
        // setlist order: t2 (order 1) before t1 (order 2); the featured clip also sits on t2.
        expect(page.songs.map((s) => s.title)).toEqual(["Lecha Dodi", "Lecha Dodi", "Shalom Rav"])
        expect(page.teachings.map((s) => s.title)).toEqual(["Sermon"])
        const all = [...page.songs, ...page.teachings].map((i) => i.id)
        for (const bad of ["crc-held", "crc-hidden", "crc-nomedia", "crc-heldsvc", "crc-membersvc"]) expect(all).not.toContain(bad)
        expect(page.service.chapters.map((c) => c.atSec)).toEqual([0, 600])
    })

    it("a chapter mark whose row has only hidden items is not sent; with no whole-service audio no marks are sent", async () => {
        const { db, crc } = await world()
        const page = (await getServicePage(db, "crc", "public", crc.service))!
        expect(JSON.stringify(page)).not.toContain("Withheld Song")
        // A teaching has no row: once hidden, a mark at its start (its title may be a leader's own words) is withheld by time.
        await db.collection("recordings").doc("crc-teach").update({ status: "hidden", source: { startSec: 1800, endSec: 2400 } })
        const marks = [...((await db.collection("service_recordings").doc(crc.service).get()).data()!.chapters as unknown[]), { atSec: 1801, title: "Private Sermon Title", kind: "teaching" }]
        await db.collection("service_recordings").doc(crc.service).update({ chapters: marks })
        expect(JSON.stringify(await getServicePage(db, "crc", "public", crc.service))).not.toContain("Private Sermon Title")
        await db.collection("service_recordings").doc(crc.service).update({ publicMix: "../bad" })
        const bare = (await getServicePage(db, "crc", "public", crc.service))!
        expect(bare.service.mediaUrl).toBeNull()
        expect(bare.service.chapters).toEqual([])
    })

    it("a members viewer hears an item with no public copy through the members' audio route; the public viewer never gets that address", async () => {
        const { db, bl, crc } = await world()
        const page = (await getServicePage(db, "brotherslazaroff", "members", bl.service))!
        const nomedia = page.songs.find((s) => s.id === "brotherslazaroff-nomedia")!
        expect(nomedia.mediaUrl).toBe("/api/archive/audio/brotherslazaroff-nomedia")
        expect(page.songs.find((s) => s.id === "brotherslazaroff-held")).toBeUndefined()
        // A service with no public mix: the members' route for the whole mix, with its marks.
        await db.collection("service_recordings").doc(bl.service).update({ publicMix: null })
        const bare = (await getServicePage(db, "brotherslazaroff", "members", bl.service))!
        expect(bare.service.mediaUrl).toBe(`/api/archive/audio/s-${bl.service}`)
        expect(bare.service.chapters.length).toBeGreaterThan(0)
        const pub = JSON.stringify(await getServicePage(db, "crc", "public", crc.service))
        expect(pub).not.toContain("/api/archive/audio/")
    })

    it("a service page is not found for the other tenant, an unreleased service, a members-only service on the public viewer, or a malformed id", async () => {
        const { db, crc, bl } = await world()
        expect(await getServicePage(db, "brotherslazaroff", "members", crc.service)).toBeNull()
        expect(await getServicePage(db, "crc", "public", bl.service)).toBeNull()
        expect(await getServicePage(db, "crc", "public", crc.held)).toBeNull()
        expect(await getServicePage(db, "crc", "public", crc.unreleased)).toBeNull()
        expect(await getServicePage(db, "crc", "public", crc.membersOnly)).toBeNull()
        expect(await getServicePage(db, "crc", "public", "../etc")).toBeNull()
        expect(await getServicePage(db, "crc", "public", SREC(999))).toBeNull()
    })

    it("song takes: newest first, featured marked, other tenant's song id and held/hidden takes absent", async () => {
        const { db, crc } = await world()
        const page = (await getSongPage(db, "crc", "public", "song-crc-lecha"))!
        expect(page.title).toBe("Lecha Dodi")
        expect(page.takes.map((t) => t.id)).toEqual(["crc-r1", "crc-feat"])
        expect(page.takes.find((t) => t.id === "crc-feat")!.featured).toBe(true)
        expect(page.takes.find((t) => t.id === "crc-r1")!.featured).toBe(false)
        const ids = page.takes.map((t) => t.id)
        for (const bad of ["crc-held", "crc-hidden", "crc-nomedia", "crc-heldsvc", "crc-membersvc", "crc-teach"]) expect(ids).not.toContain(bad)
        expect(crc.service).toBeTruthy()
        // A crc song id on the other tenant's reader: not found.
        expect(await getSongPage(db, "brotherslazaroff", "members", "song-crc-lecha")).toBeNull()
        expect(await getSongPage(db, "crc", "public", "song-brotherslazaroff-lecha")).toBeNull()
    })

    it("a past setlist maps each row to that service's own take and names the service", async () => {
        const { db, crc, bl } = await world()
        const taken = (await getSetlistTakes(db, "crc", "public", crc.setlist))!
        expect(taken.serviceId).toBe(crc.service)
        expect(taken.byTrack.t2.src).toMatch(/^\/media\/clip-/)
        expect(taken.byTrack.t1.title).toBe("Shalom Rav")
        // The other tenant's setlist id on this tenant: nothing.
        expect(await getSetlistTakes(db, "crc", "public", bl.setlist)).toBeNull()
    })

    it("search index: only shown services and the titles of shown takes", async () => {
        const { db } = await world()
        const idx = await buildArchiveIndex(db, "crc", "public")
        expect(idx.services).toHaveLength(1)
        expect(idx.services[0].songs.sort()).toEqual(["Lecha Dodi", "Shalom Rav"])
        expect(JSON.stringify(idx)).not.toMatch(/No public copy|From processed|Members take/)
    })

    it("no response carries a storage path, object name, source file, tenant id or stem count", async () => {
        const { db, crc, bl } = await world()
        const out = JSON.stringify([
            await getServicePage(db, "crc", "public", crc.service),
            await getSongPage(db, "crc", "public", "song-crc-lecha"),
            await getSetlistTakes(db, "crc", "public", crc.setlist),
            await buildArchiveIndex(db, "crc", "public"),
        ])
        for (const s of SECRETS.filter((x) => x !== "brotherslazaroff")) expect(out, s).not.toContain(s)
        expect(out).not.toContain("brotherslazaroff")
        const out2 = JSON.stringify([await getServicePage(db, "brotherslazaroff", "members", bl.service), await buildArchiveIndex(db, "brotherslazaroff", "members")])
        for (const s of ["storagePath", "secret-", "private-original", "/box/", "ingestKey", "sha256", "recorderId"]) expect(out2, s).not.toContain(s)
        expect(out2).not.toContain('"crc"')
    })

    it("a bad public media name is never linked", async () => {
        const { db, crc } = await world()
        await (db as unknown as PathFirestore).collection("recordings").doc("crc-r1").set({ publicMedia: "../../etc/passwd" }, { merge: true })
        const page = (await getServicePage(db, "crc", "public", crc.service))!
        expect(page.songs.find((s) => s.id === "crc-r1")).toBeUndefined()
    })
})
