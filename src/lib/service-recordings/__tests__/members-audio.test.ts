// @vitest-environment node
/**
 * Service recording C2: the members' audio route (/api/archive/audio/[id]) and
 * the Rehearse featured lookup, for both tenants and across them. The host's
 * tenant and the signed-in person are mocked at their sources (request-org,
 * server-auth); everything else is real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "./fake-firestore"

let db = new PathFirestore()
const who = vi.hoisted(() => ({
    host: "brotherslazaroff",
    user: null as null | { uid: string; isMember: boolean; orgId: string },
    off: new Set<string>(),
    signed: [] as Array<{ bucket: string; object: string; ttlMs: number }>,
    signFails: false,
}))

vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => db }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null }))
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => ({ orgId: who.host, config: null }) }))
vi.mock("@/lib/server-auth", () => ({ getServerUser: async () => who.user }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return {
        getOrgConfig: async (orgId: string) => {
            const c = codeOrgConfig(orgId)
            return c ? { ...c, features: { ...c.features, serviceRecordings: !who.off.has(orgId) } } : null
        },
        orgConfigSource: () => "code",
    }
})
vi.mock("@/lib/service-recordings/storage", () => ({
    privateMediaBucket: () => "media-private",
    publicMediaBucket: () => "media-public",
    signedReadUrl: async (bucket: string, object: string, ttlMs: number) => {
        if (who.signFails) throw new Error(`signing failed for ${bucket}/${object}`)
        who.signed.push({ bucket, object, ttlMs })
        return `https://storage.googleapis.com/${bucket}/${object}?X-Goog-Signature=abc`
    },
}))

const CRC = "crc"
const BL = "brotherslazaroff"
const SID = { [CRC]: "srec-0000000000000000c001", [BL]: "srec-0000000000000000b001" } as Record<string, string>
const UNRELEASED = { [CRC]: "srec-0000000000000000c002", [BL]: "srec-0000000000000000b002" } as Record<string, string>

function seed(org: string) {
    const svc = (id: string, state: string) =>
        db.seed(`service_recordings/${id}`, {
            orgId: org,
            recorderId: "rcdr-0",
            state,
            visibility: org === CRC ? "public" : "members",
            eventDate: "2026-12-11",
            mix: { object: `${org}/service/${id}/mix/mix.mp3`, size: 1, sha256: "x", crc32c: "y", ext: "mp3", storageClass: "STANDARD" },
        })
    svc(SID[org], "released")
    svc(UNRELEASED[org], "processed")
    const rec = (id: string, sid: string, over: Record<string, unknown> = {}, object = `${org}/service/${sid}/clip/clip-p001.mp3`) => {
        db.seed(`recordings/${id}`, { orgId: org, serviceRecordingId: sid, status: "live", title: "Lecha Dodi", songId: `song-${org}`, ...over })
        db.seed(`recordings/${id}/private/media`, { orgId: org, serviceRecordingId: sid, object, size: 1, sha256: "x", crc32c: "y", ext: "mp3" })
    }
    rec(`${org}-live`, SID[org])
    rec(`${org}-held`, SID[org], { status: "held" })
    rec(`${org}-hidden`, SID[org], { status: "hidden" })
    rec(`${org}-unrel`, UNRELEASED[org])
    rec(`${org}-badpath`, SID[org], {}, `${org === CRC ? BL : CRC}/service/${SID[org]}/clip/clip-p001.mp3`)
    db.seed(`recordings/${org}-noprivate`, { orgId: org, serviceRecordingId: SID[org], status: "live", title: "x" })
}

async function get(id: string) {
    const { GET } = await import("@/app/api/archive/audio/[id]/route")
    const res = await GET(new NextRequest(`https://x.test/api/archive/audio/${encodeURIComponent(id)}`, { headers: { range: "bytes=0-1" } }), {
        params: Promise.resolve({ id }),
    })
    return { status: res.status, location: res.headers.get("location"), cache: res.headers.get("cache-control"), body: await res.text() }
}

const member = (org: string) => ({ uid: `m-${org}`, isMember: true, orgId: org })

beforeEach(() => {
    db = new PathFirestore()
    who.host = BL
    who.user = null
    who.off.clear()
    who.signed.length = 0
    seed(CRC)
    seed(BL)
})

describe("GET /api/archive/audio/[id]", () => {
    for (const org of [CRC, BL]) {
        it(`${org}: a signed-in member of the host gets a 10-minute signed URL for a released, playable item and for the whole mix`, async () => {
            who.host = org
            who.user = member(org)
            const item = await get(`${org}-live`)
            expect(item.status).toBe(302)
            expect(item.cache).toBe("private, no-store")
            expect(item.location).toContain(`/media-private/${org}/service/${SID[org]}/clip/clip-p001.mp3`)
            const mix = await get(`s-${SID[org]}`)
            expect(mix.status).toBe(302)
            expect(mix.location).toContain(`${org}/service/${SID[org]}/mix/mix.mp3`)
            expect(who.signed.every((s) => s.ttlMs === 10 * 60 * 1000 && s.bucket === "media-private")).toBe(true)
        })
    }

    it("the same 404 for signed out, a non-member, another tenant's member, and the other tenant's ids on this host", async () => {
        const answers: Array<Awaited<ReturnType<typeof get>>> = []
        who.host = BL
        who.user = null
        answers.push(await get(`${BL}-live`))
        who.user = { uid: "guest", isMember: false, orgId: BL }
        answers.push(await get(`${BL}-live`))
        // A crc member on the brotherslazaroff host (their session resolves against the host).
        who.user = { uid: "m-crc", isMember: true, orgId: CRC }
        answers.push(await get(`${BL}-live`))
        // A brotherslazaroff member asking for crc's item or mix on the brotherslazaroff host.
        who.user = member(BL)
        answers.push(await get(`${CRC}-live`))
        answers.push(await get(`s-${SID[CRC]}`))
        // And the other way round.
        who.host = CRC
        who.user = member(CRC)
        answers.push(await get(`${BL}-live`))
        answers.push(await get(`s-${SID[BL]}`))
        for (const a of answers) expect(a).toEqual({ status: 404, location: null, cache: "private, no-store", body: "Not found" })
        expect(who.signed).toHaveLength(0)
    })

    it("404 for held, hidden, unreleased, no private object, an object outside its own prefix, unknown and malformed ids, and the flag off", async () => {
        who.host = BL
        who.user = member(BL)
        for (const id of [`${BL}-held`, `${BL}-hidden`, `${BL}-unrel`, `s-${UNRELEASED[BL]}`, `${BL}-noprivate`, `${BL}-badpath`, "nope", "s-../x", "../etc", "s-srec-1"]) {
            expect((await get(id)).status, id).toBe(404)
        }
        who.off.add(BL)
        expect((await get(`${BL}-live`)).status).toBe(404)
        expect(who.signed).toHaveLength(0)
    })
})

describe("the Rehearse featured lookup (featured-server)", () => {
    it("never offers a members-visibility service's clip, featured or not, and never another tenant's", async () => {
        const { getFeaturedForSongs } = await import("@/lib/recordings/featured-server")
        db.seed(`recordings/${BL}-live`, { ...db.read(`recordings/${BL}-live`)!, featured: true, publicMedia: "abcdef0123456789.mp3" })
        expect(await getFeaturedForSongs(db as never, BL, [`song-${BL}`])).toEqual({})
        // A legacy take of that song is still offered.
        db.seed("recordings/bl-legacy", { orgId: BL, songId: `song-${BL}`, title: "Old take", storagePath: "recordings/bl-legacy.mp3" })
        expect(await getFeaturedForSongs(db as never, BL, [`song-${BL}`])).toEqual({ [`song-${BL}`]: { id: "bl-legacy", title: "Old take", url: "/api/recordings/file/bl-legacy" } })
        // Another tenant asking for this song id: nothing.
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${BL}`])).toEqual({})
    })

    it("offers a public, released service clip by its public copy only", async () => {
        const { getFeaturedForSongs } = await import("@/lib/recordings/featured-server")
        // Live but no public copy (not released yet), or its service unreleased: not offered.
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${CRC}`])).toEqual({})
        db.seed(`recordings/${CRC}-unrel`, { ...db.read(`recordings/${CRC}-unrel`)!, publicMedia: "0123456789abcdef.mp3" })
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${CRC}`])).toEqual({})
        db.seed(`recordings/${CRC}-live`, { ...db.read(`recordings/${CRC}-live`)!, publicMedia: "fedcba9876543210.mp3" })
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${CRC}`])).toEqual({ [`song-${CRC}`]: { id: `${CRC}-live`, title: "Lecha Dodi", url: "/media/fedcba9876543210.mp3" } })
        // The same clip on a members-visibility service: gone.
        db.seed(`service_recordings/${SID[CRC]}`, { ...db.read(`service_recordings/${SID[CRC]}`)!, visibility: "members" })
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${CRC}`])).toEqual({})
    })
})

describe("C2 fix round", () => {
    it("a failed lookup is logged by a short code, never the error text (it can hold a storage path)", async () => {
        const { logger } = await import("@/lib/logger")
        const warn = vi.mocked(logger.warn)
        warn.mockClear()
        who.host = BL
        who.user = member(BL)
        who.signFails = true
        try {
            expect((await get(`${BL}-live`)).status).toBe(404)
        } finally {
            who.signFails = false
        }
        expect(warn).toHaveBeenCalled()
        const logged = JSON.stringify(warn.mock.calls)
        expect(logged).toContain("members_audio_lookup_failed")
        expect(logged).not.toMatch(/\/service\/|signing failed/)
    })

    it("the featured lookup reads every service it needs in one batch", async () => {
        const { getFeaturedForSongs } = await import("@/lib/recordings/featured-server")
        db.seed(`recordings/${CRC}-live`, { ...db.read(`recordings/${CRC}-live`)!, publicMedia: "fedcba9876543210.mp3" })
        db.seed(`recordings/${CRC}-unrel`, { ...db.read(`recordings/${CRC}-unrel`)!, publicMedia: "0123456789abcdef.mp3" })
        const before = db.getAllCalls
        expect(await getFeaturedForSongs(db as never, CRC, [`song-${CRC}`])).toEqual({ [`song-${CRC}`]: { id: `${CRC}-live`, title: "Lecha Dodi", url: "/media/fedcba9876543210.mp3" } })
        expect(db.getAllCalls - before).toBe(1)
    })
})
