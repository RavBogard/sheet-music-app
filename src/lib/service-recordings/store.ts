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
/** Slice D2: re-cut requests from the leaders' review screen (server-only). */
export const RECUTS = "recuts"

export function recorderSub(db: Firestore, recorderId: string, sub: typeof REQUESTS | typeof ACTIONS | typeof AUDIT | typeof LOGS | typeof RECUTS) {
    return db.collection(RECORDERS).doc(recorderId).collection(sub)
}

/**
 * `recorders/{id}/private/control` (RecorderControl): read and bumped inside
 * every transaction that creates a start, stop or action, and inside every
 * delivery, so control of one recorder is serialised. The heartbeat writes
 * the recording owners here.
 */
export function recorderControlRef(db: Firestore, recorderId: string) {
    return db.collection(RECORDERS).doc(recorderId).collection("private").doc("control")
}

/**
 * 180 days: requests, actions and audit rows carry `expireAt` = written + this.
 * A Firestore TTL policy on `expireAt` (collection groups requests, actions,
 * audit) is to be enabled by the lead; until then the field is inert.
 */
export const RETENTION_MS = 180 * 24 * 60 * 60 * 1000

/** auto → public, members → members. */
export function visibilityFor(orgId: string): ServiceRecordingVisibility {
    return recordingReleaseFor(orgId) === "auto" ? "public" : "members"
}

export function nowIso(): string {
    return new Date().toISOString()
}

/** `recordings/{id}/private/media`: a service clip's private object (server only). */
export function recordingPrivateRef(db: Firestore, recordingId: string) {
    return db.collection("recordings").doc(recordingId).collection("private").doc("media")
}

/** `service_recordings/{id}/private/release`: the release plan (server only). */
export function releasePlanRef(db: Firestore, serviceRecordingId: string) {
    return db.collection(SERVICE_RECORDINGS).doc(serviceRecordingId).collection("private").doc("release")
}

/** A person changed this item (status, song, featured): no manifest may overwrite it. */
export function humanEdited(d: Record<string, unknown> | undefined | null): boolean {
    return !!d && ((typeof d.editedBy === "string" && d.editedBy !== "") || (d.editedAt !== undefined && d.editedAt !== null))
}
