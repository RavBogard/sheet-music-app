import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { deleteObject, statObject } from "@/lib/service-recordings/storage"
import { PENDING_UPLOADS, SERVICE_RECORDINGS } from "@/lib/service-recordings/store"
import type { PendingServiceUpload, ServiceRecording } from "@/types/service-recording"

/**
 * Service recording: removes uploads that were started and never completed.
 * A GCS resumable session lives a week, so after `olderThanDays` (default 8)
 * an unfinished pending record can no longer finish. For each one: delete
 * its object if any bytes landed (pinned to the generation just read, so a
 * newer object is never touched), delete the record, and give the slot back
 * to the session's upload cap.
 *
 * An object whose size and crc32c both match its pending record is a
 * finished upload the recorder never acknowledged: it is never deleted, and
 * is reported in `completeUnacknowledged` (state `complete_unacknowledged`)
 * with its record left in place.
 *
 * F-05: `dryRun` defaults to true and returns the full report. The cron that
 * calls this is wired in the next slice.
 */

export interface SweepItem {
    id: string
    serviceRecordingId: string
    object: string
    createdAt: string
    objectPresent: boolean
    state: "abandoned" | "complete_unacknowledged"
}

export interface SweepReport {
    dryRun: boolean
    cutoff: string
    scanned: number
    abandoned: SweepItem[]
    completeUnacknowledged: SweepItem[]
    deletedObjects: number
    deletedRecords: number
    errors: Array<{ id: string; error: string }>
}

export async function sweepAbandonedUploads(opts: {
    olderThanDays?: number
    dryRun?: boolean
    db?: Firestore
    now?: number
} = {}): Promise<SweepReport> {
    const olderThanDays = opts.olderThanDays ?? 8
    const dryRun = opts.dryRun ?? true
    const db = opts.db ?? (initAdmin() ? getFirestore() : null)
    if (!db) throw new Error("firebase admin not initialised")
    const cutoff = new Date((opts.now ?? Date.now()) - olderThanDays * 24 * 60 * 60 * 1000).toISOString()

    // createdAt is an ISO string, so string order is time order.
    const snap = await db.collection(PENDING_UPLOADS).where("createdAt", "<", cutoff).get()
    const report: SweepReport = { dryRun, cutoff, scanned: snap.docs.length, abandoned: [], completeUnacknowledged: [], deletedObjects: 0, deletedRecords: 0, errors: [] }

    for (const doc of snap.docs) {
        const p = doc.data() as PendingServiceUpload
        if (p.completedAt) continue
        try {
            const stored = await statObject(p.bucket, p.object)
            const item = { id: doc.id, serviceRecordingId: p.serviceRecordingId, object: p.object, createdAt: p.createdAt, objectPresent: !!stored }
            if (stored && stored.size === p.size && !!stored.crc32c && stored.crc32c === p.crc32c) {
                report.completeUnacknowledged.push({ ...item, state: "complete_unacknowledged" })
                continue
            }
            report.abandoned.push({ ...item, state: "abandoned" })
            if (dryRun) continue
            if (stored) {
                await deleteObject(p.bucket, p.object, stored.generation)
                report.deletedObjects++
            }
            const sessionRef = db.collection(SERVICE_RECORDINGS).doc(p.serviceRecordingId)
            const removed = await db.runTransaction(async (tx) => {
                const fresh = await tx.get(doc.ref)
                const s = await tx.get(sessionRef)
                // Completed between the scan and now: leave it.
                if (!fresh.exists || (fresh.data() as PendingServiceUpload).completedAt) return false
                tx.delete(doc.ref)
                if (s.exists) {
                    const n = (s.data() as ServiceRecording).uploadRecords ?? 0
                    tx.update(sessionRef, { uploadRecords: Math.max(0, n - 1) })
                }
                return true
            })
            if (removed) report.deletedRecords++
        } catch (err) {
            report.errors.push({ id: doc.id, error: String(err) })
        }
    }
    return report
}
