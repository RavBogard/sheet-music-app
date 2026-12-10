// @vitest-environment node
/**
 * Service recording: the resumable session is bound to the declared size and
 * may only create its object; and sweepAbandonedUploads removes uploads that
 * never finished (dry run by default).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

import { PathFirestore } from "./fake-firestore"

const gcs = vi.hoisted(() => ({
    resumable: [] as Array<{ object: string; opts: Record<string, unknown> }>,
    objects: new Map<string, { size: number; crc32c: string; generation: number }>(),
    deletes: [] as Array<{ object: string; opts: Record<string, unknown> }>,
    copies: [] as Array<{ object: string; opts: Record<string, unknown> }>,
}))

vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: () => true,
    getFirestore: () => {
        throw new Error("pass db")
    },
    getStorage: () => ({
        bucket: () => ({
            file: (object: string) => ({
                createResumableUpload: async (opts: Record<string, unknown>) => {
                    gcs.resumable.push({ object, opts })
                    return ["https://storage.example/session"]
                },
                exists: async () => [gcs.objects.has(object)],
                getMetadata: async () => {
                    const o = gcs.objects.get(object)!
                    return [{ size: String(o.size), crc32c: o.crc32c, generation: String(o.generation) }]
                },
                delete: async (opts: Record<string, unknown>) => {
                    gcs.deletes.push({ object, opts })
                    gcs.objects.delete(object)
                },
                copy: async (_to: unknown, opts: Record<string, unknown>) => {
                    gcs.copies.push({ object, opts })
                },
            }),
        }),
    }),
}))

import { startResumableUpload } from "@/lib/service-recordings/storage"
import { sweepAbandonedUploads } from "@/lib/service-recordings/sweep"

beforeEach(() => {
    gcs.resumable.length = 0
    gcs.objects.clear()
    gcs.deletes.length = 0
})

describe("startResumableUpload", () => {
    it("binds the session to the declared size and to creating the object only", async () => {
        await startResumableUpload({
            bucket: "media-private",
            object: "crc/service/srec-x/stem/ch01.wav",
            contentType: "audio/wav",
            storageClass: "COLDLINE",
            size: 123456,
            crc32c: "AAAAAA==",
            custom: { orgId: "crc" },
        })
        const { opts } = gcs.resumable[0]
        // The library turns metadata.contentLength into X-Upload-Content-Length.
        expect((opts.metadata as Record<string, unknown>).contentLength).toBe(123456)
        expect(opts.metadata).toMatchObject({ storageClass: "COLDLINE", crc32c: "AAAAAA==" })
        expect(opts.preconditionOpts).toEqual({ ifGenerationMatch: 0 })
    })
})

describe("sweepAbandonedUploads", () => {
    const NOW = Date.parse("2026-12-20T00:00:00.000Z")
    const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
    let db: PathFirestore

    function pending(id: string, createdAt: string, extra: Record<string, unknown> = {}) {
        db.seed(`service_recording_uploads/${id}`, {
            id,
            orgId: "crc",
            recorderId: "rcdr-1",
            serviceRecordingId: "srec-1",
            bucket: "media-private",
            object: `crc/service/srec-1/stem/${id}.wav`,
            createdAt,
            ...extra,
        })
    }

    beforeEach(() => {
        db = new PathFirestore().seed("service_recordings/srec-1", { orgId: "crc", uploadRecords: 4 })
        pending("old-with-bytes", daysAgo(9))
        pending("old-empty", daysAgo(10))
        pending("old-done", daysAgo(12), { completedAt: daysAgo(11) })
        pending("recent", daysAgo(2))
        gcs.objects.set("crc/service/srec-1/stem/old-with-bytes.wav", { size: 10, crc32c: "x", generation: 77 })
        gcs.objects.set("crc/service/srec-1/stem/old-done.wav", { size: 10, crc32c: "x", generation: 5 })
    })

    it("dry run by default: reports the unfinished old uploads and changes nothing", async () => {
        const r = await sweepAbandonedUploads({ db: db as never, now: NOW })
        expect(r.dryRun).toBe(true)
        expect(r.abandoned.map((a) => [a.id, a.objectPresent]).sort()).toEqual([
            ["old-empty", false],
            ["old-with-bytes", true],
        ])
        expect(r.deletedObjects + r.deletedRecords).toBe(0)
        expect(gcs.deletes).toEqual([])
        expect(db.read("service_recording_uploads/old-empty")).toBeTruthy()
    })

    it("a real run deletes the object (generation-pinned) and the record, and frees the slot", async () => {
        const r = await sweepAbandonedUploads({ db: db as never, now: NOW, dryRun: false })
        expect(r.deletedObjects).toBe(1)
        expect(r.deletedRecords).toBe(2)
        expect(gcs.deletes).toEqual([{ object: "crc/service/srec-1/stem/old-with-bytes.wav", opts: { ignoreNotFound: true, ifGenerationMatch: 77 } }])
        expect(db.read("service_recording_uploads/old-with-bytes")).toBeUndefined()
        expect(db.read("service_recording_uploads/old-empty")).toBeUndefined()
        // Finished and recent uploads are left alone.
        expect(db.read("service_recording_uploads/old-done")).toBeTruthy()
        expect(db.read("service_recording_uploads/recent")).toBeTruthy()
        expect(gcs.objects.has("crc/service/srec-1/stem/old-done.wav")).toBe(true)
        expect(db.read("service_recordings/srec-1")!.uploadRecords).toBe(2)
    })

    it("never deletes an object whose size and crc32c match its record: reports it complete_unacknowledged", async () => {
        pending("old-complete", daysAgo(9), { size: 10, crc32c: "ok==" })
        gcs.objects.set("crc/service/srec-1/stem/old-complete.wav", { size: 10, crc32c: "ok==", generation: 9 })
        // Same size, different crc32c: still abandoned.
        pending("old-mismatch", daysAgo(9), { size: 10, crc32c: "other==" })
        gcs.objects.set("crc/service/srec-1/stem/old-mismatch.wav", { size: 10, crc32c: "ok==", generation: 3 })
        const r = await sweepAbandonedUploads({ db: db as never, now: NOW, dryRun: false })
        expect(r.completeUnacknowledged).toEqual([expect.objectContaining({ id: "old-complete", state: "complete_unacknowledged", objectPresent: true })])
        expect(r.abandoned.map((a) => a.id)).not.toContain("old-complete")
        expect(r.abandoned.map((a) => a.id)).toContain("old-mismatch")
        expect(gcs.objects.has("crc/service/srec-1/stem/old-complete.wav")).toBe(true)
        expect(gcs.deletes.map((d) => d.object)).not.toContain("crc/service/srec-1/stem/old-complete.wav")
        expect(db.read("service_recording_uploads/old-complete")).toBeTruthy()
    })

    it("honours olderThanDays", async () => {
        const r = await sweepAbandonedUploads({ db: db as never, now: NOW, olderThanDays: 1 })
        expect(r.abandoned.map((a) => a.id).sort()).toEqual(["old-empty", "old-with-bytes", "recent"])
    })
})

describe("copyToPublic", () => {
    it("a public copy is cached for an hour, never a year or immutable (an unpublished copy must stop being served)", async () => {
        const { copyToPublic } = await import("@/lib/service-recordings/storage")
        await copyToPublic("media-private", "crc/service/srec-x/clip/a.mp3", "media-public", "0123456789abcdef.mp3", "audio/mpeg")
        const last = gcs.copies[gcs.copies.length - 1]
        expect(last.opts).toMatchObject({ contentType: "audio/mpeg", cacheControl: "public, max-age=3600" })
        expect(String(last.opts.cacheControl)).not.toMatch(/immutable|31536000/)
    })
})
