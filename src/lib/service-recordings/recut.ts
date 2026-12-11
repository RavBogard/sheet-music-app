import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { hasFeature } from "@/lib/org/features"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { MAX_RECUT_REV, SERVICE_ITEM_ID_RE, SERVICE_RECORDING_ID_RE, objectPath, serviceItemNumber, type UploadTarget } from "@/lib/service-recordings/media"
import { ACK_MESSAGE_MAX, auditRow, type Op } from "@/lib/service-recordings/ops"
import { redactAndCap } from "@/lib/service-recordings/redact"
import { privateMediaBucket, statObject } from "@/lib/service-recordings/storage"
import { AUDIT, PENDING_UPLOADS, RECUTS, recorderSub, recordingPrivateRef } from "@/lib/service-recordings/store"
import { pendingUploadId } from "@/lib/service-recordings/upload"
import {
    RECUT_MAX_FAILURES,
    type PendingServiceUpload,
    type Recorder,
    type RecorderRecut,
    type RecordingPrivateMedia,
    type RecordingRecut,
    type RecutReportStatus,
    type StoredRecutRequest,
} from "@/types/service-recording"

/**
 * Service recording slice E: the recorder's side of a re-cut.
 *
 * A leader's boundary edit (review.ts `bounds`) holds the item, stamps
 * `recordings/{id}.recut` and writes `recorders/{recorderId}/recuts/{recordingId}`.
 * The recorder collects open requests in its heartbeat answer
 * (`openRecutsForRecorder`), cuts the clip again from its own master, uploads
 * it through upload-session / upload-complete as a clip with `recordingId` and
 * `rev` (a NEW object name `clip-pNNN-rNNN`; the first cut is never
 * overwritten), then reports through POST /api/recorder/recut (`reportRecut`).
 *
 * `done` points the item's private media at the new object and removes `recut`;
 * the item stays held (or hidden) until a leader releases it again. Nothing is
 * copied to the public bucket here. A report for an older rev changes nothing
 * and answers 200, so the recorder moves on to the newer request.
 *
 * Every lookup is under the CALLING recorder's own `recorders/{id}`, and the
 * request's orgId must be one of its tenants with the feature on, so another
 * recorder (or another tenant's request with the same id) is simply not found.
 */

/** At most this many re-cuts in one heartbeat answer. */
export const RECUTS_PER_HEARTBEAT = 10
/** Open requests read per heartbeat before filtering. */
const RECUTS_SCANNED = 50
/** A request the recorder just reported failed is not handed out again before this. */
export const RECUT_RETRY_AFTER_MS = 10 * 60 * 1000
/** Longest clip a re-cut may ask for (the review screen keeps items inside the service). */
const MAX_RECUT_SPAN_SEC = 12 * 60 * 60

type Doc = Record<string, unknown>

function fail(code: string, status: number, message: string): Op<never> {
    return { ok: false, code, status, message }
}
const NF = () => fail("not_found", 404, "No such re-cut for this recorder.")

/** A stored request whose fields are all what setBounds writes, for THIS recorder. */
function wellFormed(d: Partial<StoredRecutRequest> | undefined, recorderId: string, recordingId: string): d is StoredRecutRequest {
    return (
        !!d &&
        d.recorderId === recorderId &&
        d.recordingId === recordingId &&
        typeof d.orgId === "string" &&
        typeof d.serviceRecordingId === "string" &&
        SERVICE_RECORDING_ID_RE.test(d.serviceRecordingId) &&
        serviceItemNumber(d.serviceRecordingId, recordingId) !== null &&
        typeof d.startSec === "number" &&
        typeof d.endSec === "number" &&
        Number.isFinite(d.startSec) &&
        Number.isFinite(d.endSec) &&
        d.startSec >= 0 &&
        d.endSec > d.startSec &&
        d.endSec - d.startSec <= MAX_RECUT_SPAN_SEC &&
        typeof d.rev === "number" &&
        Number.isInteger(d.rev) &&
        d.rev >= 1 &&
        d.rev <= MAX_RECUT_REV
    )
}

/**
 * The open re-cuts for this recorder's tenants with the feature on, oldest
 * first, at most RECUTS_PER_HEARTBEAT, with only ids, seconds and rev. A
 * request the recorder reported failed in the last RECUT_RETRY_AFTER_MS waits.
 */
export async function openRecutsForRecorder(db: Firestore, recorderId: string, tenants: string[], now: number): Promise<RecorderRecut[]> {
    const allowed = new Set(tenants)
    const snap = await recorderSub(db, recorderId, RECUTS).where("status", "==", "open").limit(RECUTS_SCANNED).get()
    const open: StoredRecutRequest[] = []
    for (const doc of snap.docs) {
        const d = doc.data() as Partial<StoredRecutRequest>
        if (!SERVICE_ITEM_ID_RE.test(doc.id) || !wellFormed(d, recorderId, doc.id) || !allowed.has(d.orgId)) continue
        const lastFailed = d.lastFailedAt ? Date.parse(d.lastFailedAt) : NaN
        if (Number.isFinite(lastFailed) && now - lastFailed < RECUT_RETRY_AFTER_MS) continue
        open.push(d)
    }
    open.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.recordingId.localeCompare(b.recordingId))
    return open.slice(0, RECUTS_PER_HEARTBEAT).map((d) => ({
        recordingId: d.recordingId,
        serviceRecordingId: d.serviceRecordingId,
        startSec: d.startSec,
        endSec: d.endSec,
        rev: d.rev,
    }))
}

/**
 * upload-session: may this recorder upload a re-cut clip of `recordingId` at
 * `rev` for this tenant and service? Only for its own open request at exactly
 * that rev, with the clip's part equal to the item's number. Null when yes.
 */
export async function recutUploadRefusal(
    db: Firestore,
    recorderId: string,
    tenant: string,
    serviceRecordingId: string,
    recordingId: string,
    rev: number,
    part: number | undefined,
): Promise<"not_found" | null> {
    if (serviceItemNumber(serviceRecordingId, recordingId) !== part) return "not_found"
    const snap = await recorderSub(db, recorderId, RECUTS).doc(recordingId).get()
    const d = snap.exists ? (snap.data() as Partial<StoredRecutRequest>) : undefined
    if (!wellFormed(d, recorderId, recordingId)) return "not_found"
    if (d.orgId !== tenant || d.serviceRecordingId !== serviceRecordingId || d.status !== "open" || d.rev !== rev) return "not_found"
    return null
}

/** The clip target a re-cut of `recordingId` at `rev` is uploaded as. */
export function recutTarget(serviceRecordingId: string, recordingId: string, rev: number, ext: string): UploadTarget | null {
    const part = serviceItemNumber(serviceRecordingId, recordingId)
    return part === null ? null : { kind: "clip", part, ext, rev }
}

export interface RecutReport {
    recordingId: string
    rev: number
    status: RecutReportStatus
    message?: string
}

export type RecutOutcome = { status: "done" | "open" | "failed"; stale?: true; already?: true }

/**
 * The recorder reports on one of ITS re-cuts. See the file comment. `done`
 * needs the upload for exactly this rev completed (upload-complete checked
 * its size and CRC32C) and the object still in the bucket; otherwise 409
 * `upload_missing`. `failed` keeps the request open and counts; the
 * RECUT_MAX_FAILURES-th failure marks it `failed` and the item's `recut.failed`.
 */
export async function reportRecut(db: Firestore, recorder: Recorder, input: RecutReport, now: number): Promise<Op<RecutOutcome>> {
    if (!SERVICE_ITEM_ID_RE.test(input.recordingId)) return NF()
    const reqRef = recorderSub(db, recorder.id, RECUTS).doc(input.recordingId)
    const first = await reqRef.get()
    const req0 = first.exists ? (first.data() as Partial<StoredRecutRequest>) : undefined
    // Org from the stored request, which must be one of the CALLING recorder's tenants with the feature on.
    if (!wellFormed(req0, recorder.id, input.recordingId) || !(recorder.tenants ?? []).includes(req0.orgId)) return NF()
    if (!(await hasFeature(req0.orgId, FEATURE))) return NF()
    const org = req0.orgId
    const srid = req0.serviceRecordingId
    const at = new Date(now).toISOString()
    const itemRef = db.collection("recordings").doc(input.recordingId)
    const message = input.message !== undefined ? redactAndCap(input.message, ACK_MESSAGE_MAX) : undefined

    const audit = (status: "done" | "failed", extra: { message?: string } = {}) => {
        const a = auditRow(recorder.id, now, { orgId: org, event: "acked", item: "recut", itemId: input.recordingId, what: "recut", by: "recorder", status, ...extra })
        return { ref: recorderSub(db, recorder.id, AUDIT).doc(a.id), row: a }
    }

    if (input.status === "failed") {
        return db.runTransaction(async (tx) => {
            const [rs, is] = [await tx.get(reqRef), await tx.get(itemRef)]
            const r = rs.exists ? (rs.data() as Partial<StoredRecutRequest>) : undefined
            if (!wellFormed(r, recorder.id, input.recordingId) || r.orgId !== org) return NF()
            if (r.rev !== input.rev) return { ok: true as const, status: statusOf(r), stale: true as const }
            if (r.status !== "open") return { ok: true as const, status: statusOf(r), already: true as const }
            const failures = (typeof r.failures === "number" ? r.failures : 0) + 1
            const gaveUp = failures >= RECUT_MAX_FAILURES
            tx.update(reqRef, { failures, lastFailedAt: at, ...(message !== undefined ? { message } : {}), ...(gaveUp ? { status: "failed", ackedAt: at } : {}) })
            const item = is.exists ? (is.data() as Doc) : null
            const recut = item?.recut as RecordingRecut | undefined
            if (gaveUp && item && item.orgId === org && recut?.status === "pending" && recut.rev === input.rev) {
                // Stays held with the edit pending, so the review screen can say the recorder could not cut it.
                tx.set(itemRef, { ...item, recut: { ...recut, failed: true }, updatedAt: at })
            }
            const a = audit("failed", message !== undefined ? { message } : {})
            tx.set(a.ref, a.row)
            return { ok: true as const, status: gaveUp ? ("failed" as const) : ("open" as const) }
        })
    }

    // done: a stale rev is acknowledged first (the recorder moves on), then the upload must be there.
    if (req0.rev !== input.rev) return { ok: true, status: statusOf(req0), stale: true }
    const target = recutTarget(srid, input.recordingId, input.rev, "mp3")!
    const pendingRef = db.collection(PENDING_UPLOADS).doc(pendingUploadId(srid, target))
    const ps = await pendingRef.get()
    const pending = ps.exists ? (ps.data() as PendingServiceUpload) : null
    const bucket = privateMediaBucket()
    const object = pending ? objectPath(org, srid, { ...target, ext: pending.ext }) : null
    const uploaded =
        !!pending &&
        pending.recorderId === recorder.id &&
        pending.orgId === org &&
        pending.serviceRecordingId === srid &&
        pending.kind === "clip" &&
        pending.rev === input.rev &&
        pending.object === object &&
        !!pending.completedAt
    if (!uploaded || !bucket) {
        if (req0.status === "done") return { ok: true, status: "done", already: true }
        return fail("upload_missing", 409, "The re-cut clip for this rev is not uploaded.")
    }
    const stored = await statObject(pending.bucket, pending.object)
    if (!stored || stored.size !== pending.size || stored.crc32c !== pending.crc32c) return fail("upload_missing", 409, "The re-cut clip for this rev is not uploaded.")

    return db.runTransaction(async (tx) => {
        const [rs, is, ps2] = [await tx.get(reqRef), await tx.get(itemRef), await tx.get(pendingRef)]
        const r = rs.exists ? (rs.data() as Partial<StoredRecutRequest>) : undefined
        if (!wellFormed(r, recorder.id, input.recordingId) || r.orgId !== org || r.serviceRecordingId !== srid) return NF()
        if (r.rev !== input.rev) return { ok: true as const, status: statusOf(r), stale: true as const }
        if (r.status === "done") return { ok: true as const, status: "done" as const, already: true as const }
        const p = ps2.exists ? (ps2.data() as PendingServiceUpload) : null
        if (!p || !p.completedAt || p.object !== pending.object) return fail("upload_missing", 409, "The re-cut clip for this rev is not uploaded.")
        const item = is.exists ? (is.data() as Doc) : null
        if (!item || item.orgId !== org || item.serviceRecordingId !== srid) return NF()
        const recut = item.recut as RecordingRecut | undefined
        // The item was edited again (a newer rev) or its edit is gone: this report changes nothing.
        if (recut?.status !== "pending" || recut.rev !== input.rev) return { ok: true as const, status: statusOf(r), stale: true as const }
        const media: RecordingPrivateMedia = {
            orgId: org,
            serviceRecordingId: srid,
            object: p.object,
            size: p.size,
            sha256: p.sha256,
            crc32c: p.crc32c,
            ext: p.ext,
            durationSec: r.endSec - r.startSec,
        }
        tx.set(recordingPrivateRef(db, input.recordingId), media)
        const { recut: _gone, ...rest } = item
        // Stays held (or hidden): a leader releases it again. Never live from here.
        tx.set(itemRef, { ...rest, status: item.status === "hidden" ? "hidden" : "held", featured: false, updatedAt: at })
        tx.update(reqRef, { status: "done", doneAt: at, ackedAt: at })
        const a = audit("done")
        tx.set(a.ref, a.row)
        return { ok: true as const, status: "done" as const }
    })
}

function statusOf(r: Partial<StoredRecutRequest>): "done" | "open" | "failed" {
    return r.status === "done" ? "done" : r.status === "failed" ? "failed" : "open"
}
