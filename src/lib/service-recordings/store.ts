import type { Firestore } from "firebase-admin/firestore"

import { recordingReleaseFor } from "@/lib/org/config-code"
import type { ServiceRecordingVisibility } from "@/types/service-recording"

/**
 * Service recording: collection names and document refs, Admin SDK only.
 * firestore.rules closes every write; `recorders/{id}/private/*`,
 * `recorder_pairing_codes` and `service_recording_uploads` are closed to
 * client reads too.
 */
export const RECORDERS = "recorders"
export const PAIRING_CODES = "recorder_pairing_codes"
export const SERVICE_RECORDINGS = "service_recordings"
export const STEMS = "stems"
export const PENDING_UPLOADS = "service_recording_uploads"

/** At most this many tenants on one recorder (the rules check four positions). */
export const MAX_RECORDER_TENANTS = 4

export function recorderAuthRef(db: Firestore, recorderId: string) {
    return db.collection(RECORDERS).doc(recorderId).collection("private").doc("auth")
}

/** Server-only counters that cap what one device token can create. */
export function recorderLimitsRef(db: Firestore, recorderId: string) {
    return db.collection(RECORDERS).doc(recorderId).collection("private").doc("limits")
}

export function stemRef(db: Firestore, serviceRecordingId: string, stemId: string) {
    return db.collection(SERVICE_RECORDINGS).doc(serviceRecordingId).collection(STEMS).doc(stemId)
}

/** Slice A2a subcollections of `recorders/{id}`, all server-only. */
export const REQUESTS = "requests"
export const ACTIONS = "actions"
export const AUDIT = "audit"
export const LOGS = "logs"

export function recorderSub(db: Firestore, recorderId: string, sub: typeof REQUESTS | typeof ACTIONS | typeof AUDIT | typeof LOGS) {
    return db.collection(RECORDERS).doc(recorderId).collection(sub)
}

/**
 * Read and bumped inside every transaction that creates a request or an
 * action, so two at once for one recorder are serialised and the "at most N
 * open" counts hold.
 */
export function recorderOpsRef(db: Firestore, recorderId: string) {
    return db.collection(RECORDERS).doc(recorderId).collection("private").doc("ops")
}

/** auto → public, members → members. */
export function visibilityFor(orgId: string): ServiceRecordingVisibility {
    return recordingReleaseFor(orgId) === "auto" ? "public" : "members"
}

export function nowIso(): string {
    return new Date().toISOString()
}
