// @vitest-environment node
/**
 * release_processed_services: both tenants, strictly the caller's; F-05 (dry
 * run writes nothing, a real run needs force); with the rule off nothing is
 * published; with it on, crc copies only live items (and the mix) to the
 * public bucket and brotherslazaroff copies nothing. Firestore is the
 * in-memory fake; storage is mocked at its module.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import { PathFirestore } from "@/lib/service-recordings/__tests__/fake-firestore"

const h = vi.hoisted(() => ({
    db: null as unknown,
    roles: {} as Record<string, string>,
    flags: {} as Record<string, boolean>,
    ruleOn: new Set<string>(),
    copies: [] as Array<{ object: string; name: string }>,
    deletes: [] as string[],
}))

vi.mock("@/lib/firebase-admin", () => ({ initAdmin: () => true, getFirestore: () => h.db }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/org/access", () => ({ readTenantRole: async (_db: unknown, uid: string, org: string) => h.roles[`${org}:${uid}`] }))
vi.mock("@/lib/org/features", () => ({ hasFeature: async (org: string) => h.flags[org] === true }))
vi.mock("@/lib/org/config-code", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/org/config-code")>()
    return { ...real, releaseRuleOnFor: (org: string) => h.ruleOn.has(org) }
})
vi.mock("@/lib/service-recordings/storage", () => ({
    privateMediaBucket: () => "media-private",
    publicMediaBucket: () => "media-public",
    readObjectHead: async () => new Uint8Array([0x49, 0x44, 0x33, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    statObject: async () => null,
    copyToPublic: async (_from: string, object: string, _to: string, name: string) => {
        h.copies.push({ object, name })
    },
    deleteObject: async (_bucket: string, name: string) => {
        h.deletes.push(name)
    },
}))

import { releaseProcessedServicesTool } from "../release-processed"
import { retryReleasedOrphans } from "@/lib/service-recordings/release"
import { runRecorderWatch } from "@/lib/service-recordings/watch"

const CRC = "crc"
const BL = "brotherslazaroff"
const ORGS = [CRC, BL] as const
const tag = (org: string) => (org === CRC ? "c" : "b")
const sid = (org: string, n: number) => `srec-0000000000000000${tag(org)}00${n}`
let db: PathFirestore

function seedService(org: string, n: number, eventDate: string, state = "processed") {
    const id = sid(org, n)
    db.seed(`service_recordings/${id}`, {
        orgId: org,
        recorderId: "rcdr-00000000000000aa",
        state,
        visibility: org === CRC ? "public" : "members",
        eventDate,
        name: `Service ${n} ${org}`,
        mix: { object: `${org}/service/${id}/mix/mix.mp3`, size: 1, sha256: "m", crc32c: "y", ext: "mp3", storageClass: "STANDARD" },
    })
    const item = (i: number, over: Record<string, unknown>, media = true) => {
        const rid = `${id}-i00${i}`
        db.seed(`recordings/${rid}`, { orgId: org, serviceRecordingId: id, kind: "song", title: `Song ${i}`, featured: false, source: { startSec: i * 100, endSec: i * 100 + 50 }, ...over })
        if (media) db.seed(`recordings/${rid}/private/media`, { orgId: org, serviceRecordingId: id, object: `${org}/service/${id}/clip/clip-${i}.mp3`, size: 1, sha256: `s-${rid}`, crc32c: "y", ext: "mp3" })
    }
    item(1, { status: "live" })
    item(2, { status: "held" })
    item(3, { status: "hidden" })
    item(4, { status: "held", recut: { status: "pending", startSec: 400, endSec: 460, rev: 1, requestedAt: "2026-12-01T00:00:00.000Z" } })
    // Defensive: a live item whose re-cut is pending is still never published.
    item(5, { status: "live", recut: { status: "pending", startSec: 500, endSec: 560, rev: 1, requestedAt: "2026-12-01T00:00:00.000Z" } })
    item(6, { status: "live" }, false)
}

beforeEach(() => {
    db = new PathFirestore()
    h.db = db
    h.copies = []
    h.deletes = []
    h.ruleOn = new Set()
    h.flags = { [CRC]: true, [BL]: true }
    h.roles = {}
    for (const org of ORGS) {
        h.roles[`${org}:lead`] = "band_leader"
        h.roles[`${org}:mem`] = "musician"
        // Seeded out of date order: the tool lists oldest first.
        seedService(org, 2, "2026-11-08")
        seedService(org, 1, "2026-11-01")
        seedService(org, 3, "2026-11-15")
        seedService(org, 4, "2026-10-01", "released")
    }
})

const snapshot = () => JSON.stringify([...db.docs.entries()].sort(([a], [b]) => a.localeCompare(b)))
type Svc = { serviceRecordingId: string; visibility: string; mix: string; items: Record<string, number>; released?: boolean; reason?: string }
type Out = { ok: boolean; dryRun: boolean; applied: boolean; ruleOn: boolean; total: number; remaining: number; message?: string; released: number; notReached: number; services: Svc[] }
const run = async (org: string, args: Record<string, unknown>, uid = "lead") => (await releaseProcessedServicesTool(uid, args, org)) as unknown as Out
const isErr = (r: unknown) => (r as { ok?: boolean }).ok === false

describe("release_processed_services", () => {
    it.each(ORGS)("%s: a dry run lists only this tenant's processed services, oldest first, and writes nothing", async (org) => {
        const before = snapshot()
        const r = await run(org, {})
        expect(r).toMatchObject({ ok: true, dryRun: true, applied: false, ruleOn: false, total: 3, remaining: 0 })
        expect(typeof r.message).toBe("string")
        expect(r.services.map((s) => s.serviceRecordingId)).toEqual([sid(org, 1), sid(org, 2), sid(org, 3)])
        expect(r.services[0]).toMatchObject({
            visibility: org === CRC ? "public" : "members",
            mix: org === CRC ? "public" : "members",
            items: { live: 1, liveWithoutAudio: 1, held: 1, hidden: 1, pendingRecut: 2 },
        })
        expect(snapshot()).toBe(before)
        expect(h.copies).toEqual([])
    })

    it("a dry run with the rule on still writes nothing", async () => {
        h.ruleOn = new Set([CRC, BL])
        const before = snapshot()
        expect((await run(CRC, { dryRun: true })).ruleOn).toBe(true)
        expect(snapshot()).toBe(before)
        expect(h.copies).toEqual([])
    })

    it("limit bounds the batch and remaining counts the rest; a bad limit is refused", async () => {
        const r = await run(BL, { limit: 2 })
        expect(r.services.map((s) => s.serviceRecordingId)).toEqual([sid(BL, 1), sid(BL, 2)])
        expect(r).toMatchObject({ total: 3, remaining: 1 })
        for (const limit of [0, 51, 1.5]) expect(isErr(await run(BL, { limit }))).toBe(true)
    })

    it("refuses a non-leader, a caller from the other tenant, and the feature off", async () => {
        const before = snapshot()
        expect(isErr(await run(CRC, { dryRun: false, force: true }, "mem"))).toBe(true)
        h.roles = { [`${BL}:lead`]: "band_leader" }
        expect(isErr(await run(CRC, {}, "lead"))).toBe(true)
        h.roles[`${CRC}:lead`] = "admin"
        h.flags = { [BL]: true }
        expect(isErr(await run(CRC, {}))).toBe(true)
        expect(snapshot()).toBe(before)
    })

    it("a real run needs force", async () => {
        h.ruleOn = new Set([CRC])
        const before = snapshot()
        expect(isErr(await run(CRC, { dryRun: false }))).toBe(true)
        expect(snapshot()).toBe(before)
    })

    it.each(ORGS)("%s: with the rule off a real run publishes nothing and says so", async (org) => {
        const before = snapshot()
        const r = await run(org, { dryRun: false, force: true })
        expect(r).toMatchObject({ ok: true, dryRun: false, applied: false, ruleOn: false, released: 0 })
        expect(r.message).toBeTruthy()
        expect(snapshot()).toBe(before)
        expect(h.copies).toEqual([])
    })

    it("crc with the rule on: releases to the public, copying only live items with audio and the mix; brotherslazaroff untouched", async () => {
        h.ruleOn = new Set([CRC])
        const blBefore = JSON.stringify([...db.docs.entries()].filter(([p]) => p.includes(`${tag(BL)}00`)))
        const r = await run(CRC, { dryRun: false, force: true })
        expect(r).toMatchObject({ applied: true, released: 3, remaining: 0 })
        expect(r.services.every((s) => s.released === true)).toBe(true)
        for (const n of [1, 2, 3]) {
            const id = sid(CRC, n)
            expect(db.read(`service_recordings/${id}`)).toMatchObject({ state: "released", visibility: "public" })
            expect(typeof db.read(`service_recordings/${id}`)!.publicMix).toBe("string")
            expect(typeof db.read(`recordings/${id}-i001`)!.publicMedia).toBe("string")
            for (const i of [2, 3, 4, 5, 6]) expect(db.read(`recordings/${id}-i00${i}`)!.publicMedia, `${id}-i00${i}`).toBeUndefined()
        }
        const copied = h.copies.map((c) => c.object)
        expect(copied.every((o) => o.startsWith(`${CRC}/`))).toBe(true)
        expect(copied.filter((o) => o.includes("/clip/")).every((o) => o.endsWith("clip-1.mp3"))).toBe(true)
        expect(copied.filter((o) => o.includes("/mix/"))).toHaveLength(3)
        expect(JSON.stringify([...db.docs.entries()].filter(([p]) => p.includes(`${tag(BL)}00`)))).toBe(blBefore)
        // Nothing processed is left: a second run finds nothing.
        expect((await run(CRC, { dryRun: false, force: true })).total).toBe(0)
    })

    it("a real run that runs out of time stops starting services and counts the rest as remaining", async () => {
        h.ruleOn = new Set([CRC])
        const real = Date.now
        let calls = 0
        // The clock jumps a minute after the first service has been started.
        const spy = vi.spyOn(Date, "now").mockImplementation(() => real() + (calls++ >= 2 ? 60_000 : 0))
        try {
            const r = await run(CRC, { dryRun: false, force: true })
            expect(r.released).toBeGreaterThanOrEqual(1)
            expect(r.notReached).toBeGreaterThanOrEqual(1)
            expect(r.released + r.notReached).toBe(3)
            expect(r.remaining).toBe(r.notReached)
            expect(r.services.filter((x) => x.reason === "not_reached").every((x) => x.released === false)).toBe(true)
        } finally {
            spy.mockRestore()
        }
        expect((await run(CRC, { dryRun: false, force: true })).released).toBeGreaterThanOrEqual(1)
    })

    it("brotherslazaroff with the rule on: released to members, nothing copied to the public bucket; crc untouched", async () => {
        h.ruleOn = new Set([BL])
        const crcBefore = JSON.stringify([...db.docs.entries()].filter(([p]) => p.includes(`${tag(CRC)}00`)))
        const r = await run(BL, { dryRun: false, force: true, limit: 2 })
        expect(r).toMatchObject({ released: 2, remaining: 1 })
        for (const n of [1, 2]) {
            const svc = db.read(`service_recordings/${sid(BL, n)}`)!
            expect(svc).toMatchObject({ state: "released", visibility: "members" })
            expect(svc.publicMix).toBeUndefined()
            for (const i of [1, 2, 3, 4, 5, 6]) expect(db.read(`recordings/${sid(BL, n)}-i00${i}`)!.publicMedia).toBeUndefined()
        }
        expect(db.read(`service_recordings/${sid(BL, 3)}`)!.state).toBe("processed")
        expect(h.copies).toEqual([])
        expect(JSON.stringify([...db.docs.entries()].filter(([p]) => p.includes(`${tag(CRC)}00`)))).toBe(crcBefore)
    })
})

describe("the recorder-watch orphan pass", () => {
    const orphan = (n: number) => `${String(n).padStart(32, "0")}.mp3`
    const withOrphans = (org: string, n: number, names: string[]) => db.seed(`service_recordings/${sid(org, n)}/private/release`, { orgId: org, items: {}, orphans: names, runId: "r", updatedAt: "x" })

    it("retries only the given tenants' released services, bounded per run", async () => {
        for (let n = 5; n <= 9; n++) seedService(CRC, n, `2026-09-0${n}`, "released")
        for (const n of [4, 5, 6, 7, 8, 9]) withOrphans(CRC, n, [orphan(n), orphan(n + 100)])
        withOrphans(BL, 4, [orphan(999)])
        withOrphans(CRC, 1, [orphan(500)]) // processed, not released: left alone
        const r = await retryReleasedOrphans(db as never, [CRC], 4)
        expect(r.retried).toBe(4)
        expect(h.deletes).toHaveLength(8)
        expect(h.deletes).not.toContain(orphan(999))
        expect(h.deletes).not.toContain(orphan(500))
        expect(db.read(`service_recordings/${sid(BL, 4)}/private/release`)!.orphans).toEqual([orphan(999)])
        const emptied = [4, 5, 6, 7, 8, 9].filter((n) => (db.read(`service_recordings/${sid(CRC, n)}/private/release`)!.orphans as string[]).length === 0)
        expect(emptied).toHaveLength(4)
    })

    it("does not run with the feature off for every tenant", async () => {
        const orphans = vi.fn(async () => ({ retried: 0 }))
        const sweep = vi.fn(async () => ({ deletedRecords: 0, deletedObjects: 0, errors: [] }))
        const report = await runRecorderWatch({ db: db as never, now: Date.parse("2026-12-11T12:00:00Z"), tenantsOn: [], startsFor: async () => [], sweep: sweep as never, orphans })
        expect(orphans).not.toHaveBeenCalled()
        expect(report.orphans).toBeUndefined()
        const on = await runRecorderWatch({ db: db as never, now: Date.parse("2026-12-11T12:00:00Z"), tenantsOn: [BL], startsFor: async () => [], sweep: sweep as never, orphans })
        expect(orphans).toHaveBeenCalledWith([BL])
        expect(on.orphans).toEqual({ retried: 0 })
    })
})
