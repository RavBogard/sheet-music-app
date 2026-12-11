// @vitest-environment node
/**
 * Service recording D2: the leaders' review screen's server side (data,
 * peaks, mix link, item actions), the stems list and download route, for
 * both tenants and across them. Firestore is the in-memory fake; real auth
 * code runs for the item route (memberships in the fake db). The session
 * routes get the signed-in person from a mocked getServerUser, and storage is
 * mocked at its module.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "./fake-firestore"

let db = new PathFirestore()
const sessions = vi.hoisted(() => new Map<string, { uid: string }>())
const who = vi.hoisted(() => ({
    host: "crc",
    user: null as null | { uid: string; orgId: string; isBandLeader: boolean; isSoundEngineer: boolean; isMember: boolean },
    off: new Set<string>(),
    signed: [] as Array<{ object: string; ttlMs: number; downloadName?: string }>,
    peaks: new Map<string, string>(),
    copies: [] as Array<{ object: string; name: string }>,
    ruleOn: new Set<string>(),
}))

vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: () => true,
    getFirestore: () => db,
    verifyIdToken: async (t: string) => {
        const s = sessions.get(t)
        return s ? { uid: s.uid } : null
    },
    verifyIdTokenVerdict: async () => ({ status: "invalid" }),
}))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, checkUserRateLimit: async () => null }))
vi.mock("@/lib/org/org-exists", () => ({ primeTenantConfig: async () => {}, orgExists: async () => true }))
vi.mock("@/lib/org/request-org", () => ({ requestOrg: async () => ({ orgId: who.host, config: null }) }))
vi.mock("@/lib/server-auth", () => ({ getServerUser: async () => who.user }))
vi.mock("@/lib/org/config-code", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/org/config-code")>()
    return { ...real, releaseRuleOnFor: (org: string) => who.ruleOn.has(org) }
})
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
    signedReadUrl: async (_bucket: string, object: string, ttlMs: number, opts: { downloadName?: string } = {}) => {
        who.signed.push({ object, ttlMs, downloadName: opts.downloadName })
        return `https://storage.googleapis.com/media-private/${object}?X-Goog-Signature=abc`
    },
    readSmallObject: async (_bucket: string, object: string) => {
        const t = who.peaks.get(object)
        return t === undefined ? null : new TextEncoder().encode(t)
    },
    readObjectHead: async () => new Uint8Array([0x49, 0x44, 0x33, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    statObject: async () => null,
    copyToPublic: async (_from: string, object: string, _to: string, name: string) => {
        who.copies.push({ object, name })
    },
    deleteObject: async () => {},
}))

const CRC = "crc"
const BL = "brotherslazaroff"
const ORGS = [CRC, BL]
const SID: Record<string, string> = { [CRC]: "srec-0000000000000000c001", [BL]: "srec-0000000000000000b001" }
const RCDR = "rcdr-00000000000000aa"
const song = (org: string) => `${SID[org]}-i001`
const teach = (org: string) => `${SID[org]}-i002`

function seed(org: string) {
    const sid = SID[org]
    db.seed(`service_recordings/${sid}`, {
        orgId: org,
        recorderId: RCDR,
        state: "processed",
        visibility: org === CRC ? "public" : "members",
        eventDate: "2026-12-04",
        name: `Friday night ${org}`,
        setlistId: `sl-${org}`,
        startedAt: "2026-12-04T23:00:00.000Z",
        endedAt: "2026-12-05T00:00:00.000Z",
        chapters: [
            { atSec: 600, title: "Lecha Dodi", kind: "song", trackId: `t2-${org}` },
            { atSec: 1800, title: "Sermon 2026-12-04", kind: "teaching" },
        ],
        mix: { object: `${org}/service/${sid}/mix/mix.mp3`, size: 1, sha256: "x", crc32c: "y", ext: "mp3", storageClass: "STANDARD" },
        extras: [{ kind: "peaks", object: `${org}/service/${sid}/peaks/peaks.json`, size: 1, sha256: "x", crc32c: "y", ext: "json", storageClass: "STANDARD" }],
        channels: [{ number: 1, name: "Kick", kept: true, peak: -6.4 }],
        counts: { stems: 1, bytes: 1, live: 0, held: 2 },
    })
    db.seed(`setlists/sl-${org}`, { orgId: org, name: "Fri" })
    db.seed(`tracks/t1-${org}`, { orgId: org, setlistId: `sl-${org}`, order: 2, title: "Shalom Rav", songId: `song-${org}-shalom` })
    db.seed(`tracks/t2-${org}`, { orgId: org, setlistId: `sl-${org}`, order: 1, title: "Lecha Dodi", songId: `song-${org}-lecha` })
    const item = (id: string, over: Record<string, unknown>) => {
        db.seed(`recordings/${id}`, { orgId: org, serviceRecordingId: sid, status: "held", featured: false, ingestKey: "k", ...over })
        db.seed(`recordings/${id}/private/media`, { orgId: org, serviceRecordingId: sid, object: `${org}/service/${sid}/clip/clip-${id.slice(-3)}.mp3`, size: 1, sha256: `s-${id}`, crc32c: "y", ext: "mp3" })
    }
    item(song(org), { kind: "song", title: "Lecha Dodi", trackId: `t2-${org}`, songId: `song-${org}-lecha`, source: { startSec: 600, endSec: 900, confidence: 0.8, serviceDate: "2026-12-04" } })
    item(teach(org), { kind: "teaching", title: "Sermon 2026-12-04", teachingKind: "sermon", source: { startSec: 1800, endSec: 2400, confidence: 0.6, serviceDate: "2026-12-04" } })
    db.seed(`recordings/${SID[org]}-i003`, { orgId: org, serviceRecordingId: sid, status: "live", kind: "song", title: "Live one", source: { startSec: 100, endSec: 200 } })
    db.seed(`service_recordings/${sid}/stems/ch01`, { orgId: org, channel: 1, name: "Kick", object: `${org}/service/${sid}/stem/ch01.flac`, size: 2048, sha256: "x", crc32c: "y", storageClass: "COLDLINE" })
    who.peaks.set(`${org}/service/${sid}/peaks/peaks.json`, JSON.stringify({ v: 1, durationSec: 3600, binSec: 1, peaks: [0, 500, 1200, -3, "x"] }))
}

function person(uid: string, roles: Record<string, string>, engineerIn: string[] = []): string {
    for (const [org, role] of Object.entries(roles)) {
        db.seed(`memberships/${org}__${uid}`, { uid, tenantId: org, role, ...(engineerIn.includes(org) ? { soundEngineer: true } : {}) })
    }
    db.seed(`users/${uid}`, { uid })
    sessions.set(`tok-${uid}`, { uid })
    return `tok-${uid}`
}

const leaderUser = (org: string) => ({ uid: `lead-${org}`, orgId: org, isBandLeader: true, isSoundEngineer: false, isMember: true })
const memberUser = (org: string) => ({ uid: `mem-${org}`, orgId: org, isBandLeader: false, isSoundEngineer: false, isMember: true })
const engineerUser = (org: string) => ({ uid: `eng-${org}`, orgId: org, isBandLeader: false, isSoundEngineer: true, isMember: true })

beforeEach(() => {
    db = new PathFirestore()
    sessions.clear()
    who.host = CRC
    who.user = null
    who.off = new Set()
    who.signed = []
    who.copies = []
    who.ruleOn = new Set()
    who.peaks = new Map()
    for (const org of ORGS) {
        seed(org)
        person(`lead-${org}`, { [org]: "band_leader" })
        person(`mem-${org}`, { [org]: "musician" })
    }
})

async function getRoute(mod: Promise<Record<string, unknown>>, path: string, params: Record<string, string>) {
    const m = (await mod) as { GET: (r: NextRequest, c: unknown) => Promise<Response> }
    const res = await m.GET(new NextRequest(`https://x.test${path}`), { params: Promise.resolve(params) })
    return { status: res.status, location: res.headers.get("location"), text: await res.text() }
}
const peaksRoute = () => import("@/app/api/archive/review/[id]/peaks/route")
const mixRoute = () => import("@/app/api/archive/review/[id]/mix/route")
const stemRoute = () => import("@/app/api/archive/stems/[id]/[stemId]/route")

async function act(org: string, token: string | null, sid: string, itemId: string, body: unknown) {
    const { POST } = (await import("@/app/api/archive/review/[id]/items/[itemId]/route")) as unknown as {
        POST: (r: NextRequest, c: unknown) => Promise<Response>
    }
    const headers: Record<string, string> = { "content-type": "application/json", "x-org-id": org }
    if (token) headers.authorization = `Bearer ${token}`
    const res = await POST(new NextRequest(`https://x.test/api/archive/review/${sid}/items/${itemId}`, { method: "POST", headers, body: JSON.stringify(body) }), {
        params: Promise.resolve({ id: sid, itemId }),
    })
    const text = await res.text()
    return { status: res.status, text, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> }
}

describe("who may review", () => {
    it("lets band leaders of the host tenant in, and nobody else", async () => {
        const { sessionReviewer } = await import("@/lib/service-recordings/review")
        for (const org of ORGS) {
            who.host = org
            who.user = leaderUser(org)
            expect(await sessionReviewer("leader")).toEqual({ orgId: org, uid: `lead-${org}` })
            who.user = memberUser(org)
            expect(await sessionReviewer("leader")).toBeNull()
            expect(await sessionReviewer("staff")).toBeNull()
            who.user = engineerUser(org)
            expect(await sessionReviewer("leader")).toBeNull()
            expect(await sessionReviewer("staff")).not.toBeNull()
            // A leader of the other tenant, on this host.
            who.user = leaderUser(org === CRC ? BL : CRC)
            expect(await sessionReviewer("leader")).toBeNull()
            who.user = null
            expect(await sessionReviewer("staff")).toBeNull()
            who.user = leaderUser(org)
            who.off.add(org)
            expect(await sessionReviewer("leader")).toBeNull()
            who.off.clear()
        }
    })
})

describe("the review page data", () => {
    it.each(ORGS)("lists %s's items held first, with its setlist rows and release mode", async (org) => {
        const { getReviewPage } = await import("@/lib/service-recordings/review")
        const page = await getReviewPage(db as never, org, SID[org])
        expect(page).not.toBeNull()
        expect(page!.items.map((i) => i.status)).toEqual(["held", "held", "live"])
        expect(page!.items[0]).toMatchObject({ id: song(org), startSec: 600, endSec: 900, confidence: 0.8, recutPending: false })
        expect(page!.rows.map((r) => r.trackId)).toEqual([`t2-${org}`, `t1-${org}`])
        expect(page!.release).toBe(org === CRC ? "auto" : "members")
        expect(page!.durationSec).toBe(3600)
        expect(page!.hasPeaks && page!.hasMix).toBe(true)
        expect(JSON.stringify(page)).not.toContain("/service/")
    })

    it.each(ORGS)("on %s says when the recorder gave up on a pending re-cut, and a new edit asks again", async (org) => {
        const { getReviewPage } = await import("@/lib/service-recordings/review")
        const rec = db.read(`recordings/${song(org)}`)!
        db.seed(`recordings/${song(org)}`, { ...rec, recut: { status: "pending", startSec: 600, endSec: 900, rev: 1, requestedAt: "2026-12-05T00:00:00.000Z", failed: true } })
        const item = (await getReviewPage(db as never, org, SID[org]))!.items.find((i) => i.id === song(org))!
        expect(item).toMatchObject({ recutPending: true, recutFailed: true })
        const r = await act(org, `tok-lead-${org}`, SID[org], song(org), { action: "bounds", startSec: 605, endSec: 900 })
        expect(r.json).toMatchObject({ item: { recutPending: true, recutFailed: false } })
    })

    it("is null for the other tenant's service and for a bad id", async () => {
        const { getReviewPage } = await import("@/lib/service-recordings/review")
        expect(await getReviewPage(db as never, BL, SID[CRC])).toBeNull()
        expect(await getReviewPage(db as never, CRC, SID[BL])).toBeNull()
        expect(await getReviewPage(db as never, CRC, "../x")).toBeNull()
    })
})

describe("peaks and mix routes", () => {
    it.each(ORGS)("serve %s's leaders, clamped, with no storage names", async (org) => {
        who.host = org
        who.user = leaderUser(org)
        const p = await getRoute(peaksRoute(), "/p", { id: SID[org] })
        expect(p.status).toBe(200)
        expect(JSON.parse(p.text)).toEqual({ durationSec: 3600, binSec: 1, peaks: [0, 500, 1000, 0, 0] })
        expect(p.text).not.toContain("media-private")
        const m = await getRoute(mixRoute(), "/m", { id: SID[org] })
        expect(m.status).toBe(302)
        expect(who.signed.at(-1)).toMatchObject({ object: `${org}/service/${SID[org]}/mix/mix.mp3`, ttlMs: 10 * 60 * 1000 })
    })

    it("answer the same 404 to a member, across tenants, with the flag off and for bad peaks", async () => {
        const cases: Array<() => void> = [
            () => ((who.host = CRC), (who.user = memberUser(CRC))),
            () => ((who.host = BL), (who.user = leaderUser(BL))),
            () => ((who.host = CRC), (who.user = leaderUser(CRC)), who.off.add(CRC)),
        ]
        for (const set of cases) {
            set()
            const p = await getRoute(peaksRoute(), "/p", { id: SID[CRC] })
            const m = await getRoute(mixRoute(), "/m", { id: SID[CRC] })
            expect([p.status, p.text, m.status, m.text]).toEqual([404, "Not found", 404, "Not found"])
            who.off.clear()
        }
        who.host = CRC
        who.user = leaderUser(CRC)
        who.peaks.set(`${CRC}/service/${SID[CRC]}/peaks/peaks.json`, JSON.stringify({ durationSec: 10, binSec: 1, peaks: new Array(500).fill(1) }))
        expect((await getRoute(peaksRoute(), "/p", { id: SID[CRC] })).status).toBe(404)
    })
})

describe("stems", () => {
    it.each(ORGS)("lists %s's channels and links one for leaders and engineers", async (org) => {
        const { listStems } = await import("@/lib/service-recordings/review")
        const rows = await listStems(db as never, org, SID[org])
        expect(rows).toEqual([{ id: "ch01", channel: 1, name: "Kick", part: null, peakDb: -6.4, size: 2048, cold: true }])
        who.host = org
        for (const u of [leaderUser(org), engineerUser(org)]) {
            who.user = u
            const r = await getRoute(stemRoute(), "/s", { id: SID[org], stemId: "ch01" })
            expect(r.status).toBe(302)
            expect(who.signed.at(-1)).toMatchObject({ object: `${org}/service/${SID[org]}/stem/ch01.flac`, downloadName: "ch01.flac" })
        }
    })

    it("answers 404 to a member, across tenants and for a bad stem id", async () => {
        const { listStems } = await import("@/lib/service-recordings/review")
        expect(await listStems(db as never, BL, SID[CRC])).toBeNull()
        who.host = CRC
        who.user = memberUser(CRC)
        expect((await getRoute(stemRoute(), "/s", { id: SID[CRC], stemId: "ch01" })).status).toBe(404)
        who.host = BL
        who.user = engineerUser(BL)
        expect((await getRoute(stemRoute(), "/s", { id: SID[CRC], stemId: "ch01" })).status).toBe(404)
        who.user = leaderUser(BL)
        expect((await getRoute(stemRoute(), "/s", { id: SID[BL], stemId: "../ch01" })).status).toBe(404)
        expect(who.signed).toEqual([])
    })
})

describe("item actions", () => {
    it.each(ORGS)("with the release rule off, release on %s approves the item and publishes nothing", async (org) => {
        const before = db.read(`service_recordings/${SID[org]}`)!
        const r = await act(org, `tok-lead-${org}`, SID[org], song(org), { action: "release" })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ item: { status: "live" }, released: false })
        const svc = db.read(`service_recordings/${SID[org]}`)!
        expect(svc.state).toBe(before.state)
        expect(svc.visibility).toBe(before.visibility)
        expect(svc.publicMix).toBeUndefined()
        expect(db.read(`recordings/${song(org)}`)!.publicMedia).toBeUndefined()
        expect(who.copies).toEqual([])
    })

    it("release is refused on a service that is not processed", async () => {
        const path = `service_recordings/${SID[CRC]}`
        await db.collection("service_recordings").doc(SID[CRC]).update({ state: "failed" })
        const r = await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "release" })
        expect(r.status).toBe(409)
        expect(db.read(path)!.state).toBe("failed")
        expect(db.read(`recordings/${song(CRC)}`)!.status).not.toBe("live")
    })

    it("release on the members tenant with the rule on: visible to members, never public", async () => {
        who.ruleOn.add(BL)
        const r = await act(BL, "tok-lead-brotherslazaroff", SID[BL], song(BL), { action: "release" })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ item: { status: "live" }, released: true })
        const svc = db.read(`service_recordings/${SID[BL]}`)!
        expect(svc).toMatchObject({ state: "released", visibility: "members" })
        expect(svc.publicMix).toBeUndefined()
        expect(db.read(`recordings/${song(BL)}`)).toMatchObject({ status: "live", editedBy: "lead-brotherslazaroff" })
        expect(db.read(`recordings/${song(BL)}`)!.publicMedia).toBeUndefined()
        expect(who.copies).toEqual([])
    })

    it("release on the auto tenant with the rule on copies the live items and links them; hide takes the copy away", async () => {
        who.ruleOn.add(CRC)
        const r = await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "release" })
        expect(r.json).toMatchObject({ item: { status: "live" }, released: true })
        expect(db.read(`service_recordings/${SID[CRC]}`)).toMatchObject({ state: "released", visibility: "public" })
        expect(typeof db.read(`recordings/${song(CRC)}`)!.publicMedia).toBe("string")
        expect(who.copies.some((c) => c.object.endsWith("clip-001.mp3"))).toBe(true)

        const h = await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "hide" })
        expect(h.json).toMatchObject({ item: { status: "hidden" } })
        const after = db.read(`recordings/${song(CRC)}`)!
        expect(after.status).toBe("hidden")
        expect(after.publicMedia).toBeUndefined()
    })

    it("renames a take to another setlist row and a teaching to free text, moving the chapter title", async () => {
        const r = await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "rename", trackId: `t1-${CRC}` })
        expect(r.json).toMatchObject({ item: { title: "Shalom Rav", trackId: `t1-${CRC}`, songId: `song-${CRC}-shalom` } })
        const ch = (db.read(`service_recordings/${SID[CRC]}`)!.chapters as Array<Record<string, unknown>>)[0]
        expect(ch).toMatchObject({ atSec: 600, title: "Shalom Rav", trackId: `t1-${CRC}` })
        const t = await act(CRC, "tok-lead-crc", SID[CRC], teach(CRC), { action: "rename", title: "  Welcome  words " })
        expect(t.json).toMatchObject({ item: { title: "Welcome words" } })
        // A teaching takes no row; a row of the other tenant's setlist is not on this one.
        expect((await act(CRC, "tok-lead-crc", SID[CRC], teach(CRC), { action: "rename", trackId: `t1-${CRC}` })).status).toBe(400)
        expect((await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "rename", trackId: `t1-${BL}` })).status).toBe(404)
    })

    it.each(ORGS)("a boundary change on %s saves, holds, moves the chapter and queues one re-cut", async (org) => {
        const tok = `tok-lead-${org}`
        who.ruleOn.add(org)
        await act(org, tok, SID[org], song(org), { action: "release" })
        const r = await act(org, tok, SID[org], song(org), { action: "bounds", startSec: 610, endSec: 905 })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ item: { status: "held", startSec: 610, endSec: 905, recutPending: true } })
        const rec = db.read(`recordings/${song(org)}`)!
        expect(rec).toMatchObject({ status: "held", featured: false, source: { startSec: 610, endSec: 905, confidence: 0.8 }, recut: { status: "pending", rev: 1 } })
        expect(rec.publicMedia).toBeUndefined()
        expect(db.read(`recorders/${RCDR}/recuts/${song(org)}`)).toMatchObject({ orgId: org, action: "recut", serviceRecordingId: SID[org], startSec: 610, endSec: 905, rev: 1, status: "open" })
        expect((db.read(`service_recordings/${SID[org]}`)!.chapters as Array<{ atSec: number }>)[0].atSec).toBe(610)
        // Pending: release is refused; another edit replaces the request.
        expect((await act(org, tok, SID[org], song(org), { action: "release" })).status).toBe(409)
        await act(org, tok, SID[org], song(org), { action: "bounds", startSec: 612, endSec: 905 })
        expect(db.read(`recorders/${RCDR}/recuts/${song(org)}`)).toMatchObject({ startSec: 612, rev: 2 })
    })

    it("new bounds on an item whose re-cut failed reopen the request: a new rev, open, failures cleared", async () => {
        const id = song(CRC)
        const rec = db.read(`recordings/${id}`)!
        db.seed(`recordings/${id}`, { ...rec, recut: { status: "pending", startSec: 600, endSec: 900, rev: 3, requestedAt: "2026-12-05T00:00:00.000Z", failed: true } })
        db.seed(`recorders/${RCDR}/recuts/${id}`, {
            id, orgId: CRC, recorderId: RCDR, action: "recut", serviceRecordingId: SID[CRC], recordingId: id,
            startSec: 600, endSec: 900, rev: 3, requestedBy: "lead-crc", via: "app", createdAt: "2026-12-05T00:00:00.000Z",
            status: "failed", failures: 5, lastFailedAt: "2026-12-05T01:00:00.000Z", message: "source_not_on_disk",
        })
        const r = await act(CRC, "tok-lead-crc", SID[CRC], id, { action: "bounds", startSec: 605, endSec: 900 })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ item: { recutPending: true, recutFailed: false } })
        const req = db.read(`recorders/${RCDR}/recuts/${id}`)!
        expect(req).toMatchObject({ status: "open", rev: 4, startSec: 605 })
        expect(req.failures).toBeUndefined()
        expect(req.lastFailedAt).toBeUndefined()
        expect((db.read(`recordings/${id}`)!.recut as Record<string, unknown>).failed).toBeUndefined()
    })

    it("refuses bad boundaries", async () => {
        for (const b of [{ startSec: 900, endSec: 600 }, { startSec: 10, endSec: 10.2 }, { startSec: 0, endSec: 99999 }]) {
            expect((await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "bounds", ...b })).status).toBe(400)
        }
        expect((await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "erase" })).status).toBe(400)
    })

    it("answers the same 404 across tenants, to members and with the flag off; 401 when signed out", async () => {
        const nf = [
            await act(BL, "tok-lead-brotherslazaroff", SID[CRC], song(CRC), { action: "hide" }),
            await act(CRC, "tok-lead-crc", SID[BL], song(BL), { action: "hide" }),
            await act(CRC, "tok-lead-crc", SID[CRC], song(BL), { action: "hide" }),
            await act(CRC, "tok-mem-crc", SID[CRC], song(CRC), { action: "hide" }),
            await act(CRC, "tok-lead-crc", SID[CRC], `${SID[CRC]}-i999`, { action: "hide" }),
        ]
        who.off.add(CRC)
        nf.push(await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "hide" }))
        for (const r of nf) expect([r.status, r.json]).toEqual([404, { error: "not_found" }])
        expect((await act(CRC, null, SID[CRC], song(CRC), { action: "hide" })).status).toBe(401)
        // Nothing changed anywhere.
        for (const org of ORGS) expect(db.read(`recordings/${song(org)}`)!.status).toBe("held")
    })
})

describe("a take that matched no setlist row: a leader's typed title", () => {
    const loose = (org: string) => `${SID[org]}-i004`
    const AT = 3000
    const TYPED = "Oseh Shalom (guest)"

    /** As the manifest stores it: no row, the generic title, held, with a chapter mark of its own and no row on it. */
    function seedLoose(org: string, over: Record<string, unknown> = {}) {
        const sid = SID[org]
        db.seed(`recordings/${loose(org)}`, {
            orgId: org, serviceRecordingId: sid, kind: "song", title: "Untitled take", status: "held", featured: false, ingestKey: "k",
            source: { startSec: AT, endSec: AT + 200, confidence: 0.3, serviceDate: "2026-12-04" }, createdBy: `recorder:${RCDR}`, ...over,
        })
        db.seed(`recordings/${loose(org)}/private/media`, { orgId: org, serviceRecordingId: sid, object: `${org}/service/${sid}/clip/clip-004.mp3`, size: 1, sha256: `s-${org}-4`, crc32c: "y", ext: "mp3" })
        const svc = db.read(`service_recordings/${sid}`)!
        db.seed(`service_recordings/${sid}`, { ...svc, chapters: [...(svc.chapters as unknown[]), { atSec: AT, title: "Untitled take", kind: "song" }] })
    }
    const chapterTitles = (org: string) => (db.read(`service_recordings/${SID[org]}`)!.chapters as Array<{ title: string }>).map((c) => c.title)

    it.each(ORGS)("on %s: Release is refused until a typed title, which is stored with who and when, links no song, and moves its chapter title", async (org) => {
        seedLoose(org, { songId: `song-${org}-shalom` }) // the box guessed a song; a typed title drops it
        const tok = `tok-lead-${org}`
        const refused = await act(org, tok, SID[org], loose(org), { action: "release" })
        expect([refused.status, refused.json]).toEqual([409, { error: "needs_title" }])
        expect(db.read(`recordings/${loose(org)}`)!.status).toBe("held")

        const r = await act(org, tok, SID[org], loose(org), { action: "rename", title: `  Oseh \u0007Shalom   (guest) ` })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({ item: { title: TYPED, trackId: null, songId: null, titleTyped: true, status: "held" } })
        const rec = db.read(`recordings/${loose(org)}`)!
        expect(rec).toMatchObject({ title: TYPED, titleTyped: { by: `lead-${org}` }, editedBy: `lead-${org}`, featured: false })
        expect(typeof (rec.titleTyped as { at: unknown }).at).toBe("string")
        expect(rec.songId).toBeUndefined()
        expect(rec.trackId).toBeUndefined()
        expect(chapterTitles(org)).toContain(TYPED)

        const ok = await act(org, tok, SID[org], loose(org), { action: "release" })
        expect(ok.status).toBe(200)
        expect(ok.json).toMatchObject({ item: { status: "live", titleTyped: true } })
    })

    it("refuses a title that is empty once cleaned, or too long", async () => {
        seedLoose(CRC)
        for (const title of ["   ", "\u0001\u0002", "x".repeat(401)]) {
            expect((await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", title })).status).toBe(400)
        }
        const long = await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", title: "y".repeat(300) })
        expect((long.json.item as { title: string }).title).toHaveLength(120)
    })

    it.each(ORGS)("on %s a take with a row takes no typed title", async (org) => {
        const r = await act(org, `tok-lead-${org}`, SID[org], song(org), { action: "rename", title: "Something else" })
        expect(r.status).toBe(400)
        expect(db.read(`recordings/${song(org)}`)).toMatchObject({ title: "Lecha Dodi", trackId: `t2-${org}` })
        expect(db.read(`recordings/${song(org)}`)!.titleTyped).toBeUndefined()
    })

    it("a member is refused, and the other tenant's item answers the same 404 as a missing one; nothing changes", async () => {
        for (const org of ORGS) seedLoose(org)
        const missing = await act(CRC, "tok-lead-crc", SID[CRC], `${SID[CRC]}-i999`, { action: "rename", title: TYPED })
        const cases = [
            await act(CRC, "tok-mem-crc", SID[CRC], loose(CRC), { action: "rename", title: TYPED }),
            await act(BL, "tok-mem-brotherslazaroff", SID[BL], loose(BL), { action: "rename", title: TYPED }),
            await act(CRC, "tok-lead-crc", SID[CRC], loose(BL), { action: "rename", title: TYPED }),
            await act(CRC, "tok-lead-crc", SID[BL], loose(BL), { action: "rename", title: TYPED }),
            await act(BL, "tok-lead-brotherslazaroff", SID[CRC], loose(CRC), { action: "rename", title: TYPED }),
        ]
        for (const c of cases) expect([c.status, c.text]).toEqual([missing.status, missing.text])
        expect(missing.status).toBe(404)
        for (const org of ORGS) expect(db.read(`recordings/${loose(org)}`)).toMatchObject({ title: "Untitled take", status: "held" })
    })

    it("renaming it to a setlist row later links it normally and clears the typed-title marker", async () => {
        seedLoose(CRC)
        await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", title: TYPED })
        const r = await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", trackId: `t1-${CRC}` })
        expect(r.json).toMatchObject({ item: { title: "Shalom Rav", trackId: `t1-${CRC}`, songId: `song-${CRC}-shalom`, titleTyped: false } })
        expect(db.read(`recordings/${loose(CRC)}`)!.titleTyped).toBeUndefined()
        const mark = (db.read(`service_recordings/${SID[CRC]}`)!.chapters as Array<Record<string, unknown>>).find((c) => c.atSec === AT)
        expect(mark).toMatchObject({ title: "Shalom Rav", trackId: `t1-${CRC}` })
    })

    describe("what the archive shows", () => {
        async function readers(org: string) {
            const { getServicePage, getSongPage } = await import("@/lib/archive/read")
            const { getEmbedService } = await import("@/lib/archive/embed")
            const { serviceEpisodes, teachingEpisodes } = await import("@/lib/archive/feeds")
            const viewer = org === CRC ? ("public" as const) : ("members" as const)
            const ctx = { orgId: org, origin: "https://example.test" }
            return {
                page: await getServicePage(db as never, org, viewer, SID[org]),
                songs: await Promise.all([`song-${org}-shalom`, `song-${org}-lecha`].map((id) => getSongPage(db as never, org, viewer, id))),
                embed: await getEmbedService(db as never, org, SID[org]),
                feeds: [...(await serviceEpisodes(db as never, ctx)), ...(await teachingEpisodes(db as never, ctx))],
            }
        }

        it.each(["held", "hidden"])("a %s typed-title take leaks neither its title nor its chapter mark", async (status) => {
            who.ruleOn.add(CRC)
            seedLoose(CRC)
            await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", title: TYPED })
            await act(CRC, "tok-lead-crc", SID[CRC], song(CRC), { action: "release" }) // the service is released and public
            if (status === "hidden") await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "hide" })
            expect(db.read(`recordings/${loose(CRC)}`)!.status).toBe(status)
            const r = await readers(CRC)
            expect(r.page).not.toBeNull()
            expect(r.page!.service.chapters.length).toBeGreaterThan(0) // the marks are sent, just not this one
            expect(JSON.stringify(r)).not.toContain("Oseh")
            expect(JSON.stringify(r)).not.toContain(loose(CRC))
            expect(r.page!.service.chapters.some((c) => c.atSec === AT)).toBe(false)
        })

        it("released on crc (rule on): on its service page and in chapters with its title, under no song's takes, never featured", async () => {
            who.ruleOn.add(CRC)
            seedLoose(CRC)
            await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "rename", title: TYPED })
            const rel = await act(CRC, "tok-lead-crc", SID[CRC], loose(CRC), { action: "release" })
            expect(rel.json).toMatchObject({ released: true })
            expect(typeof db.read(`recordings/${loose(CRC)}`)!.publicMedia).toBe("string")
            expect(db.read(`recordings/${loose(CRC)}`)!.featured).toBe(false)
            const r = await readers(CRC)
            expect(r.page!.songs.find((s) => s.id === loose(CRC))).toMatchObject({ title: TYPED, songId: null, featured: false })
            expect(r.page!.service.chapters).toContainEqual({ atSec: AT, title: TYPED, kind: "song" })
            expect(r.embed!.chapters.map((c) => c.title)).toContain(TYPED)
            for (const sp of r.songs) expect(JSON.stringify(sp)).not.toContain(loose(CRC))
            // Songs are in no feed.
            expect(JSON.stringify(r.feeds)).not.toContain("Oseh")
        })

        it("released on brotherslazaroff (rule on): members see it; nothing is copied to the public bucket", async () => {
            who.ruleOn.add(BL)
            seedLoose(BL)
            await act(BL, "tok-lead-brotherslazaroff", SID[BL], loose(BL), { action: "rename", title: TYPED })
            const rel = await act(BL, "tok-lead-brotherslazaroff", SID[BL], loose(BL), { action: "release" })
            expect(rel.json).toMatchObject({ item: { status: "live" }, released: true })
            expect(who.copies).toEqual([])
            expect(db.read(`recordings/${loose(BL)}`)!.publicMedia).toBeUndefined()
            const r = await readers(BL)
            expect(r.page!.songs.find((s) => s.id === loose(BL))).toMatchObject({ title: TYPED, songId: null })
            for (const sp of r.songs) expect(JSON.stringify(sp)).not.toContain(loose(BL))
            const { getServicePage } = await import("@/lib/archive/read")
            expect(await getServicePage(db as never, BL, "public", SID[BL])).toBeNull()
        })
    })
})

describe("the leaders' queue", () => {
    it("lists only this tenant's services waiting for review", async () => {
        const { reviewQueue } = await import("@/lib/service-recordings/review")
        for (const org of ORGS) expect((await reviewQueue(db as never, org)).map((e) => e.id)).toEqual([SID[org]])
    })
})
