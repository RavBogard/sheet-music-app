// @vitest-environment node
/**
 * Service recording slice A1: the admin routes (/api/recorders…), pairing
 * (/api/recorder/pair) and the device routes (/api/recorder/…), end to end
 * over an in-memory Firestore and Storage. Real auth code runs: user sessions
 * go through api-auth (memberships in the fake db), device tokens through
 * device-auth.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

import { PathFirestore } from "./fake-firestore"

let db = new PathFirestore()
const sessions = vi.hoisted(() => new Map<string, { uid: string; email?: string }>())
const flags = vi.hoisted(() => ({ off: new Set<string>(), ipLimited: false, keys: [] as string[], limitedKeys: new Set<string>() }))
const store = vi.hoisted(() => ({
    objects: new Map<string, { size: number; crc32c: string | null; generation: string }>(),
    sessions: [] as Array<Record<string, unknown>>,
    deleted: [] as string[],
    failWith: null as null | { code: number },
}))

vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: () => true,
    getFirestore: () => db,
    verifyIdToken: async (t: string) => {
        const s = sessions.get(t)
        return s ? { uid: s.uid, email: s.email } : null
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
            if (!c) return null
            return { ...c, features: { ...c.features, serviceRecordings: !flags.off.has(orgId) } }
        },
        orgConfigSource: () => "code",
    }
})
vi.mock("@/lib/rate-limit", () => ({
    checkRateLimit: async (_req: unknown, tier: string) => {
        flags.keys.push(`ip:${tier}`)
        return flags.ipLimited ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429 }) : null
    },
    checkUserRateLimit: async (key: string, tier: string) => {
        flags.keys.push(`${tier}:${key}`)
        return flags.limitedKeys.has(`${tier}:${key}`) ? { error: "limited", retryAfterSec: 60 } : null
    },
}))
vi.mock("@/lib/service-recordings/storage", () => ({
    privateMediaBucket: () => process.env.SERVICE_MEDIA_PRIVATE_BUCKET || null,
    publicMediaBucket: () => process.env.SERVICE_MEDIA_PUBLIC_BUCKET || null,
    startResumableUpload: async (init: Record<string, unknown>) => {
        if (store.failWith) throw Object.assign(new Error("gcs"), store.failWith)
        store.sessions.push(init)
        return `https://storage.example/upload?upload_id=${store.sessions.length}`
    },
    statObject: async (_bucket: string, object: string) => store.objects.get(object) ?? null,
    deleteObject: async (_bucket: string, object: string) => {
        store.deleted.push(object)
        store.objects.delete(object)
    },
}))

const CRC = "crc"
const BL = "brotherslazaroff"

type Who = { token?: string; org?: string; bearer?: string }
function req(method: string, path: string, body?: unknown, who: Who = {}) {
    const headers: Record<string, string> = { "content-type": "application/json", "x-org-id": who.org ?? CRC }
    if (who.token) headers.authorization = `Bearer ${who.token}`
    if (who.bearer) headers.authorization = `Bearer ${who.bearer}`
    return new NextRequest(`https://centralreform.live${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {}),
    })
}
async function call(route: Promise<{ [k: string]: unknown }>, method: string, path: string, body?: unknown, who: Who = {}, params?: Record<string, string>) {
    const mod = (await route) as Record<string, (r: NextRequest, c?: unknown) => Promise<Response>>
    const res = await mod[method](req(method, path, body, who), params ? { params: Promise.resolve(params) } : undefined)
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
        json = JSON.parse(text)
    } catch {
        /* not json */
    }
    return { status: res.status, json }
}

const recordersRoute = () => import("@/app/api/recorders/route")
const pairingCodeRoute = () => import("@/app/api/recorders/[id]/pairing-code/route")
const revokeRoute = () => import("@/app/api/recorders/[id]/revoke/route")
const pairRoute = () => import("@/app/api/recorder/pair/route")
const heartbeatRoute = () => import("@/app/api/recorder/heartbeat/route")
const configRoute = () => import("@/app/api/recorder/config/route")
const sessionRoute = () => import("@/app/api/recorder/session/route")
const uploadSessionRoute = () => import("@/app/api/recorder/upload-session/route")
const uploadCompleteRoute = () => import("@/app/api/recorder/upload-complete/route")

/** A signed-in person with these tenant roles. */
function person(uid: string, roles: Record<string, string>): string {
    for (const [org, role] of Object.entries(roles)) db.seed(`memberships/${org}__${uid}`, { uid, tenantId: org, role })
    db.seed(`users/${uid}`, { uid })
    const token = `idtoken-${uid}`
    sessions.set(token, { uid })
    return token
}

let bothAdmin: string
let crcAdmin: string
let crcLeader: string

beforeEach(() => {
    db = new PathFirestore()
    sessions.clear()
    flags.off.clear()
    flags.ipLimited = false
    flags.keys.length = 0
    flags.limitedKeys.clear()
    store.objects.clear()
    store.sessions.length = 0
    store.deleted.length = 0
    store.failWith = null
    process.env.SERVICE_MEDIA_PRIVATE_BUCKET = "media-private"
    bothAdmin = person("both-admin", { [CRC]: "admin", [BL]: "admin" })
    crcAdmin = person("crc-admin", { [CRC]: "admin", [BL]: "band_leader" })
    crcLeader = person("crc-leader", { [CRC]: "band_leader" })
    db.seed("setlists/sl-crc", { orgId: CRC, name: "Friday" })
    db.seed("setlists/sl-bl", { orgId: BL, name: "Gig" })
})

async function createRecorder(tenants = [CRC, BL], token = bothAdmin) {
    return call(recordersRoute(), "POST", "/api/recorders", { name: "Booth", site: "Sanctuary", tenants }, { token })
}
async function pair(code: unknown) {
    return call(pairRoute(), "POST", "/api/recorder/pair", { code })
}
/** A paired, active recorder for both tenants; returns its id and device token. */
async function paired(tenants = [CRC, BL]) {
    const made = await createRecorder(tenants)
    expect(made.status).toBe(201)
    const p = await pair(made.json.pairingCode)
    expect(p.status).toBe(200)
    return { id: made.json.recorderId as string, token: p.json.token as string }
}
const CHANNELS = [
    { number: 1, name: "Vox Daniel", kept: true },
    { number: 2, name: "Guitar", kept: true },
]
async function startSession(token: string, extra: Record<string, unknown> = {}) {
    return call(sessionRoute(), "POST", "/api/recorder/session", {
        action: "start",
        tenant: CRC,
        eventDate: "2026-12-11",
        name: "Friday evening",
        startedAt: "2026-12-12T00:30:00.000Z",
        channels: CHANNELS,
        ...extra,
    }, { bearer: token })
}
const SHA = "a".repeat(64)
const CRC32C = "AAAAAA=="
function stemBody(srid: string, extra: Record<string, unknown> = {}) {
    return { tenant: CRC, serviceRecordingId: srid, kind: "stem", channel: 1, ext: "wav", size: 1000, sha256: SHA, crc32c: CRC32C, ...extra }
}

describe("POST /api/recorders (create + pairing code)", () => {
    it("creates a pending recorder with no secret on the readable doc, and a 15-minute code", async () => {
        const before = Date.now()
        const { status, json } = await createRecorder()
        expect(status).toBe(201)
        const id = json.recorderId as string
        expect(id).toMatch(/^rcdr-[a-f0-9]{16}$/)
        expect(json.pairingCode).toMatch(/^([A-Z2-9]{5}-){3}[A-Z2-9]{5}$/)
        expect(json.expiresAt as number).toBeGreaterThanOrEqual(before + 15 * 60_000 - 1000)
        expect(json.expiresAt as number).toBeLessThanOrEqual(Date.now() + 15 * 60_000)
        const doc = db.read(`recorders/${id}`)!
        expect(doc).toMatchObject({ status: "pending", tenants: [CRC, BL], createdBy: "both-admin" })
        expect(JSON.stringify(doc)).not.toMatch(/tokenHash|pairingCode/)
        expect(db.read(`recorders/${id}/private/auth`)).toMatchObject({ tokenHash: null, pairGeneration: 1 })
        // The code itself is stored nowhere, only its hash.
        expect(JSON.stringify([...db.docs.values()])).not.toContain(json.pairingCode as string)
    })

    it("refuses a caller who is admin here but only band leader in another listed tenant", async () => {
        const { status, json } = await createRecorder([CRC, BL], crcAdmin)
        expect(status).toBe(403)
        expect(json).toMatchObject({ error: "forbidden_tenant", tenant: BL })
    })

    it("refuses a band leader of the host tenant", async () => {
        const { status } = await createRecorder([CRC], crcLeader)
        expect(status).toBe(403)
    })

    it("answers 404 when the feature is off for a listed tenant", async () => {
        flags.off.add(BL)
        const { status, json } = await createRecorder()
        expect(status).toBe(404)
        expect(json.error).toBe("feature_off")
    })

    it("refuses a device token in place of a user session", async () => {
        const { token } = await paired()
        const { status } = await call(recordersRoute(), "POST", "/api/recorders", { name: "X", site: "Y", tenants: [CRC] }, { bearer: token })
        expect([401, 403]).toContain(status)
    })
})

describe("POST /api/recorder/pair", () => {
    it("redeems the code once, stores only the token's hash and activates the recorder", async () => {
        const made = await createRecorder()
        const { status, json } = await pair((made.json.pairingCode as string).toLowerCase())
        expect(status).toBe(200)
        const token = json.token as string
        expect(token).toMatch(/^crrec_rcdr-[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/)
        const auth = db.read(`recorders/${made.json.recorderId}/private/auth`)!
        expect(auth.tokenHash).toMatch(/^[a-f0-9]{64}$/)
        expect(JSON.stringify([...db.docs.values()])).not.toContain(token)
        expect(db.read(`recorders/${made.json.recorderId}`)!.status).toBe("active")
        expect(flags.keys).toContain("ip:recorderPair")
        expect(flags.keys.some((k) => k.startsWith("recorderPair:pair:") && k.endsWith((made.json.pairingCode as string).slice(0, 5)))).toBe(true)

        const again = await pair(made.json.pairingCode)
        expect(again.status).toBe(410)
        expect(again.json.error).toBe("code_used")
    })

    it("refuses an expired code", async () => {
        const made = await createRecorder()
        vi.useFakeTimers({ now: Date.now() + 15 * 60_000 + 1000, toFake: ["Date"] })
        try {
            const { status, json } = await pair(made.json.pairingCode)
            expect(status).toBe(410)
            expect(json.error).toBe("code_expired")
        } finally {
            vi.useRealTimers()
        }
        expect(db.read(`recorders/${made.json.recorderId}`)!.status).toBe("pending")
    })

    it("refuses a malformed code and an unknown one", async () => {
        expect((await pair("../../etc")).status).toBe(400)
        expect((await pair("ABCDE-FGHJK-LMNPQ-RSTUV")).json.error).toBe("invalid_code")
    })

    it("is rate limited per IP", async () => {
        flags.ipLimited = true
        expect((await pair("ABCDE-FGHJK-LMNPQ-RSTUV")).status).toBe(429)
    })

    it("a new pairing code voids the old code and the old token", async () => {
        const { id, token } = await paired()
        const re = await call(pairingCodeRoute(), "POST", `/api/recorders/${id}/pairing-code`, undefined, { token: bothAdmin }, { id })
        expect(re.status).toBe(201)
        // The old token no longer works.
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })).status).toBe(401)
        // A second new code voids the first new one.
        const re2 = await call(pairingCodeRoute(), "POST", `/api/recorders/${id}/pairing-code`, undefined, { token: bothAdmin }, { id })
        expect((await pair(re.json.pairingCode)).json.error).toBe("invalid_code")
        const ok = await pair(re2.json.pairingCode)
        expect(ok.status).toBe(200)
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: ok.json.token as string })).status).toBe(200)
    })
})

describe("device auth", () => {
    it("refuses a forged token", async () => {
        const { id } = await paired()
        const forged = `crrec_${id}.${"A".repeat(43)}`
        const r = await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: forged })
        expect(r.status).toBe(401)
        expect(r.json.error).toBe("invalid_token")
    })

    it("refuses a pending recorder (no token yet) and a user session", async () => {
        const made = await createRecorder()
        const fake = `crrec_${made.json.recorderId}.${"B".repeat(43)}`
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: fake })).status).toBe(401)
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { token: bothAdmin })).status).toBe(401)
    })

    it("refuses a revoked recorder on every device route", async () => {
        const { id, token } = await paired()
        const rv = await call(revokeRoute(), "POST", `/api/recorders/${id}/revoke`, undefined, { token: crcAdmin }, { id })
        expect(rv.status).toBe(200)
        expect(db.read(`recorders/${id}`)!.status).toBe("revoked")
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })).status).toBe(401)
        expect((await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", {}, { bearer: token })).status).toBe(401)
        expect((await startSession(token)).status).toBe(401)
    })

    it("revoke needs admin of at least one of the recorder's tenants", async () => {
        const { id } = await paired([BL])
        const blLeaderOnly = person("bl-only-leader", { [CRC]: "admin", [BL]: "band_leader" })
        const rv = await call(revokeRoute(), "POST", `/api/recorders/${id}/revoke`, undefined, { token: blLeaderOnly }, { id })
        expect(rv.status).toBe(403)
    })
})

describe("GET /api/recorder/config and POST heartbeat", () => {
    it("lists each tenant's today.json and empty request and action lists", async () => {
        const { token } = await paired()
        const r = await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })
        expect(r.status).toBe(200)
        expect(r.json).toMatchObject({
            name: "Booth",
            site: "Sanctuary",
            tenants: [
                { tenant: CRC, todayUrl: "https://centralreform.live/today.json" },
                { tenant: BL, todayUrl: "https://brotherslazaroff.live/today.json" },
            ],
            requests: [],
            actions: [],
        })
    })

    it("drops a tenant whose feature is off, and 404s when all are off", async () => {
        const { token } = await paired()
        flags.off.add(BL)
        const r = await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })
        expect((r.json.tenants as unknown[]).length).toBe(1)
        flags.off.add(CRC)
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })).status).toBe(404)
    })

    it("stores the status fields and refuses oversize bodies and long strings", async () => {
        const { id, token } = await paired()
        const ok = await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", {
            agentVersion: "1.0.0",
            state: "idle",
            freeDiskBytes: 5e11,
            uploadQueue: { count: 2, bytes: 1000 },
            selfCheck: { ok: true, items: [{ name: "interface", ok: true }] },
        }, { bearer: token })
        expect(ok.status).toBe(200)
        expect(db.read(`recorders/${id}`)).toMatchObject({ agentVersion: "1.0.0", state: "idle", freeDiskBytes: 5e11, uploadQueue: { count: 2, bytes: 1000 }, lastSelfCheck: { ok: true } })
        expect(db.read(`recorders/${id}`)!.lastHeartbeatAt).toBeTruthy()
        expect((await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", { state: "x".repeat(65) }, { bearer: token })).status).toBe(400)
        expect((await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", { tokenHash: "x" }, { bearer: token })).status).toBe(400)
        const big = JSON.stringify({ selfCheck: { ok: true, items: [] }, pad: "y".repeat(20_000) })
        expect((await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", big, { bearer: token })).status).toBe(413)
    })
})

describe("POST /api/recorder/session", () => {
    it("starts a session for a listed tenant with server-set visibility", async () => {
        const { id, token } = await paired()
        const r = await startSession(token, { setlistId: "sl-crc", visibility: undefined })
        expect(r.status).toBe(201)
        const doc = db.read(`service_recordings/${r.json.serviceRecordingId}`)!
        expect(doc).toMatchObject({ orgId: CRC, recorderId: id, setlistId: "sl-crc", state: "recording", visibility: "public", channels: CHANNELS })
        const bl = await startSession(token, { tenant: BL, setlistId: "sl-bl" })
        expect(db.read(`service_recordings/${bl.json.serviceRecordingId}`)!.visibility).toBe("members")
    })

    it("refuses a body that tries to set visibility", async () => {
        const { token } = await paired()
        expect((await startSession(token, { visibility: "public" })).status).toBe(400)
    })

    it("refuses a tenant not in the recorder's list", async () => {
        const { token } = await paired([CRC])
        const r = await startSession(token, { tenant: BL })
        expect(r.status).toBe(403)
        expect(r.json.error).toBe("tenant_not_allowed")
    })

    it("refuses a setlist from the other tenant", async () => {
        const { token } = await paired()
        const r = await startSession(token, { setlistId: "sl-bl" })
        expect(r.status).toBe(404)
        expect(r.json.error).toBe("setlist_not_found")
    })

    it("a retried start with the same sessionKey returns the same session", async () => {
        const { token } = await paired()
        const a = await startSession(token, { sessionKey: "take-1" })
        const b = await startSession(token, { sessionKey: "take-1" })
        expect(b.status).toBe(200)
        expect(b.json.serviceRecordingId).toBe(a.json.serviceRecordingId)
    })

    it("updates its own session, and refuses another recorder's", async () => {
        const one = await paired()
        const two = await paired()
        const s = await startSession(one.token)
        const srid = s.json.serviceRecordingId as string
        const other = await call(sessionRoute(), "POST", "/api/recorder/session", { action: "update", tenant: CRC, serviceRecordingId: srid, state: "failed", failReason: "no" }, { bearer: two.token })
        expect(other.status).toBe(404)
        expect(db.read(`service_recordings/${srid}`)!.state).toBe("recording")
        const mine = await call(sessionRoute(), "POST", "/api/recorder/session", { action: "update", tenant: CRC, serviceRecordingId: srid, state: "uploaded", endedAt: "2026-12-12T02:00:00Z" }, { bearer: one.token })
        expect(mine.status).toBe(200)
        expect(db.read(`service_recordings/${srid}`)).toMatchObject({ state: "uploaded", endedAt: "2026-12-12T02:00:00.000Z" })
        const noReason = await call(sessionRoute(), "POST", "/api/recorder/session", { action: "update", tenant: CRC, serviceRecordingId: srid, state: "failed" }, { bearer: one.token })
        expect(noReason.status).toBe(400)
    })
})

describe("uploads", () => {
    async function session() {
        const p = await paired()
        const s = await startSession(p.token)
        return { ...p, srid: s.json.serviceRecordingId as string }
    }

    it("starts a COLDLINE resumable session at a server-built path and returns only its URI", async () => {
        const { token, srid } = await session()
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        expect(r.status).toBe(200)
        expect(Object.keys(r.json)).toEqual(["sessionUri"])
        expect(store.sessions[0]).toMatchObject({
            bucket: "media-private",
            object: `crc/service/${srid}/stem/ch01.wav`,
            storageClass: "COLDLINE",
            size: 1000,
            crc32c: CRC32C,
            contentType: "audio/wav",
        })
        const mix = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { kind: "mix", channel: undefined, ext: "mp3" }), { bearer: token })
        expect(mix.status).toBe(200)
        expect(store.sessions[1]).toMatchObject({ object: `crc/service/${srid}/mix/mix.mp3`, storageClass: "STANDARD" })
    })

    it("refuses an object that already exists", async () => {
        const { token, srid } = await session()
        store.objects.set(`crc/service/${srid}/stem/ch01.wav`, { size: 1000, crc32c: CRC32C, generation: "1" })
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        expect(r.status).toBe(409)
        expect(r.json.error).toBe("already_exists")
        expect(store.sessions).toHaveLength(0)
    })

    it("maps a GCS precondition failure to already_exists", async () => {
        const { token, srid } = await session()
        store.failWith = { code: 412 }
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        expect(r.status).toBe(409)
    })

    it("refuses path traversal in ext, kind and ids", async () => {
        const { token, srid } = await session()
        for (const bad of [
            stemBody(srid, { ext: "../x" }),
            stemBody(srid, { ext: "wav/../../crc" }),
            stemBody(srid, { kind: "../stem" }),
            stemBody("../../brotherslazaroff/service/x"),
            stemBody(srid, { tenant: "../crc" }),
            stemBody(srid, { object: "crc/other.wav" }),
        ]) {
            const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", bad, { bearer: token })
            expect([400, 403]).toContain(r.status)
        }
        // An allowed-looking but disallowed extension for the kind.
        const exe = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { ext: "exe" }), { bearer: token })
        expect(exe.json.error).toBe("bad_ext")
        expect(store.sessions).toHaveLength(0)
    })

    it("refuses an oversize file", async () => {
        const { token, srid } = await session()
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { size: 4 * 1024 ** 3 + 1 }), { bearer: token })
        expect(r.status).toBe(413)
        const chapters = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { kind: "chapters", channel: undefined, ext: "json", size: 2 * 1024 ** 2 }), { bearer: token })
        expect(chapters.status).toBe(413)
    })

    it("refuses another recorder's session and a tenant mismatch", async () => {
        const { srid } = await session()
        const other = await paired()
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: other.token })).status).toBe(404)
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { tenant: BL }), { bearer: other.token })).status).toBe(404)
    })

    it("answers 503 when the private bucket is not configured", async () => {
        const { token, srid } = await session()
        delete process.env.SERVICE_MEDIA_PRIVATE_BUCKET
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        expect(r.status).toBe(503)
        expect(r.json.error).toBe("storage_not_configured")
    })

    it("completes a stem: writes the stem doc and counts", async () => {
        const { token, srid } = await session()
        await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        const object = `crc/service/${srid}/stem/ch01.wav`
        store.objects.set(object, { size: 1000, crc32c: CRC32C, generation: "7" })
        const target = { tenant: CRC, serviceRecordingId: srid, kind: "stem", channel: 1, ext: "wav" }
        const r = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: token })
        expect(r.status).toBe(200)
        expect(db.read(`service_recordings/${srid}/stems/ch01`)).toMatchObject({ orgId: CRC, channel: 1, name: "Vox Daniel", object, size: 1000, storageClass: "COLDLINE" })
        expect(db.read(`service_recordings/${srid}`)!.counts).toEqual({ stems: 1, bytes: 1000 })
        // Repeat: same answer, nothing new.
        const again = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: token })
        expect(again.json.already).toBe(true)
        expect(db.read(`service_recordings/${srid}`)!.counts).toEqual({ stems: 1, bytes: 1000 })
        // And the stem can't be uploaded again.
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { ext: "flac" }), { bearer: token })).status).toBe(409)
    })

    it("a wrong size or crc deletes the object and reports failure", async () => {
        const { token, srid } = await session()
        const target = { tenant: CRC, serviceRecordingId: srid, kind: "stem", channel: 1, ext: "wav" }
        const object = `crc/service/${srid}/stem/ch01.wav`
        for (const landed of [{ size: 999, crc32c: CRC32C }, { size: 1000, crc32c: "BBBBBB==" }]) {
            await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
            store.objects.set(object, { ...landed, generation: "3" })
            const r = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: token })
            expect(r.status).toBe(422)
            expect(r.json.error).toBe("upload_mismatch")
            expect(store.deleted).toContain(object)
            expect(store.objects.has(object)).toBe(false)
            expect(db.read(`service_recordings/${srid}/stems/ch01`)).toBeUndefined()
        }
    })

    it("attaches a mix to the service record", async () => {
        const { token, srid } = await session()
        const body = stemBody(srid, { kind: "mix", channel: undefined, ext: "flac", size: 5000 })
        await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", body, { bearer: token })
        store.objects.set(`crc/service/${srid}/mix/mix.flac`, { size: 5000, crc32c: CRC32C, generation: "1" })
        const r = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", { tenant: CRC, serviceRecordingId: srid, kind: "mix", ext: "flac" }, { bearer: token })
        expect(r.status).toBe(200)
        expect(db.read(`service_recordings/${srid}`)!.mix).toMatchObject({ object: `crc/service/${srid}/mix/mix.flac`, size: 5000 })
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { kind: "mix", channel: undefined, ext: "mp3" }), { bearer: token })).status).toBe(409)
    })

    it("refuses to complete another recorder's upload", async () => {
        const { token, srid } = await session()
        await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: token })
        store.objects.set(`crc/service/${srid}/stem/ch01.wav`, { size: 1000, crc32c: CRC32C, generation: "1" })
        const other = await paired()
        const r = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", { tenant: CRC, serviceRecordingId: srid, kind: "stem", channel: 1, ext: "wav" }, { bearer: other.token })
        expect(r.status).toBe(404)
    })
})

describe("caps (security review round)", () => {
    async function session(p: { token: string }) {
        const s = await startSession(p.token)
        return s.json.serviceRecordingId as string
    }
    const close = (token: string, srid: string) =>
        call(sessionRoute(), "POST", "/api/recorder/session", { action: "update", tenant: CRC, serviceRecordingId: srid, state: "uploaded" }, { bearer: token })

    it("heartbeat has its own per-recorder limit", async () => {
        const { id, token } = await paired()
        expect((await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", {}, { bearer: token })).status).toBe(200)
        expect(flags.keys).toContain(`recorderHeartbeat:heartbeat:${id}`)
        flags.limitedKeys.add(`recorderHeartbeat:heartbeat:${id}`)
        const r = await call(heartbeatRoute(), "POST", "/api/recorder/heartbeat", {}, { bearer: token })
        expect(r.status).toBe(429)
        // Other device routes are not held back by the heartbeat limit.
        expect((await call(configRoute(), "GET", "/api/recorder/config", undefined, { bearer: token })).status).toBe(200)
    })

    it("at most 3 sessions recording at once per recorder", async () => {
        const p = await paired()
        const ids = [await session(p), await session(p), await session(p)]
        const fourth = await startSession(p.token)
        expect(fourth.status).toBe(429)
        expect(fourth.json.error).toBe("too_many_open_sessions")
        await close(p.token, ids[0])
        expect((await startSession(p.token)).status).toBe(201)
        // Another recorder is not affected.
        expect((await startSession((await paired()).token)).status).toBe(201)
    })

    it("at most 20 starts per recorder in 24 hours; a retried start does not count", async () => {
        const p = await paired()
        for (let i = 0; i < 20; i++) {
            const s = await startSession(p.token, { sessionKey: `k${i}` })
            expect(s.status).toBe(201)
            if (i === 0) expect((await startSession(p.token, { sessionKey: "k0" })).status).toBe(200)
            await close(p.token, s.json.serviceRecordingId as string)
        }
        const over = await startSession(p.token)
        expect(over.status).toBe(429)
        expect(over.json.error).toBe("too_many_starts")
        // Starts older than a day fall out of the window.
        vi.useFakeTimers({ now: Date.now() + 24 * 60 * 60 * 1000 + 1000, toFake: ["Date"] })
        try {
            expect((await startSession(p.token)).status).toBe(201)
        } finally {
            vi.useRealTimers()
        }
    })

    it("one slot, one extension: flac after a pending wav is refused", async () => {
        const p = await paired()
        const srid = await session(p)
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: p.token })).status).toBe(200)
        const flac = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid, { ext: "flac" }), { bearer: p.token })
        expect(flac.status).toBe(409)
        expect(flac.json.error).toBe("slot_taken")
        // The same extension again (lost URI) is still allowed, and does not count twice.
        expect((await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: p.token })).status).toBe(200)
        expect(db.read(`service_recordings/${srid}`)!.uploadRecords).toBe(1)
    })

    it("at most 4,000 upload records per session", async () => {
        const p = await paired()
        const srid = await session(p)
        db.seed(`service_recordings/${srid}`, { ...db.read(`service_recordings/${srid}`)!, uploadRecords: 4000 })
        const r = await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: p.token })
        expect(r.status).toBe(429)
        expect(r.json.error).toBe("too_many_uploads")
        expect(store.sessions).toHaveLength(0)
    })

    it("upload-complete refuses a session that failed or vanished since the upload began, and attaches nothing", async () => {
        const p = await paired()
        const srid = await session(p)
        await call(uploadSessionRoute(), "POST", "/api/recorder/upload-session", stemBody(srid), { bearer: p.token })
        store.objects.set(`crc/service/${srid}/stem/ch01.wav`, { size: 1000, crc32c: CRC32C, generation: "1" })
        const target = { tenant: CRC, serviceRecordingId: srid, kind: "stem", channel: 1, ext: "wav" }
        db.seed(`service_recordings/${srid}`, { ...db.read(`service_recordings/${srid}`)!, state: "failed", failReason: "x" })
        const locked = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: p.token })
        expect(locked.status).toBe(409)
        expect(locked.json.error).toBe("state_locked")
        db.seed(`service_recordings/${srid}`, { ...db.read(`service_recordings/${srid}`)!, state: "released" })
        expect((await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: p.token })).status).toBe(409)
        expect(db.read(`service_recordings/${srid}/stems/ch01`)).toBeUndefined()
        expect(db.read(`service_recordings/${srid}`)!.counts).toEqual({ stems: 0, bytes: 0 })
        db.docs.delete(`service_recordings/${srid}`)
        const gone = await call(uploadCompleteRoute(), "POST", "/api/recorder/upload-complete", target, { bearer: p.token })
        expect(gone.status).toBe(404)
    })
})
