// @vitest-environment node
/**
 * Service recording C2: the brief (GET /api/recorder/brief), the manifest
 * (POST /api/recorder/manifest) and the release rule, end to end over the
 * in-memory Firestore and a fake Storage, for both tenants and across them.
 * Real device auth runs (a seeded recorder with a token hash).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "./fake-firestore"
import { deviceTokenHash } from "@/lib/service-recordings/tokens"
import { parsePublicMediaName } from "@/lib/service-recordings/media"

let db = new PathFirestore()
const flags = vi.hoisted(() => ({ off: new Set<string>(), ruleOn: new Set<string>() }))
const store = vi.hoisted(() => ({
    copies: [] as Array<{ from: string; object: string; to: string; name: string; contentType: string }>,
    deleted: [] as string[],
    failCopyAt: -1,
    calls: 0,
    failDelete: false,
    badHeads: new Set<string>(),
    /** What the public bucket holds now. */
    published: new Set<string>(),
    onCopy: null as null | ((n: number) => Promise<void> | void),
}))

vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => db }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/org/org-exists", () => ({ primeTenantConfig: async () => {}, orgExists: async () => true }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return {
        getOrgConfig: async (orgId: string) => {
            const c = codeOrgConfig(orgId)
            return c ? { ...c, features: { ...c.features, serviceRecordings: !flags.off.has(orgId) } } : null
        },
        orgConfigSource: () => "code",
    }
})
vi.mock("@/lib/org/config-code", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/org/config-code")>()
    return { ...real, releaseRuleOnFor: (org: string) => flags.ruleOn.has(org) }
})
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, checkUserRateLimit: async () => null }))
const roles = vi.hoisted(() => ({}) as Record<string, string>)
vi.mock("@/lib/org/access", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/org/access")>()
    return { ...real, readTenantRole: async (_db: unknown, uid: string, org: string) => roles[`${org}__${uid}`] ?? null }
})
vi.mock("@/lib/service-recordings/storage", () => ({
    privateMediaBucket: () => process.env.SERVICE_MEDIA_PRIVATE_BUCKET || null,
    publicMediaBucket: () => process.env.SERVICE_MEDIA_PUBLIC_BUCKET || null,
    copyToPublic: async (from: string, object: string, to: string, name: string, contentType: string) => {
        const n = store.calls++
        if (n === store.failCopyAt) throw new Error("gcs copy failed")
        store.copies.push({ from, object, to, name, contentType })
        store.published.add(name)
        if (store.onCopy) await store.onCopy(n)
    },
    deleteObject: async (_b: string, object: string) => {
        if (store.failDelete) throw new Error("gcs delete failed /secret/path")
        store.deleted.push(object)
        store.published.delete(object)
    },
    statObject: async (_b: string, name: string) => (store.published.has(name) ? { size: 1, crc32c: null, generation: "1" } : null),
    readObjectHead: async (_b: string, object: string) =>
        store.badHeads.has(object) ? new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c, 0, 0, 0]) : new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0]),
    signedReadUrl: async () => "https://signed.example/x",
}))

const CRC = "crc"
const BL = "brotherslazaroff"
const R1 = "rcdr-00000000000000a1" // both tenants
const R2 = "rcdr-00000000000000a2" // both tenants, another box
const R3 = "rcdr-00000000000000a3" // crc only
const tokenOf = (id: string) => `crrec_${id}.${"A".repeat(43)}`
const SVC = { [CRC]: "srec-0000000000000000c001", [BL]: "srec-0000000000000000b001" } as Record<string, string>
const SHA = (n: number) => String(n % 10).repeat(64)
const CRC32C = "AAAAAA=="

function seedRecorder(id: string, tenants: string[]) {
    db.seed(`recorders/${id}`, { id, name: "Booth", site: "Sanctuary", tenants, status: "active" })
    db.seed(`recorders/${id}/private/auth`, { tokenHash: deviceTokenHash(tokenOf(id)), tokenIssuedAt: "x", pairGeneration: 1 })
}

const obj = (org: string, sid: string, kind: string, name: string, n: number, ext: string) => ({
    object: `${org}/service/${sid}/${kind}/${name}.${ext}`,
    size: 1000 + n,
    sha256: SHA(n),
    crc32c: CRC32C,
})
const stored = (o: ReturnType<typeof obj>, ext: string, kind?: string) => ({ ...o, ext, storageClass: "STANDARD", ...(kind ? { kind } : {}) })

function objectsOf(org: string, sid = SVC[org]) {
    return {
        mix: obj(org, sid, "mix", "mix", 1, "mp3"),
        master: obj(org, sid, "master", "master", 2, "flac"),
        peaks: obj(org, sid, "peaks", "peaks", 3, "json"),
        chaptersFile: obj(org, sid, "chapters", "chapters", 4, "json"),
        clip1: obj(org, sid, "clip", "clip-p001", 5, "mp3"),
        clip2: obj(org, sid, "clip", "clip-p002", 6, "mp3"),
        clip3: obj(org, sid, "clip", "clip-p003", 7, "mp3"),
        stem1: obj(org, sid, "stem", "ch01", 8, "flac"),
    }
}

/** A service this recorder recorded, with every object confirmed, a setlist and its rows. */
function seedService(org: string, over: Record<string, unknown> = {}) {
    const sid = SVC[org]
    const o = objectsOf(org)
    db.seed(`service_recordings/${sid}`, {
        id: sid,
        orgId: org,
        recorderId: R1,
        setlistId: `sl-${org}`,
        eventDate: "2026-12-11",
        serviceType: "friday_night",
        name: "Friday evening",
        startedAt: "2026-12-12T00:30:00.000Z",
        state: "recording",
        visibility: org === CRC ? "public" : "members",
        channels: [
            { number: 1, name: "Vox Daniel", kept: true },
            { number: 2, name: "Guitar", kept: true, inputId: "in-2" },
        ],
        chapters: [],
        mix: stored(o.mix, "mp3"),
        master: stored(o.master, "flac"),
        extras: [stored(o.peaks, "json", "peaks"), stored(o.chaptersFile, "json", "chapters"), stored(o.clip1, "mp3", "clip"), stored(o.clip2, "mp3", "clip"), stored(o.clip3, "mp3", "clip")],
        counts: { stems: 1, bytes: 99 },
        createdAt: "x",
        updatedAt: "x",
        ...over,
    })
    db.seed(`service_recordings/${sid}/stems/ch01`, { ...stored(o.stem1, "flac"), orgId: org, channel: 1, name: "Vox Daniel" })
    db.seed(`setlists/sl-${org}`, { orgId: org, name: "Friday", rabbi: "Rabbi Test" })
    db.seed(`tracks/t-${org}-1`, { orgId: org, setlistId: `sl-${org}`, order: 1, title: "Lecha Dodi", songId: `song-${org}-1`, notes: "private note", description: "Liturgy body text" })
    db.seed(`tracks/t-${org}-2`, { orgId: org, setlistId: `sl-${org}`, order: 2, title: "Reading", type: "reading" })
    db.seed(`tracks/t-${org}-0`, { orgId: org, setlistId: `sl-${org}`, order: 0, title: "Shalom Rav", type: "song", songId: `song-${org}-0` })
    return sid
}

type Loose = Record<string, unknown>
function manifest(org: string, over: Record<string, unknown> = {}): Loose & { items: Loose[]; chapters: Loose[]; channels: Loose[]; startedAt: string; loudness: Loose } {
    const sid = SVC[org]
    const o = objectsOf(org)
    return {
        v: 1,
        serviceRecordingId: sid,
        tenant: org,
        startedAt: "2026-12-12T00:30:00.000Z",
        endedAt: "2026-12-12T01:30:00.000Z",
        loudness: { masterLufs: -21.5, targetLufs: -16, mixGainDb: 5.5, truePeakDb: -1.2 },
        channels: [
            { number: 1, name: "Vox", kept: true, peakDb: -3, stem: o.stem1 },
            { number: 2, name: "Gtr", kept: false, droppedReason: "silent", peakDb: null },
        ],
        chapters: [
            { atSec: 0, title: "Music", kind: "other" },
            { atSec: 10, title: "Lecha Dodi", kind: "song", trackId: `t-${org}-1` },
            { atSec: 300, title: "Sermon", kind: "teaching" },
        ],
        items: [
            { kind: "song", title: "Lecha Dodi", trackId: `t-${org}-1`, songId: `song-${org}-1`, startSec: 10, endSec: 200, confidence: 0.9, status: "live", clip: o.clip1 },
            { kind: "teaching", title: "Sermon 2026-12-11", startSec: 300, endSec: 900, confidence: 0.5, status: "held", teachingKind: "sermon", speaker: "Rabbi Test", clip: o.clip2 },
        ],
        mix: o.mix,
        master: o.master,
        peaks: o.peaks,
        chaptersFile: o.chaptersFile,
        ...over,
    }
}

function req(method: string, path: string, token: string | null, body?: unknown) {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (token) headers.authorization = `Bearer ${token}`
    return new NextRequest(`https://centralreform.live${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    })
}
async function call(r: NextRequest, h: (r: NextRequest) => Promise<Response>) {
    const res = await h(r)
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
        json = JSON.parse(text)
    } catch {
        /* not json */
    }
    return { status: res.status, json }
}
async function brief(sid: string, recorder = R1) {
    const { GET } = await import("@/app/api/recorder/brief/route")
    return call(req("GET", `/api/recorder/brief?service=${encodeURIComponent(sid)}`, tokenOf(recorder)), GET)
}
async function post(body: unknown, recorder = R1) {
    const { POST } = await import("@/app/api/recorder/manifest/route")
    return call(req("POST", "/api/recorder/manifest", tokenOf(recorder), body), POST)
}
const recs = (sid: string) => [...db.docs.entries()].filter(([p, d]) => /^recordings\/[^/]+$/.test(p) && d.serviceRecordingId === sid)
const everything = () => JSON.stringify([...db.docs.entries()])

beforeEach(() => {
    db = new PathFirestore()
    flags.off.clear()
    flags.ruleOn.clear()
    store.copies.length = 0
    store.deleted.length = 0
    store.failCopyAt = -1
    store.calls = 0
    store.failDelete = false
    store.badHeads.clear()
    store.published.clear()
    store.onCopy = null
    for (const k of Object.keys(roles)) delete roles[k]
    process.env.SERVICE_MEDIA_PRIVATE_BUCKET = "media-private"
    process.env.SERVICE_MEDIA_PUBLIC_BUCKET = "media-public"
    seedRecorder(R1, [CRC, BL])
    seedRecorder(R2, [CRC, BL])
    seedRecorder(R3, [CRC])
})

describe("GET /api/recorder/brief", () => {
    for (const org of [CRC, BL]) {
        it(`${org}: the service's own setlist rows in the author's order, titles and ids only`, async () => {
            const sid = seedService(org)
            // A row of the other tenant that claims this setlist id is never read.
            db.seed("tracks/t-foreign", { orgId: org === CRC ? BL : CRC, setlistId: `sl-${org}`, order: -1, title: "Foreign row" })
            const r = await brief(sid)
            expect(r.status).toBe(200)
            expect(r.json).toEqual({
                v: 1,
                serviceType: "friday_night",
                speaker: "Rabbi Test",
                rows: [
                    { trackId: `t-${org}-0`, title: "Shalom Rav", type: "song", songId: `song-${org}-0` },
                    { trackId: `t-${org}-1`, title: "Lecha Dodi", type: "song", songId: `song-${org}-1` },
                    { trackId: `t-${org}-2`, title: "Reading", type: "other" },
                ],
                cues: [],
                channels: [
                    { number: 1, name: "Vox Daniel" },
                    { number: 2, name: "Guitar" },
                ],
            })
            expect(JSON.stringify(r.json)).not.toMatch(/private note|Liturgy body|Foreign row/)
        })
    }

    it("no setlist, or a setlist of another tenant on the record: a brief with no rows and no speaker", async () => {
        const sid = seedService(CRC, { setlistId: undefined })
        delete (db.docs.get(`service_recordings/${sid}`) as Record<string, unknown>).setlistId
        expect((await brief(sid)).json).toMatchObject({ v: 1, rows: [] })
        db.seed(`setlists/sl-other`, { orgId: BL, rabbi: "BL Rabbi", name: "Gig" })
        db.seed(`tracks/t-bl-x`, { orgId: BL, setlistId: "sl-other", order: 1, title: "BL song" })
        seedService(CRC, { setlistId: "sl-other" })
        const r = await brief(sid)
        expect(r.status).toBe(200)
        expect(r.json.rows).toEqual([])
        expect(r.json.speaker).toBeUndefined()
    })

    it("another recorder's service, a service of a tenant this recorder does not list, a bad id: refused", async () => {
        const crc = seedService(CRC)
        expect((await brief(crc, R2)).status).toBe(404)
        const bl = seedService(BL)
        db.seed(`service_recordings/${bl}`, { ...db.read(`service_recordings/${bl}`)!, recorderId: R3 })
        expect((await brief(bl, R3)).status).toBe(404)
        expect((await brief("../etc")).status).toBe(400)
        expect((await brief("srec-00000000000000000999")).status).toBe(404)
    })

    it("answers like the other device routes when the flag is off, and without a token", async () => {
        const sid = seedService(BL)
        flags.off.add(BL)
        expect(await brief(sid)).toMatchObject({ status: 404, json: { error: "feature_off" } })
        flags.off.add(CRC)
        expect(await brief(sid)).toMatchObject({ status: 404, json: { error: "feature_off" } })
        const { GET } = await import("@/app/api/recorder/brief/route")
        expect((await call(req("GET", `/api/recorder/brief?service=${sid}`, null), GET)).status).toBe(401)
    })
})

describe("POST /api/recorder/manifest: what is refused", () => {
    it("objects the server did not confirm for this service, or of the wrong kind", async () => {
        for (const org of [CRC, BL]) {
            seedService(org)
            const o = objectsOf(org)
            const m = manifest(org)
            const unknownClip = { ...o.clip3, object: `${org}/service/${SVC[org]}/clip/clip-p009.mp3` }
            const cases: unknown[] = [
                { ...m, items: [{ ...m.items[0], clip: unknownClip }] },
                { ...m, items: [{ ...m.items[0], clip: { ...o.clip1, sha256: SHA(9) } }] },
                { ...m, items: [{ ...m.items[0], clip: { ...o.clip1, size: 5 } }] },
                { ...m, mix: { ...o.mix, crc32c: "BBBBBB==" } },
                { ...m, channels: [{ ...m.channels[0], stem: { ...o.stem1, sha256: SHA(9) } }, m.channels[1]] },
            ]
            for (const body of cases) expect((await post(body)).json.error).toBe("unknown_object")
            // A clip stored under another kind is not a clip.
            const svc = db.read(`service_recordings/${SVC[org]}`)!
            const odd = { ...o.clip3, object: `${org}/service/${SVC[org]}/clip/clip-p008.mp3` }
            db.seed(`service_recordings/${SVC[org]}`, { ...svc, extras: [...(svc.extras as unknown[]), stored(odd, "mp3", "peaks")] })
            expect((await post({ ...m, items: [{ ...m.items[0], clip: odd }] })).status).toBe(422)
            expect(recs(SVC[org])).toHaveLength(0)
        }
    })

    it("another tenant's object or another service's object, and traversal-looking names", async () => {
        seedService(CRC)
        seedService(BL)
        const m = manifest(CRC)
        const bl = objectsOf(BL)
        const crcAsBl = { ...objectsOf(CRC).clip1, object: `${BL}/service/${SVC[CRC]}/clip/clip-p001.mp3` }
        expect((await post({ ...m, items: [{ ...m.items[0], clip: crcAsBl }] })).status).toBe(422)
        expect((await post({ ...m, items: [{ ...m.items[0], clip: bl.clip1 }] })).status).toBe(400)
        for (const object of [
            `${CRC}/service/${SVC[CRC]}/clip/../../${BL}/x.mp3`,
            `/${CRC}/service/${SVC[CRC]}/clip/clip-p001.mp3`,
            `${CRC}/service/${SVC[CRC]}/clip/clip-p001.mp3?x=1`,
            `gs://media-private/${CRC}/service/${SVC[CRC]}/clip/clip-p001.mp3`,
            `${CRC}\\service\\${SVC[CRC]}\\clip\\clip-p001.mp3`,
        ]) {
            expect((await post({ ...m, items: [{ ...m.items[0], clip: { ...objectsOf(CRC).clip1, object } }] })).status).toBe(400)
        }
        expect(recs(SVC[CRC])).toHaveLength(0)
    })

    it("wrong recorder, wrong tenant, a tenant the recorder does not list, an unknown service", async () => {
        seedService(CRC)
        seedService(BL)
        expect(await post(manifest(CRC), R2)).toMatchObject({ status: 404, json: { error: "not_found" } })
        // The crc service posted as brotherslazaroff's (both on the recorder): not found.
        expect((await post({ ...manifest(CRC), tenant: BL })).status).toBe(404)
        expect(await post(manifest(BL), R3)).toMatchObject({ status: 403, json: { error: "tenant_not_allowed" } })
        expect((await post({ ...manifest(CRC), serviceRecordingId: "srec-00000000000000000999" })).status).toBe(400) // objects name another service
        expect(recs(SVC[CRC])).toHaveLength(0)
        expect(recs(SVC[BL])).toHaveLength(0)
    })

    it("malformed and oversized bodies, out-of-range times, unknown words, extra fields", async () => {
        seedService(CRC)
        const m = manifest(CRC)
        const it0 = m.items[0]
        const bad: unknown[] = [
            "{not json",
            { ...m, v: 2 },
            { ...m, extra: 1 },
            { ...m, items: [{ ...it0, status: "published" }] },
            { ...m, items: [{ ...it0, kind: "speech" }] },
            { ...m, items: [{ ...it0, startSec: 300, endSec: 200 }] },
            { ...m, items: [{ ...it0, endSec: 3700 }] },
            { ...m, items: [{ ...it0, confidence: 1.5 }] },
            { ...m, items: [{ ...it0, startSec: -1 }] },
            { ...m, items: [{ ...it0, teachingKind: "sermon" }] },
            { ...m, items: [m.items[1], it0] },
            { ...m, chapters: [{ atSec: 4000, title: "x", kind: "song" }] },
            { ...m, chapters: [m.chapters[1], m.chapters[0]] },
            { ...m, chapters: [{ atSec: 0, title: "x", kind: "prayer" }] },
            { ...m, endedAt: m.startedAt },
            { ...m, endedAt: "2026-12-13T01:30:00.000Z" },
            { ...m, loudness: { ...m.loudness, masterLufs: "loud" } },
            { ...m, channels: [m.channels[0], m.channels[0]] },
            { ...m, channels: [{ ...m.channels[0], stem: undefined }] },
            { ...m, items: Array.from({ length: 101 }, () => it0) },
            { ...m, items: [{ ...it0, title: "x".repeat(201) }] },
            { ...m, items: [{ ...it0, trackId: "../t" }] },
        ]
        for (const b of bad) expect((await post(b)).status, JSON.stringify(b).slice(0, 80)).toBe(400)
        expect((await post({ ...m, pad: "x".repeat(300 * 1024) })).status).toBe(413)
        expect(recs(SVC[CRC])).toHaveLength(0)
        expect(db.read(`service_recordings/${SVC[CRC]}`)!.state).toBe("recording")
    })

    it("answers feature_off like the other device routes when the flag is off", async () => {
        seedService(BL)
        flags.off.add(BL)
        expect(await post(manifest(BL))).toMatchObject({ status: 404, json: { error: "feature_off" } })
    })

    it("a failed service takes no manifest", async () => {
        seedService(CRC, { state: "failed", failReason: "x" })
        expect(await post(manifest(CRC))).toMatchObject({ status: 409, json: { error: "state_locked" } })
    })
})

describe("POST /api/recorder/manifest: what is written", () => {
    it("switch off: stored, every item held, the service stays processed, nothing copied (both tenants)", async () => {
        for (const org of [CRC, BL]) {
            const sid = seedService(org)
            const r = await post(manifest(org))
            expect(r).toMatchObject({ status: 200, json: { ok: true, state: "processed" } })
            const svc = db.read(`service_recordings/${sid}`)!
            expect(svc).toMatchObject({ state: "processed", counts: { stems: 1, bytes: 99, live: 0, held: 2 }, loudness: { masterLufs: -21.5 } })
            expect(svc.publicMix).toBeUndefined()
            for (const [, d] of recs(sid)) expect(d.status).toBe("held")
        }
        expect(store.copies).toHaveLength(0)
    })

    it("records: deterministic ids, kinds, setlist-checked ids, teaching fields, the private object in a server-only doc", async () => {
        const sid = seedService(CRC)
        const m = manifest(CRC)
        m.items[0] = { ...m.items[0], title: "Whatever the box said" }
        m.chapters.push({ atSec: 1000, title: "Foreign", kind: "song", trackId: "t-brotherslazaroff-1" })
        m.items.push({ ...m.items[0], trackId: "t-not-on-setlist", songId: "song-brotherslazaroff-1", startSec: 1000, endSec: 1100, clip: objectsOf(CRC).clip3 })
        expect((await post(m)).status).toBe(200)
        const one = db.read(`recordings/${sid}-i001`)!
        expect(one).toMatchObject({
            orgId: CRC,
            kind: "song",
            title: "Lecha Dodi", // the row's title, not the box's
            serviceRecordingId: sid,
            trackId: `t-${CRC}-1`,
            songId: `song-${CRC}-1`,
            status: "held",
            featured: false,
            source: { startSec: 10, endSec: 200, serviceDate: "2026-12-11", confidence: 0.9 },
            ingestKey: `svc:${sid}:1`,
        })
        expect(JSON.stringify(one)).not.toMatch(/object|sha256|\/service\//)
        expect(db.read(`recordings/${sid}-i001/private/media`)).toMatchObject({ orgId: CRC, serviceRecordingId: sid, object: objectsOf(CRC).clip1.object, ext: "mp3" })
        expect(db.read(`recordings/${sid}-i002`)).toMatchObject({ kind: "teaching", teachingKind: "sermon", speaker: "Rabbi Test" })
        const three = db.read(`recordings/${sid}-i003`)!
        expect(three.trackId).toBeUndefined()
        expect(three.songId).toBeUndefined()
        expect(three.title).toBe("Untitled take")
        const svc = db.read(`service_recordings/${sid}`)!
        expect(svc.chapters).toEqual([
            { atSec: 0, title: "Music", kind: "other" },
            { atSec: 10, title: "Lecha Dodi", kind: "song", trackId: `t-${CRC}-1` },
            // Box text that is not one of its fixed patterns is replaced by the fixed word for the kind.
            { atSec: 300, title: "Untitled teaching", kind: "teaching" },
            { atSec: 1000, title: "Untitled take", kind: "song" },
        ])
        // Frozen channel names win; the manifest adds peaks and why a channel was dropped.
        expect(svc.channels).toEqual([
            { number: 1, name: "Vox Daniel", kept: true, peak: -3 },
            { number: 2, name: "Guitar", inputId: "in-2", kept: false, droppedReason: "silent" },
        ])
    })

    it("a speaker not the setlist's rabbi is dropped", async () => {
        const sid = seedService(BL)
        const m = manifest(BL)
        m.items[1] = { ...m.items[1], speaker: "Somebody Else" }
        expect((await post(m)).status).toBe(200)
        expect(db.read(`recordings/${sid}-i002`)!.speaker).toBeUndefined()
    })

    it("idempotent: the same manifest twice yields the same records", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200)
        const strip = (d: Record<string, unknown>) => ({ ...d, updatedAt: null })
        const first = recs(sid).map(([p, d]) => [p, strip(d)])
        const firstSvc = db.read(`service_recordings/${sid}`)!
        expect((await post(manifest(CRC))).status).toBe(200)
        expect(recs(sid).map(([p, d]) => [p, strip(d)])).toEqual(first)
        const again = db.read(`service_recordings/${sid}`)!
        expect(again.publicMix).toBe(firstSvc.publicMix)
        expect(again.counts).toEqual(firstSvc.counts)
        expect(again.manifestSeq).toBe(2)
    })

    it("a corrected manifest replaces unedited items and never a person's change", async () => {
        const sid = seedService(BL)
        expect((await post(manifest(BL))).status).toBe(200)
        const edited = { ...db.read(`recordings/${sid}-i001`)!, status: "hidden", editedBy: "leader-1", editedAt: "2026-12-12T09:00:00.000Z" }
        db.seed(`recordings/${sid}-i001`, edited)
        const m = manifest(BL)
        m.items = [{ ...m.items[0], confidence: 0.99, status: "live" }]
        expect((await post(m)).status).toBe(200)
        expect(db.read(`recordings/${sid}-i001`)).toEqual(edited)
        // Item 2 is gone from the corrected manifest and nobody edited it: held, never deleted.
        expect(db.read(`recordings/${sid}-i002`)).toMatchObject({ status: "held", featured: false })
        expect(db.read(`recordings/${sid}-i002/private/media`)).toBeDefined()
        // An edited item a later manifest no longer names stays exactly as the person left it.
        const m2 = manifest(BL)
        m2.items = [{ ...m2.items[1], startSec: 10, endSec: 200 }]
        db.seed(`recordings/${sid}-i002`, { ...db.read(`recordings/${sid}-i002`)!, status: "live", editedBy: "leader-1", editedAt: "x" })
        const editedTwo = db.read(`recordings/${sid}-i002`)!
        expect((await post(m2)).status).toBe(200)
        expect(db.read(`recordings/${sid}-i002`)).toEqual(editedTwo)
    })

    it("a second manifest keeps the chapter of an item a person edited: its title and start, not the box's", async () => {
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200)
        const one = db.read(`recordings/${sid}-i001`)!
        db.seed(`recordings/${sid}-i001`, { ...one, source: { ...(one.source as object), startSec: 12 }, editedBy: "leader-1", editedAt: "x" })
        db.seed(`recordings/${sid}-i002`, { ...db.read(`recordings/${sid}-i002`)!, title: "A typed title", editedBy: "leader-1", editedAt: "x" })
        expect((await post(manifest(CRC))).status).toBe(200)
        const chapters = db.read(`service_recordings/${sid}`)!.chapters as Array<Record<string, unknown>>
        expect(chapters.map((c) => c.atSec)).toEqual([0, 12, 300])
        expect(chapters[1]).toMatchObject({ kind: "song", trackId: `t-${CRC}-1` })
        expect(chapters[2]).toMatchObject({ kind: "teaching", title: "A typed title" })
    })

    it("the box's later 'uploaded' on a processed service is a no-op success", async () => {
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200)
        const { POST } = await import("@/app/api/recorder/session/route")
        const r = await call(req("POST", "/api/recorder/session", tokenOf(R1), { action: "update", tenant: CRC, serviceRecordingId: sid, state: "uploaded" }), POST)
        expect(r).toMatchObject({ status: 200, json: { state: "processed" } })
        expect(db.read(`service_recordings/${sid}`)!.state).toBe("processed")
    })
})

describe("the release rule", () => {
    it("auto (crc): released public; the mix and each live clip copied under new public names; held items get no copy", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        const r = await post(manifest(CRC))
        expect(r).toMatchObject({ status: 200, json: { ok: true, state: "released" } })
        const svc = db.read(`service_recordings/${sid}`)!
        expect(svc).toMatchObject({ state: "released", visibility: "public" })
        expect(store.copies.map((c) => c.object)).toEqual([objectsOf(CRC).mix.object, objectsOf(CRC).clip1.object])
        for (const c of store.copies) {
            expect(c).toMatchObject({ from: "media-private", to: "media-public", contentType: "audio/mpeg" })
            expect(parsePublicMediaName(c.name)).not.toBeNull()
            expect(c.name).not.toContain(sid)
        }
        expect(svc.publicMix).toBe(store.copies[0].name)
        expect(db.read(`recordings/${sid}-i001`)).toMatchObject({ status: "live", publicMedia: store.copies[1].name, featured: true })
        const held = db.read(`recordings/${sid}-i002`)!
        expect(held.status).toBe("held")
        expect(held.publicMedia).toBeUndefined()
    })

    it("auto: a song that already has a playable take in this tenant is not featured", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        db.seed("recordings/legacy", { orgId: CRC, songId: `song-${CRC}-1`, title: "Old take", storagePath: "recordings/legacy.mp3", createdAt: "x" })
        // Another tenant's take of a same-named song id does not count.
        db.seed("recordings/bl-take", { orgId: BL, songId: `song-${CRC}-0`, title: "BL take", status: "live" })
        expect((await post(manifest(CRC))).status).toBe(200)
        expect(db.read(`recordings/${sid}-i001`)!.featured).toBe(false)
    })

    it("members (brotherslazaroff): released members-only; nothing copied, no public field, nothing featured", async () => {
        flags.ruleOn.add(BL)
        const sid = seedService(BL)
        const r = await post(manifest(BL))
        expect(r).toMatchObject({ status: 200, json: { state: "released" } })
        expect(db.read(`service_recordings/${sid}`)).toMatchObject({ state: "released", visibility: "members" })
        expect(store.copies).toHaveLength(0)
        expect(everything()).not.toMatch(/publicMix|publicMedia|"featured":true/)
        expect(db.read(`service_recordings/${sid}/private/release`)).toBeUndefined()
        // Re-posting and releasing again changes none of that.
        expect((await post(manifest(BL))).status).toBe(200)
        const { releaseServiceRecording } = await import("@/lib/service-recordings/release")
        await releaseServiceRecording(db as never, sid)
        expect(store.copies).toHaveLength(0)
        expect(everything()).not.toMatch(/publicMix|publicMedia|"featured":true/)
    })

    it("cross-tenant: one recorder's crc and brotherslazaroff services each follow their own tenant's rule", async () => {
        flags.ruleOn.add(CRC)
        flags.ruleOn.add(BL)
        seedService(CRC)
        seedService(BL)
        expect((await post(manifest(BL))).status).toBe(200)
        expect((await post(manifest(CRC))).status).toBe(200)
        expect(store.copies.every((c) => c.object.startsWith(`${CRC}/`))).toBe(true)
        expect(db.read(`service_recordings/${SVC[BL]}`)!.publicMix).toBeUndefined()
        for (const [, d] of recs(SVC[BL])) expect(d.publicMedia).toBeUndefined()
    })

    it("a copy failure leaves the service processed with nothing linked; the next post retries under the same names", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        store.failCopyAt = 1 // the mix copies, the clip fails
        expect(await post(manifest(CRC))).toMatchObject({ status: 503, json: { error: "release_pending" } })
        const svc = db.read(`service_recordings/${sid}`)!
        expect(svc.state).toBe("processed")
        expect(svc.publicMix).toBeUndefined()
        for (const [, d] of recs(sid)) expect(d.publicMedia).toBeUndefined()
        const planned = db.read(`service_recordings/${sid}/private/release`)!
        store.failCopyAt = -1
        store.copies.length = 0
        expect(await post(manifest(CRC))).toMatchObject({ status: 200, json: { state: "released" } })
        expect(db.read(`service_recordings/${sid}`)!.publicMix).toBe((planned.mix as { name: string }).name)
        expect(db.read(`recordings/${sid}-i001`)!.publicMedia).toBe((planned.items as Record<string, { name: string }>)[`${sid}-i001`].name)
        expect(store.deleted).toHaveLength(0)
    })

    it("a corrected manifest that holds a published item unlinks it and deletes its public copy", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200)
        const name = db.read(`recordings/${sid}-i001`)!.publicMedia as string
        const m = manifest(CRC)
        m.items[0] = { ...m.items[0], status: "held" }
        expect((await post(m)).status).toBe(200)
        expect(db.read(`recordings/${sid}-i001`)!.publicMedia).toBeUndefined()
        expect(store.deleted).toEqual([name])
    })

    it("switch off on an auto tenant: every item held, processed, no copy even for confident items", async () => {
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).json.state).toBe("processed")
        expect(db.read(`recordings/${sid}-i001`)!.status).toBe("held")
        expect(store.copies).toHaveLength(0)
    })
})

describe("C2 fix round", () => {
    const plan = (sid: string) => db.read(`service_recordings/${sid}/private/release`) as { items: Record<string, { name: string }>; mix?: { name: string }; orphans?: string[]; runId?: string } | undefined
    const setStatus = async (uid: string, org: string, recordingId: string, status: "live" | "hidden") => {
        const { updateRecordingTool } = await import("@/lib/mcp/tools/recordings")
        return updateRecordingTool(uid, { recordingId, status, dryRun: false }, org) as Promise<Record<string, unknown>>
    }
    /** crc, switch on, the default manifest posted: item 1 released with a public copy. */
    async function releasedCrc() {
        flags.ruleOn.add(CRC)
        roles[`${CRC}__lead`] = "band_leader"
        roles[`${BL}__bl`] = "band_leader"
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200)
        const name = db.read(`recordings/${sid}-i001`)!.publicMedia as string
        expect(parsePublicMediaName(name)).not.toBeNull()
        return { sid, id: `${sid}-i001`, name }
    }

    it("hiding a released crc clip via update_recording: publicMedia gone, out of the plan, the public object deleted", async () => {
        const { sid, id, name } = await releasedCrc()
        // Another tenant's leader cannot reach it.
        expect(JSON.stringify(await setStatus("bl", BL, id, "hidden"))).toContain("recording_not_found")
        expect(store.deleted).toEqual([])
        const r = await setStatus("lead", CRC, id, "hidden")
        expect(r.ok).toBe(true)
        const rec = db.read(`recordings/${id}`)!
        expect(rec.status).toBe("hidden")
        expect(rec.publicMedia).toBeUndefined()
        expect(rec.editedBy).toBe("lead")
        expect(plan(sid)!.items[id]).toBeUndefined()
        expect(plan(sid)!.orphans ?? []).toEqual([])
        expect(store.deleted).toEqual([name])
    })

    it("race: a clip hidden while a release run is copying is not put back at its old public address", async () => {
        const { sid, id, name } = await releasedCrc()
        const { releaseServiceRecording } = await import("@/lib/service-recordings/release")
        store.published.clear() // the run copies again under the planned names
        store.calls = 0
        store.onCopy = async (n) => {
            if (n === 0) await setStatus("lead", CRC, id, "hidden") // after the mix, before the clip
        }
        const out = await releaseServiceRecording(db as never, sid)
        store.onCopy = null
        expect(out).toEqual({ ok: false, error: "superseded" })
        expect(db.read(`recordings/${id}`)!.publicMedia).toBeUndefined()
        expect(store.published.has(name)).toBe(false)
        expect(plan(sid)!.items[id]).toBeUndefined()
        expect(plan(sid)!.orphans ?? []).not.toContain(name)
    })

    it("a failed delete on hide is logged by code and retried by the next release run; the link is already gone", async () => {
        const { logger } = await import("@/lib/logger")
        const { sid, id, name } = await releasedCrc()
        vi.mocked(logger.warn).mockClear()
        store.failDelete = true
        await setStatus("lead", CRC, id, "hidden")
        expect(db.read(`recordings/${id}`)!.publicMedia).toBeUndefined()
        expect(plan(sid)!.orphans).toEqual([name])
        const logged = JSON.stringify(vi.mocked(logger.warn).mock.calls)
        expect(logged).toContain("unpublish_delete_failed")
        expect(logged).not.toContain("/secret/path")
        store.failDelete = false
        expect((await post(manifest(CRC))).status).toBe(200)
        expect(store.deleted).toContain(name)
        expect(plan(sid)!.orphans ?? []).toEqual([])
        expect(db.read(`recordings/${id}`)!.status).toBe("hidden") // the person's change stands
    })

    it("setting the clip live again re-releases it on crc; on brotherslazaroff nothing is copied", async () => {
        const { id } = await releasedCrc()
        await setStatus("lead", CRC, id, "hidden")
        store.copies.length = 0
        await setStatus("lead", CRC, id, "live")
        const rec = db.read(`recordings/${id}`)!
        expect(rec.status).toBe("live")
        expect(parsePublicMediaName(rec.publicMedia as string)).not.toBeNull()
        expect(store.copies.map((c) => c.object)).toEqual([objectsOf(CRC).clip1.object])

        flags.ruleOn.add(BL)
        roles[`${BL}__bl`] = "band_leader"
        const bl = seedService(BL)
        expect((await post(manifest(BL))).status).toBe(200)
        db.seed(`recordings/${bl}-i001`, { ...db.read(`recordings/${bl}-i001`)!, status: "live" })
        store.copies.length = 0
        await setStatus("bl", BL, `${bl}-i001`, "hidden")
        await setStatus("bl", BL, `${bl}-i001`, "live")
        expect(store.copies).toHaveLength(0)
        expect(everything()).not.toMatch(/publicMedia":"[^"]*","serviceRecordingId":"srec-0000000000000000b001/)
        expect(db.read(`recordings/${bl}-i001`)!.publicMedia).toBeUndefined()
    })

    it("box text: an unmatched item gets the fixed kind word and is held; teaching titles only in the box's pattern; channels with no frozen name are numbered", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        const o = objectsOf(CRC)
        const m = manifest(CRC)
        m.items = [
            { kind: "song", title: "Visit evil.example", startSec: 10, endSec: 100, confidence: 0.99, status: "live", clip: o.clip1 },
            { kind: "teaching", title: "Sermon 2026-12-11", startSec: 200, endSec: 300, confidence: 0.9, status: "live", teachingKind: "sermon", clip: o.clip2 },
            { kind: "teaching", title: "Call 555-0100 now", startSec: 400, endSec: 500, confidence: 0.9, status: "live", teachingKind: "short", clip: o.clip3 },
        ]
        m.chapters = [
            { atSec: 0, title: "Spoken", kind: "other" },
            { atSec: 5, title: "Buy things", kind: "other" },
            { atSec: 200, title: "Sermon 2026-12-11", kind: "teaching" },
            { atSec: 210, title: "Sermon 2026-12-10", kind: "teaching" },
        ]
        m.channels = [...m.channels, { number: 3, name: "Box words", kept: false, droppedReason: "config", peakDb: null }]
        expect((await post(m)).status).toBe(200)
        expect(db.read(`recordings/${sid}-i001`)).toMatchObject({ title: "Untitled take", status: "held" })
        expect(db.read(`recordings/${sid}-i002`)).toMatchObject({ title: "Sermon 2026-12-11", status: "live" })
        expect(db.read(`recordings/${sid}-i003`)).toMatchObject({ title: "Untitled teaching", status: "held" })
        const svc = db.read(`service_recordings/${sid}`)!
        expect((svc.chapters as Array<{ title: string }>).map((c) => c.title)).toEqual(["Spoken", "Chapter", "Sermon 2026-12-11", "Untitled teaching"])
        expect((svc.channels as Array<{ number: number; name: string }>).find((c) => c.number === 3)!.name).toBe("Channel 3")
        expect(everything()).not.toMatch(/evil\.example|555-0100|Buy things|Box words/)
    })

    it("after release: a removed item is held (never deleted) and unpublished; an empty manifest is refused; an identical repost copies nothing", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        const m = manifest(CRC)
        m.items[1] = { ...m.items[1], status: "live" }
        expect((await post(m)).status).toBe(200)
        const two = db.read(`recordings/${sid}-i002`)!.publicMedia as string
        expect(parsePublicMediaName(two)).not.toBeNull()
        // Identical repost: 200, nothing copied again.
        store.copies.length = 0
        expect((await post(m)).status).toBe(200)
        expect(store.copies).toHaveLength(0)
        expect(db.read(`recordings/${sid}-i002`)!.publicMedia).toBe(two)
        // A corrected manifest without item 2.
        const shorter = { ...m, items: [m.items[0]] }
        expect((await post(shorter)).status).toBe(200)
        const rec = db.read(`recordings/${sid}-i002`)!
        expect(rec).toMatchObject({ status: "held", featured: false })
        expect(rec.publicMedia).toBeUndefined()
        expect(db.read(`recordings/${sid}-i002/private/media`)).toBeDefined()
        expect(store.deleted).toContain(two)
        // Zero items for a service that has items: refused, nothing changes.
        const snapshot = recs(sid)
        expect(await post({ ...m, items: [] })).toMatchObject({ status: 409, json: { error: "empty_manifest" } })
        expect(recs(sid)).toEqual(snapshot)
    })

    it("the web feature route's write stamps the person, so a later manifest leaves it", async () => {
        const { id } = await releasedCrc()
        const { setFeaturedRecording } = await import("@/lib/recordings/featured-server")
        db.seed(`recordings/${id}`, { ...db.read(`recordings/${id}`)!, featured: false })
        await setFeaturedRecording(db as never, CRC, id, "leader-web")
        const after = db.read(`recordings/${id}`)!
        expect(after).toMatchObject({ featured: true, editedBy: "leader-web" })
        expect(typeof after.editedAt).toBe("string")
        const m = manifest(CRC)
        m.items[0] = { ...m.items[0], status: "held" }
        expect((await post(m)).status).toBe(200)
        expect(db.read(`recordings/${id}`)).toMatchObject({ status: "live", featured: true, editedBy: "leader-web" })
    })

    async function processedWithLiveClip() {
        const sid = seedService(CRC)
        expect((await post(manifest(CRC))).status).toBe(200) // switch off: processed, all held
        db.seed(`recordings/${sid}-i001`, { ...db.read(`recordings/${sid}-i001`)!, status: "live" })
        flags.ruleOn.add(CRC)
        const { releaseServiceRecording } = await import("@/lib/service-recordings/release")
        return { sid, release: () => releaseServiceRecording(db as never, sid) }
    }

    it("race: a superseded run links nothing and deletes the copies it made that no plan names", async () => {
        const { sid, release } = await processedWithLiveClip()
        store.onCopy = (n) => {
            // Another run claimed the plan and pruned it while this one copied.
            if (n === 0) db.seed(`service_recordings/${sid}/private/release`, { orgId: CRC, items: {}, orphans: [], runId: "newer", updatedAt: "x" })
        }
        expect(await release()).toEqual({ ok: false, error: "superseded" })
        expect(db.read(`service_recordings/${sid}`)!.publicMix).toBeUndefined()
        expect(db.read(`recordings/${sid}-i001`)!.publicMedia).toBeUndefined()
        expect(store.deleted.sort()).toEqual(store.copies.map((c) => c.name).sort())
        expect(store.copies).toHaveLength(2)
    })

    it("race: names a newer run still plans are left to it, and the plan is merged in a transaction, not overwritten", async () => {
        const { sid, release } = await processedWithLiveClip()
        store.onCopy = (n) => {
            if (n !== 0) return
            const p = plan(sid)!
            db.seed(`service_recordings/${sid}/private/release`, { ...p, runId: "newer" })
        }
        expect(await release()).toEqual({ ok: false, error: "superseded" })
        expect(store.deleted).toEqual([])
        // A name another writer adds while a run copies (an unpublish's orphan) is kept and then deleted by the run's prune.
        store.published.clear() // the bucket lost them: this run copies again
        store.onCopy = (n) => {
            if (n !== 0) return
            const p = plan(sid)!
            db.seed(`service_recordings/${sid}/private/release`, { ...p, orphans: [...(p.orphans ?? []), "aaaaaaaaaaaaaaaa.mp3"] })
        }
        store.copies.length = 0
        store.calls = 0
        expect(await release()).toMatchObject({ ok: true, released: true })
        expect(store.deleted).toContain("aaaaaaaaaaaaaaaa.mp3")
        expect(plan(sid)!.orphans).toEqual([])
        // No public copy is left that no doc links.
        const linked = new Set([db.read(`service_recordings/${sid}`)!.publicMix, ...recs(sid).map(([, d]) => d.publicMedia)].filter(Boolean))
        const alive = [...new Set(store.copies.map((c) => c.name))].filter((n) => !store.deleted.includes(n))
        for (const n of alive) expect(linked.has(n)).toBe(true)
    })

    it("a clip or mix that is not the audio it claims is never published; the clip is held", async () => {
        flags.ruleOn.add(CRC)
        const sid = seedService(CRC)
        store.badHeads.add(objectsOf(CRC).clip1.object)
        store.badHeads.add(objectsOf(CRC).mix.object)
        expect((await post(manifest(CRC))).status).toBe(200)
        expect(store.copies).toHaveLength(0)
        const rec = db.read(`recordings/${sid}-i001`)!
        expect(rec.status).toBe("held")
        expect(rec.publicMedia).toBeUndefined()
        expect(db.read(`service_recordings/${sid}`)!.publicMix).toBeUndefined()
    })

    it("a body with no Content-Length is read only up to the cap", async () => {
        const { readCappedJson } = await import("@/lib/service-recordings/device-auth")
        let pulled = 0
        const chunk = new Uint8Array(64 * 1024).fill(0x20)
        const body = new ReadableStream<Uint8Array>({
            pull(c) {
                pulled++
                if (pulled > 320) c.close()
                else c.enqueue(chunk)
            },
        })
        const r = new NextRequest("https://centralreform.live/api/recorder/manifest", { method: "POST", body, duplex: "half" } as never)
        expect(r.headers.get("content-length")).toBeNull()
        const out = await readCappedJson(r, 256 * 1024)
        expect((out as Response).status).toBe(413)
        expect(pulled).toBeLessThan(10)
    })
})
