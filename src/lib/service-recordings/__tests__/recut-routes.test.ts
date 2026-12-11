// @vitest-environment node
/**
 * Service recording slice E: the recorder's side of a re-cut, end to end over
 * the in-memory Firestore and a mocked Storage. Real device auth runs
 * (recorders are created and paired through the routes). Covers delivery in
 * the heartbeat answer, the re-cut clip upload (new name with the rev), and
 * POST /api/recorder/recut, for both tenants and across recorders/tenants.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "./fake-firestore"

let db = new PathFirestore()
const sessions = vi.hoisted(() => new Map<string, { uid: string }>())
const flags = vi.hoisted(() => ({ off: new Set<string>() }))
const store = vi.hoisted(() => ({
    objects: new Map<string, { size: number; crc32c: string | null; generation: string }>(),
    deleted: [] as string[],
    copies: [] as string[],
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
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: async () => null, checkUserRateLimit: async () => null }))
vi.mock("@/lib/service-recordings/storage", () => ({
    privateMediaBucket: () => "media-private",
    publicMediaBucket: () => "media-public",
    startResumableUpload: async (init: { object: string }) => `https://storage.googleapis.com/upload?o=${encodeURIComponent(init.object)}`,
    statObject: async (_bucket: string, object: string) => store.objects.get(object) ?? null,
    deleteObject: async (_bucket: string, object: string) => {
        store.deleted.push(object)
        store.objects.delete(object)
    },
    copyToPublic: async (_f: string, object: string) => {
        store.copies.push(object)
    },
}))

const CRC = "crc"
const BL = "brotherslazaroff"
const ORGS = [CRC, BL]
const SID: Record<string, string> = { [CRC]: "srec-0000000000000000c001", [BL]: "srec-0000000000000000b001" }
const item = (org: string, n = 1) => `${SID[org]}-i${String(n).padStart(3, "0")}`
const SHA = "b".repeat(64)
const CRC32C = "BBBBBB=="

type Who = { token?: string; bearer?: string }
async function call(route: Promise<Record<string, unknown>>, method: string, path: string, body?: unknown, who: Who = {}) {
    const headers: Record<string, string> = { "content-type": "application/json", "x-org-id": CRC }
    if (who.token) headers.authorization = `Bearer ${who.token}`
    if (who.bearer) headers.authorization = `Bearer ${who.bearer}`
    const mod = (await route) as Record<string, (r: NextRequest) => Promise<Response>>
    const res = await mod[method](new NextRequest(`https://centralreform.live${path}`, { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) }))
    const text = await res.text()
    return { status: res.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown> }
}
const recordersRoute = () => import("@/app/api/recorders/route")
const pairRoute = () => import("@/app/api/recorder/pair/route")
const heartbeatRoute = () => import("@/app/api/recorder/heartbeat/route")
const uploadSessionRoute = () => import("@/app/api/recorder/upload-session/route")
const uploadCompleteRoute = () => import("@/app/api/recorder/upload-complete/route")
const recutRoute = () => import("@/app/api/recorder/recut/route")

let admin: string
beforeEach(() => {
    db = new PathFirestore()
    sessions.clear()
    flags.off.clear()
    store.objects.clear()
    store.deleted.length = 0
    store.copies.length = 0
    for (const org of ORGS) db.seed(`memberships/${org}__both-admin`, { uid: "both-admin", tenantId: org, role: "admin" })
    db.seed("users/both-admin", { uid: "both-admin" })
    sessions.set("idtoken-admin", { uid: "both-admin" })
    admin = "idtoken-admin"
})

async function paired(tenants: string[]) {
    const made = await call(recordersRoute(), "POST", "/api/recorders", { name: "Booth", site: "Sanctuary", tenants }, { token: admin })
    expect(made.status).toBe(201)
    const p = await call(pairRoute(), "POST", "/api/recorder/pair", { code: made.json.pairingCode })
    expect(p.status).toBe(200)
    return { id: made.json.recorderId as string, token: p.json.token as string }
}

/** A processed service of `org` recorded by `recorderId`, one held item with a pending re-cut at `rev`, and its request. */
function seedRecut(org: string, recorderId: string, opts: { n?: number; rev?: number; createdAt?: string; state?: string; status?: string } = {}) {
    const sid = SID[org]
    const id = item(org, opts.n ?? 1)
    const rev = opts.rev ?? 1
    if (!db.read(`service_recordings/${sid}`)) {
        db.seed(`service_recordings/${sid}`, { id: sid, orgId: org, recorderId, state: opts.state ?? "processed", eventDate: "2026-12-04", name: "Fri", startedAt: "2026-12-04T23:00:00.000Z", channels: [], chapters: [], counts: { stems: 0, bytes: 0 }, extras: [] })
    }
    db.seed(`recordings/${id}`, {
        orgId: org,
        serviceRecordingId: sid,
        kind: "song",
        title: "Lecha Dodi",
        status: "held",
        featured: false,
        editedBy: "lead",
        source: { startSec: 610, endSec: 905 },
        recut: { status: "pending", startSec: 610, endSec: 905, rev, requestedAt: "2026-12-05T00:00:00.000Z" },
    })
    db.seed(`recordings/${id}/private/media`, { orgId: org, serviceRecordingId: sid, object: `${org}/service/${sid}/clip/clip-p001.mp3`, size: 10, sha256: "a".repeat(64), crc32c: "AAAAAA==", ext: "mp3" })
    db.seed(`recorders/${recorderId}/recuts/${id}`, {
        id,
        orgId: org,
        recorderId,
        action: "recut",
        serviceRecordingId: sid,
        recordingId: id,
        startSec: 610,
        endSec: 905,
        rev,
        requestedBy: "lead",
        via: "app",
        createdAt: opts.createdAt ?? "2026-12-05T00:00:00.000Z",
        status: opts.status ?? "open",
    })
    return id
}

function clipBody(org: string, id: string, rev: number, extra: Record<string, unknown> = {}) {
    return { tenant: org, serviceRecordingId: SID[org], kind: "clip", part: Number(id.slice(-3)), ext: "mp3", recordingId: id, rev, size: 4000, sha256: SHA, crc32c: CRC32C, ...extra }
}
const targetOf = (b: Record<string, unknown>) => {
    const { size: _s, sha256: _h, crc32c: _c, ...t } = b
    return t
}

/** Uploads the re-cut clip through upload-session + upload-complete; returns the new object name. */
async function uploadRecut(token: string, org: string, id: string, rev: number) {
    const b = clipBody(org, id, rev)
    const s = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", b, { bearer: token })
    expect(s.status).toBe(200)
    const object = `${org}/service/${SID[org]}/clip/clip-p${id.slice(-3)}-r${String(rev).padStart(3, "0")}.mp3`
    store.objects.set(object, { size: 4000, crc32c: CRC32C, generation: "1" })
    const c = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", targetOf(b), { bearer: token })
    expect(c.status).toBe(200)
    expect(c.json.object).toBe(object)
    return object
}

const report = (token: string, body: Record<string, unknown>) => call(recutRoute(), "POST", "/api/recorder/recut", body, { bearer: token })
const heartbeat = (token: string, body: Record<string, unknown> = {}) => call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", { agentVersion: "1.0.0", ...body }, { bearer: token })

describe("delivery in the heartbeat answer", () => {
    it("hands each tenant's open re-cuts to their own recorder only: ids, seconds and rev", async () => {
        const a = await paired([CRC, BL])
        const other = await paired([CRC, BL])
        const ids = ORGS.map((org, i) => seedRecut(org, a.id, { createdAt: `2026-12-05T00:00:0${i}.000Z` }))
        const hb = await heartbeat(a.token)
        expect(hb.status).toBe(200)
        expect(hb.json.recuts).toEqual(ids.map((id, i) => ({ recordingId: id, serviceRecordingId: SID[ORGS[i]], startSec: 610, endSec: 905, rev: 1 })))
        expect((await heartbeat(other.token)).json.recuts).toEqual([])
        // Never while it says it is recording; never for a tenant with the feature off.
        expect((await heartbeat(a.token, { recording: true, recordingOrgId: CRC })).json.recuts).toEqual([])
        flags.off.add(BL)
        expect(((await heartbeat(a.token)).json.recuts as Array<{ recordingId: string }>).map((r) => r.recordingId)).toEqual([ids[0]])
    })

    it("gives at most ten, oldest first, and skips done ones", async () => {
        const a = await paired([CRC])
        for (let n = 1; n <= 12; n++) seedRecut(CRC, a.id, { n, createdAt: `2026-12-05T00:00:${String(60 - n).padStart(2, "0")}.000Z` })
        seedRecut(CRC, a.id, { n: 13, status: "done", createdAt: "2026-12-01T00:00:00.000Z" })
        const got = (await heartbeat(a.token)).json.recuts as Array<{ recordingId: string }>
        expect(got).toHaveLength(10)
        expect(got[0].recordingId).toBe(item(CRC, 12))
        expect(got.map((r) => r.recordingId)).not.toContain(item(CRC, 13))
    })
})

describe("the re-cut clip upload", () => {
    it.each(ORGS)("on %s gets a new object name with the rev and never the first cut's", async (org) => {
        const a = await paired([CRC, BL])
        const id = seedRecut(org, a.id, { rev: 2 })
        const object = await uploadRecut(a.token, org, id, 2)
        expect(object).toMatch(/clip-p001-r002\.mp3$/)
        const svc = db.read(`service_recordings/${SID[org]}`)!
        expect((svc.extras as Array<{ object: string }>).map((e) => e.object)).toEqual([object])
        // The first cut's private reference is untouched until the report.
        expect(db.read(`recordings/${id}/private/media`)!.object).toMatch(/clip-p001\.mp3$/)
    })

    it("is refused for a stale rev, another recorder, another item's part, another tenant, or an unprocessed service", async () => {
        const a = await paired([CRC, BL])
        const b = await paired([CRC, BL])
        const id = seedRecut(CRC, a.id, { rev: 2 })
        const up = (token: string, body: Record<string, unknown>) => call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", body, { bearer: token })
        expect((await up(a.token, clipBody(CRC, id, 1))).status).toBe(404)
        expect((await up(b.token, clipBody(CRC, id, 2))).status).toBe(404)
        expect((await up(a.token, clipBody(CRC, id, 2, { part: 2 }))).status).toBe(404)
        expect((await up(a.token, clipBody(CRC, id, 2, { tenant: BL }))).status).toBe(404)
        expect((await up(a.token, clipBody(CRC, id, 2, { kind: "mix", part: undefined }))).status).toBe(400)
        expect((await up(a.token, { ...clipBody(CRC, id, 2), rev: undefined })).status).toBe(400)
        db.seed(`service_recordings/${SID[CRC]}`, { ...db.read(`service_recordings/${SID[CRC]}`)!, state: "recording" })
        expect((await up(a.token, clipBody(CRC, id, 2))).status).toBe(409)
    })
})

describe("POST /api/recorder/recut", () => {
    it.each(ORGS)("done on %s points the item at the new clip, clears the edit and leaves it held", async (org) => {
        const a = await paired([CRC, BL])
        const id = seedRecut(org, a.id)
        const object = await uploadRecut(a.token, org, id, 1)
        const r = await report(a.token, { recordingId: id, rev: 1, status: "done" })
        expect(r).toMatchObject({ status: 200, json: { ok: true, status: "done" } })
        const rec = db.read(`recordings/${id}`)!
        expect(rec.recut).toBeUndefined()
        expect(rec.status).toBe("held")
        expect(rec.editedBy).toBe("lead")
        expect(db.read(`recordings/${id}/private/media`)).toMatchObject({ orgId: org, object, size: 4000, ext: "mp3", durationSec: 295, sha256: SHA })
        expect(db.read(`recorders/${a.id}/recuts/${id}`)).toMatchObject({ status: "done" })
        const audit = [...db.docs.entries()].filter(([p]) => p.startsWith(`recorders/${a.id}/audit/`)).map(([, d]) => d)
        expect(audit).toEqual([expect.objectContaining({ orgId: org, item: "recut", itemId: id, by: "recorder", status: "done" })])
        // Nothing public, nothing deleted; a repeat changes nothing.
        expect(store.copies).toEqual([])
        expect(store.deleted).toEqual([])
        expect((await report(a.token, { recordingId: id, rev: 1, status: "done" })).json).toMatchObject({ status: "done", already: true })
        // A hidden item stays hidden.
        const id2 = seedRecut(org, a.id, { n: 2 })
        db.seed(`recordings/${id2}`, { ...db.read(`recordings/${id2}`)!, status: "hidden" })
        await uploadRecut(a.token, org, id2, 1)
        await report(a.token, { recordingId: id2, rev: 1, status: "done" })
        expect(db.read(`recordings/${id2}`)!.status).toBe("hidden")
    })

    it("refuses done without a completed upload", async () => {
        const a = await paired([CRC])
        const id = seedRecut(CRC, a.id)
        expect(await report(a.token, { recordingId: id, rev: 1, status: "done" })).toMatchObject({ status: 409, json: { error: "upload_missing" } })
        // Session started but never completed.
        await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", clipBody(CRC, id, 1), { bearer: a.token })
        expect((await report(a.token, { recordingId: id, rev: 1, status: "done" })).status).toBe(409)
        expect(db.read(`recordings/${id}`)!.recut).toMatchObject({ status: "pending", rev: 1 })
    })

    it("acknowledges a stale rev and changes nothing", async () => {
        const a = await paired([CRC])
        const id = seedRecut(CRC, a.id, { rev: 2 })
        const before = db.read(`recordings/${id}`)
        for (const status of ["done", "failed"]) {
            expect(await report(a.token, { recordingId: id, rev: 1, status })).toMatchObject({ status: 200, json: { stale: true, status: "open" } })
        }
        expect(db.read(`recordings/${id}`)).toEqual(before)
        expect(db.read(`recorders/${a.id}/recuts/${id}`)!.failures).toBeUndefined()
    })

    it("counts failures; the fifth marks it failed and the item says so, still held and pending", async () => {
        const a = await paired([BL])
        const id = seedRecut(BL, a.id)
        for (let i = 1; i <= 4; i++) {
            const r = await report(a.token, { recordingId: id, rev: 1, status: "failed", message: `source_not_on_disk Bearer crrec_secret.${"x".repeat(2000)}` })
            expect(r.json).toMatchObject({ status: "open" })
        }
        const open = db.read(`recorders/${a.id}/recuts/${id}`)!
        expect(open).toMatchObject({ status: "open", failures: 4 })
        expect((open.message as string).length).toBeLessThanOrEqual(500)
        expect(open.message).not.toContain("crrec_secret")
        // Just failed: not handed out again yet.
        expect((await heartbeat(a.token)).json.recuts).toEqual([])
        expect((await report(a.token, { recordingId: id, rev: 1, status: "failed" })).json).toMatchObject({ status: "failed" })
        expect(db.read(`recorders/${a.id}/recuts/${id}`)).toMatchObject({ status: "failed", failures: 5 })
        expect(db.read(`recordings/${id}`)).toMatchObject({ status: "held", recut: { status: "pending", rev: 1, failed: true } })
    })

    it("another recorder's token cannot see, upload for or complete a re-cut", async () => {
        const a = await paired([CRC, BL])
        const b = await paired([CRC, BL])
        const id = seedRecut(CRC, a.id)
        await uploadRecut(a.token, CRC, id, 1)
        expect(await report(b.token, { recordingId: id, rev: 1, status: "done" })).toMatchObject({ status: 404, json: { error: "not_found" } })
        expect((await report(b.token, { recordingId: id, rev: 1, status: "failed" })).status).toBe(404)
        expect(db.read(`recordings/${id}`)!.recut).toBeDefined()
    })

    it("a recorder of tenant A cannot complete tenant B's item, even with a matching id", async () => {
        const a = await paired([CRC])
        const b = await paired([BL])
        const id = seedRecut(BL, b.id)
        await uploadRecut(b.token, BL, id, 1)
        expect((await report(a.token, { recordingId: id, rev: 1, status: "done" })).status).toBe(404)
        // Even a request under A's own path naming tenant B is not A's to finish.
        db.seed(`recorders/${a.id}/recuts/${id}`, { ...db.read(`recorders/${b.id}/recuts/${id}`)!, recorderId: a.id })
        expect((await report(a.token, { recordingId: id, rev: 1, status: "done" })).status).toBe(404)
        expect((await report(a.token, { recordingId: id, rev: 1, status: "failed" })).status).toBe(404)
        expect(db.read(`recordings/${id}`)!.recut).toBeDefined()
        expect(db.read(`recorders/${b.id}/recuts/${id}`)!.status).toBe("open")
    })

    it("answers like the other device routes: 401 without a token, 404 with the feature off, 400 for a bad id or body", async () => {
        const a = await paired([CRC])
        const id = seedRecut(CRC, a.id)
        expect((await call(recutRoute(), "POST", "/api/recorder/recut", { recordingId: id, rev: 1, status: "done" })).status).toBe(401)
        expect((await report(a.token, { recordingId: "../x", rev: 1, status: "done" })).status).toBe(400)
        expect((await report(a.token, { recordingId: id, rev: 1, status: "done", tenant: BL })).status).toBe(400)
        expect((await report(a.token, { recordingId: id, rev: 0, status: "done" })).status).toBe(400)
        flags.off.add(CRC)
        expect((await report(a.token, { recordingId: id, rev: 1, status: "failed" })).status).toBe(404)
    })
})
