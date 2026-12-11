import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import {
    authenticateRecorder,
    deviceError,
    deviceJson,
    readCappedJson,
    requireRecorderTenant,
} from "@/lib/service-recordings/device-auth"
import { objectPath, targetName, targetProblem } from "@/lib/service-recordings/media"
import { deleteObject, privateMediaBucket, statObject } from "@/lib/service-recordings/storage"
import { PENDING_UPLOADS, SERVICE_RECORDINGS, nowIso, stemRef } from "@/lib/service-recordings/store"
import { RECUT_UPLOAD_STATES, TargetFields, UPLOADABLE_STATES, pendingUploadId } from "@/lib/service-recordings/upload"
import type {
    PendingServiceUpload,
    ServiceMediaObject,
    ServiceRecording,
    ServiceRecordingStem,
} from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 2 * 1024
const Body = z.object(TargetFields).strict()

/**
 * POST /api/recorder/upload-complete {tenant, serviceRecordingId, kind, channel?, part?, ext}
 *
 * Reads the stored object's metadata and checks its size and CRC32C against
 * the pending record. On a match it writes the stem doc (stems) or attaches
 * the object to the service record (mix, master, clips, peaks, chapters). On
 * a mismatch it deletes the object and the pending record and answers 422, so
 * the recorder can start that upload again. A repeat after success answers
 * the same result and writes nothing.
 *
 * A re-cut clip (slice E) names the same `recordingId` and `rev` it was
 * started with; it is taken while the service is processed or released and
 * is only recorded here (an extra). /api/recorder/recut points the item at it.
 */
export async function POST(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed

    const read = await readCappedJson(req, MAX_BODY)
    if (read instanceof Response) return read
    const parsed = Body.safeParse(read.data)
    if (!parsed.success) return deviceError("invalid_body", 400)
    const b = parsed.data

    const refused = await requireRecorderTenant(recorder, b.tenant)
    if (refused) return refused
    const isRecut = b.recordingId !== undefined || b.rev !== undefined
    if (isRecut && (b.recordingId === undefined || b.rev === undefined || b.kind !== "clip")) return deviceError("invalid_body", 400)
    const target = { kind: b.kind, channel: b.channel, part: b.part, ext: b.ext, ...(isRecut ? { rev: b.rev } : {}) }
    const problem = targetProblem(target)
    if (problem) return deviceError(problem, 400)
    if (!privateMediaBucket()) return deviceError("storage_not_configured", 503)

    const db = getFirestore()
    const sessionRef = db.collection(SERVICE_RECORDINGS).doc(b.serviceRecordingId)
    const sessionSnap = await sessionRef.get()
    const session = sessionSnap.exists ? (sessionSnap.data() as ServiceRecording) : null
    if (!session || session.recorderId !== recorder.id || session.orgId !== b.tenant) return deviceError("not_found", 404)

    const object = objectPath(session.orgId, b.serviceRecordingId, target)
    const pendingRef = db.collection(PENDING_UPLOADS).doc(pendingUploadId(b.serviceRecordingId, target))
    const pendingSnap = await pendingRef.get()
    const pending = pendingSnap.exists ? (pendingSnap.data() as PendingServiceUpload) : null
    // The pending record must be this recorder's, for this tenant, for exactly this object.
    if (!pending || pending.recorderId !== recorder.id || pending.orgId !== b.tenant || pending.object !== object || (isRecut && (pending.recordingId !== b.recordingId || pending.rev !== b.rev))) {
        return deviceError("not_found", 404)
    }
    if (pending.completedAt) return deviceJson({ ok: true, kind: b.kind, object, already: true })

    const stored = await statObject(pending.bucket, object)
    if (!stored) return deviceError("upload_missing", 409)
    if (stored.size !== pending.size || stored.crc32c !== pending.crc32c) {
        logger.warn("[recorder] upload mismatch", {
            object,
            want: { size: pending.size, crc32c: pending.crc32c },
            got: { size: stored.size, crc32c: stored.crc32c },
        })
        await deleteObject(pending.bucket, object, stored.generation)
        await pendingRef.delete()
        return deviceError("upload_mismatch", 422)
    }

    const media: ServiceMediaObject = {
        object,
        size: pending.size,
        sha256: pending.sha256,
        crc32c: pending.crc32c,
        ext: pending.ext,
        storageClass: pending.storageClass,
        ...(pending.channel !== undefined ? { channel: pending.channel } : {}),
        ...(pending.part !== undefined ? { part: pending.part } : {}),
    }
    const completedAt = nowIso()
    let outcome: "done" | "already" | "conflict" | "missing" | "locked"
    try {
        outcome = await db.runTransaction(async (tx) => {
            const freshPending = await tx.get(pendingRef)
            if ((freshPending.data() as PendingServiceUpload | undefined)?.completedAt) return "already" as const
            const freshSnap = await tx.get(sessionRef)
            const fresh = freshSnap.exists ? (freshSnap.data() as ServiceRecording) : null
            // The session may have been failed, released or removed since the upload began.
            if (!fresh || fresh.recorderId !== recorder.id || fresh.orgId !== b.tenant) return "missing" as const
            if (!(isRecut ? RECUT_UPLOAD_STATES : UPLOADABLE_STATES).has(fresh.state)) return "locked" as const
            const counts = fresh.counts ?? { stems: 0, bytes: 0 }
            const patch: Record<string, unknown> = { updatedAt: completedAt }
            if (b.kind === "stem") {
                const channel = fresh.channels?.find((c) => c.number === b.channel)
                const stem: ServiceRecordingStem = {
                    orgId: fresh.orgId,
                    channel: b.channel!,
                    name: channel?.name ?? targetName({ kind: "stem", channel: b.channel }),
                    object,
                    size: pending.size,
                    sha256: pending.sha256,
                    crc32c: pending.crc32c,
                    storageClass: pending.storageClass,
                    ...(b.part !== undefined ? { part: b.part } : {}),
                }
                tx.create(stemRef(db, b.serviceRecordingId, targetName(target)), stem)
                patch.counts = { stems: counts.stems + 1, bytes: counts.bytes + pending.size }
            } else if (b.kind === "mix" || b.kind === "master") {
                if (fresh[b.kind]) return "conflict" as const
                patch[b.kind] = media
                patch.counts = { stems: counts.stems, bytes: counts.bytes + pending.size }
            } else {
                const extras = fresh.extras ?? []
                if (extras.some((e) => e.object === object)) return "conflict" as const
                patch.extras = [...extras, { ...media, kind: b.kind }]
                patch.counts = { stems: counts.stems, bytes: counts.bytes + pending.size }
            }
            tx.update(sessionRef, patch)
            tx.update(pendingRef, { completedAt })
            return "done" as const
        })
    } catch (err) {
        // Only tx.create on a stem that already exists (gRPC ALREADY_EXISTS) is a conflict.
        if ((err as { code?: unknown })?.code !== 6) throw err
        logger.warn("[recorder] upload-complete conflict", { object, err: String(err) })
        outcome = "conflict"
    }
    if (outcome === "conflict") return deviceError("already_exists", 409)
    if (outcome === "missing") return deviceError("not_found", 404)
    if (outcome === "locked") return deviceError("state_locked", 409)
    return deviceJson({ ok: true, kind: b.kind, object, ...(outcome === "already" ? { already: true } : {}) })
}
