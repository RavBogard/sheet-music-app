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
import { KIND_POLICY, contentTypeFor, objectPath, targetName, targetProblem } from "@/lib/service-recordings/media"
import { recutUploadRefusal } from "@/lib/service-recordings/recut"
import { privateMediaBucket, startResumableUpload, statObject } from "@/lib/service-recordings/storage"
import { PENDING_UPLOADS, SERVICE_RECORDINGS, nowIso, stemRef } from "@/lib/service-recordings/store"
import {
    CRC32C_RE,
    MAX_UPLOAD_RECORDS_PER_SESSION,
    RECUT_UPLOAD_STATES,
    SHA256_RE,
    TargetFields,
    UPLOADABLE_STATES,
    pendingUploadId,
} from "@/lib/service-recordings/upload"
import type { PendingServiceUpload, ServiceRecording } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 4 * 1024
const Body = z
    .object({
        ...TargetFields,
        size: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        sha256: z.string().regex(SHA256_RE),
        crc32c: z.string().regex(CRC32C_RE),
    })
    .strict()

/**
 * POST /api/recorder/upload-session
 *   {tenant, serviceRecordingId, kind, channel?, part?, ext, size, sha256, crc32c}
 *
 * Starts a GCS resumable upload in the PRIVATE media bucket with the server's
 * own credentials and returns only its session URI. The server builds the
 * object path (`<orgId>/service/<id>/<kind>/<name>.<ext>`); the session can
 * only create that object (ifGenerationMatch 0) and GCS checks the CRC32C the
 * recorder declared. Stems and masters are stored COLDLINE from the start.
 *
 * Refused: a session that is not this recorder's (404) or no longer takes
 * uploads (409), an extension or size the kind does not allow (400/413), and
 * a target whose object or finished record already exists (409), the same
 * slot with another extension (409 slot_taken), and a session that already
 * has MAX_UPLOAD_RECORDS_PER_SESSION upload records (429). A pending record
 * that never finished (same extension, object absent) is replaced, so a
 * recorder that lost its session URI can ask again.
 *
 * A re-cut clip (slice E) also names `recordingId` and `rev`: only for the
 * recorder's own OPEN re-cut request of that item at exactly that rev (404
 * otherwise, so a stale rev is dropped), with `part` the item's number, and
 * only once the service is processed or released. Its object gets a new name
 * carrying the rev (`clip/clip-p003-r002.mp3`), never the first cut's.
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
    const policy = KIND_POLICY[b.kind]
    if (b.size > policy.maxBytes) return deviceError("too_large", 413)

    const bucket = privateMediaBucket()
    if (!bucket) return deviceError("storage_not_configured", 503)

    const db = getFirestore()
    const sessionSnap = await db.collection(SERVICE_RECORDINGS).doc(b.serviceRecordingId).get()
    const session = sessionSnap.exists ? (sessionSnap.data() as ServiceRecording) : null
    if (!session || session.recorderId !== recorder.id || session.orgId !== b.tenant) return deviceError("not_found", 404)
    if (isRecut) {
        if (await recutUploadRefusal(db, recorder.id, b.tenant, b.serviceRecordingId, b.recordingId!, b.rev!, b.part)) return deviceError("not_found", 404)
        if (!RECUT_UPLOAD_STATES.has(session.state)) return deviceError("state_locked", 409)
    } else if (!UPLOADABLE_STATES.has(session.state)) return deviceError("state_locked", 409)

    const object = objectPath(session.orgId, b.serviceRecordingId, target)
    const uploadId = pendingUploadId(b.serviceRecordingId, target)
    const pendingRef = db.collection(PENDING_UPLOADS).doc(uploadId)
    const pendingSnap = await pendingRef.get()
    const prior = pendingSnap.exists ? (pendingSnap.data() as PendingServiceUpload) : null
    if (prior?.completedAt) return deviceError("already_exists", 409)
    // One slot (kind/channel/part), one extension: switching wav to flac would orphan the first object.
    if (prior && prior.ext !== b.ext) return deviceError("slot_taken", 409)
    if (!prior && (session.uploadRecords ?? 0) >= MAX_UPLOAD_RECORDS_PER_SESSION) return deviceError("too_many_uploads", 429)
    if (b.kind === "stem" && (await stemRef(db, b.serviceRecordingId, targetName(target)).get()).exists) {
        return deviceError("already_exists", 409)
    }
    if ((b.kind === "mix" && session.mix) || (b.kind === "master" && session.master)) return deviceError("already_exists", 409)
    if ((session.extras ?? []).some((e) => e.object === object)) return deviceError("already_exists", 409)
    if (await statObject(bucket, object)) return deviceError("already_exists", 409)

    const contentType = contentTypeFor(target)
    let sessionUri: string
    try {
        sessionUri = await startResumableUpload({
            bucket,
            object,
            contentType,
            storageClass: policy.storageClass,
            size: b.size,
            crc32c: b.crc32c,
            custom: { orgId: session.orgId, serviceRecordingId: b.serviceRecordingId, recorderId: recorder.id, sha256: b.sha256 },
        })
    } catch (err) {
        const code = (err as { code?: unknown })?.code
        if (code === 412) return deviceError("already_exists", 409)
        logger.error("[recorder] resumable session failed", { object, err: String(err) })
        return deviceError("storage_error", 502)
    }

    const pending: PendingServiceUpload = {
        id: uploadId,
        orgId: session.orgId,
        recorderId: recorder.id,
        serviceRecordingId: b.serviceRecordingId,
        kind: b.kind,
        ...(b.channel !== undefined ? { channel: b.channel } : {}),
        ...(b.part !== undefined ? { part: b.part } : {}),
        ext: b.ext,
        bucket,
        object,
        size: b.size,
        sha256: b.sha256,
        crc32c: b.crc32c,
        contentType,
        storageClass: policy.storageClass,
        createdAt: nowIso(),
        ...(isRecut ? { recordingId: b.recordingId, rev: b.rev } : {}),
    }
    const sessionRef = db.collection(SERVICE_RECORDINGS).doc(b.serviceRecordingId)
    const saved = await db.runTransaction(async (tx) => {
        const now = await tx.get(pendingRef)
        const fresh = (await tx.get(sessionRef)).data() as ServiceRecording | undefined
        const cur = now.exists ? (now.data() as PendingServiceUpload) : null
        if (cur?.completedAt) return "already_exists" as const
        if (cur && cur.ext !== b.ext) return "slot_taken" as const
        if (!cur) {
            const count = fresh?.uploadRecords ?? 0
            if (count >= MAX_UPLOAD_RECORDS_PER_SESSION) return "too_many_uploads" as const
            tx.update(sessionRef, { uploadRecords: count + 1 })
        }
        tx.set(pendingRef, pending)
        return "ok" as const
    })
    if (saved === "too_many_uploads") return deviceError(saved, 429)
    if (saved !== "ok") return deviceError(saved, 409)
    return deviceJson({ sessionUri })
}
