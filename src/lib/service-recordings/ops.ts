import "server-only"

import { randomBytes } from "node:crypto"

import type { Firestore } from "firebase-admin/firestore"

import { getTenantAccess, hasTenantRole } from "@/lib/org/access"
import { hasFeature } from "@/lib/org/features"
import { isValidOrgId } from "@/lib/org/org-id"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { redactAndCap, redactSecrets } from "@/lib/service-recordings/redact"
import {
    ACTIONS,
    AUDIT,
    LOGS,
    RECORDERS,
    REQUESTS,
    SERVICE_RECORDINGS,
    recorderOpsRef,
    recorderSub,
} from "@/lib/service-recordings/store"
import { RECORDER_ID_RE } from "@/lib/service-recordings/tokens"
import {
    DISRUPTIVE_ACTIONS,
    type Recorder,
    type RecorderAckStatus,
    type RecorderAction,
    type RecorderActionName,
    type RecorderAuditRecord,
    type RecorderLogDoc,
    type RecorderLogSource,
    type RecorderRequest,
    type RecordRequestKind,
    type ServiceRecording,
    type StoredRecordRequest,
    type StoredRecorderAction,
} from "@/types/service-recording"

/**
 * Service recording slice A2a: recorder operations. People leave requests
 * (start/stop) and admin actions; the recorder collects the open ones on its
 * next config poll and acks them. Shared by the app routes and the MCP tools,
 * so both apply exactly the same checks. Every function returns a result,
 * never throws for a refusal: `{ok:false, code, status, message}`.
 *
 * Tenancy: every item and audit row carries the `orgId` of the tenant that
 * asked. A recorder spans tenants, so every read for a person filters to the
 * host tenant; the recorder itself sees all its items (for tenants with the
 * feature on).
 */

export interface OpFail {
    ok: false
    code: string
    status: number
    message: string
    extra?: Record<string, unknown>
}
export type Op<T> = ({ ok: true } & T) | OpFail

function fail(code: string, status: number, message: string, extra?: Record<string, unknown>): OpFail {
    return { ok: false, code, status, message, ...(extra ? { extra } : {}) }
}

/** An uncollected record request is dead after this: it must never start a recording late. */
export const REQUEST_TTL_MS = 2 * 60 * 1000
export const ACTION_TTL_MS = 10 * 60 * 1000
export const MAX_OPEN_ACTIONS = 5
/** Disruptive actions are refused this close (either side) to `nextRecordingAt`. */
export const BUSY_WINDOW_MS = 30 * 60 * 1000
export const ACK_MESSAGE_MAX = 500
export const LOG_LINES_PER_CALL = 200
export const LOG_BYTES_PER_CALL = 64 * 1024
export const LOG_KEEP_LINES = 1000
/** One stored line, after redaction. */
export const LOG_LINE_MAX = 400
/** A log document stays well under Firestore's 1 MiB. */
export const LOG_DOC_MAX_BYTES = 600 * 1024
export const LOG_READ_MAX = 300
export const AUDIT_SHOWN = 10
/** Audit rows scanned (newest first) to find the host tenant's last few. */
const AUDIT_SCAN = 200

export const ITEM_ID_RE = /^(rq|ra)-[a-f0-9]{16}$/

function newId(prefix: "rq" | "ra"): string {
    return `${prefix}-${randomBytes(8).toString("hex")}`
}

/** Sortable by time: `au-<epoch ms, 15 digits>-<random>`. */
function auditId(nowMs: number): string {
    return `au-${String(nowMs).padStart(15, "0")}-${randomBytes(4).toString("hex")}`
}

function auditRow(recorderId: string, nowMs: number, row: Omit<RecorderAuditRecord, "id" | "recorderId" | "at">): RecorderAuditRecord {
    const id = auditId(nowMs)
    return { id, recorderId, at: new Date(nowMs).toISOString(), ...row }
}

// ── who may ───────────────────────────────────────────────────────────────

/** leader = band leader or higher; staff = leader or sound engineer; admin = admin. */
export type Need = "leader" | "staff" | "admin"

const NEED_TEXT: Record<Need, string> = {
    leader: "Only a band leader or admin of this organization may do this.",
    staff: "Only band leaders, admins and sound engineers of this organization may see recorders.",
    admin: "Only an admin of this organization may do this.",
}

/** null when `uid` may act in `org` at `need` and the feature is on there. */
export async function checkAccess(db: Firestore, uid: string, org: string, need: Need): Promise<OpFail | null> {
    if (!isValidOrgId(org)) return fail("invalid_tenant", 400, "Unknown organization.")
    if (!(await hasFeature(org, FEATURE))) return fail("feature_off", 404, "Service recording is switched off for this organization.")
    const a = await getTenantAccess(uid, org, { db })
    const ok =
        need === "admin" ? hasTenantRole(a, "admin") : need === "leader" ? hasTenantRole(a, "band_leader") : hasTenantRole(a, "band_leader") || a.soundEngineer
    return ok ? null : fail("forbidden_role", 403, NEED_TEXT[need], { callerRole: a.effectiveRole ?? null })
}

// ── reading recorders ─────────────────────────────────────────────────────

/** What a person of a tenant sees of a recorder. Never the token hash, never other tenants. */
export interface RecorderSummary {
    id: string
    name: string
    site: string
    status: Recorder["status"]
    agentVersion: string | null
    lastHeartbeatAt: string | null
    lastSelfCheck: Recorder["lastSelfCheck"]
    freeDiskBytes: number | null
    uploadQueue: Recorder["uploadQueue"]
    recording: boolean | null
    nextRecordingAt: string | null
    alert: Recorder["alert"] | null
    /**
     * Whether the recording now / the next one is for the caller's tenant
     * (null when unknown or none). The other tenant's activity shows only as
     * busy and when; never its ids, names or requests.
     */
    recordingIsYours: boolean | null
    nextRecordingIsYours: boolean | null
}

export function summarize(r: Recorder, org: string): RecorderSummary {
    const recording = isRecording(r)
    const owner = validOwner(r, r.recordingOrgId)
    const nextOwner = validOwner(r, r.nextRecordingOrgId)
    return {
        id: r.id,
        name: r.name,
        site: r.site,
        status: r.status,
        agentVersion: r.agentVersion ?? null,
        lastHeartbeatAt: r.lastHeartbeatAt ?? null,
        lastSelfCheck: r.lastSelfCheck ?? null,
        freeDiskBytes: r.freeDiskBytes ?? null,
        uploadQueue: r.uploadQueue ?? null,
        recording: typeof r.recording === "boolean" ? r.recording : null,
        nextRecordingAt: r.nextRecordingAt ?? null,
        alert: r.alert ?? null,
        recordingIsYours: recording && owner ? owner === org : null,
        nextRecordingIsYours: r.nextRecordingAt && nextOwner ? nextOwner === org : null,
    }
}

/** The recorder says it is recording now (last heartbeat). */
export function isRecording(r: Recorder): boolean {
    return r.recording === true || r.state === "recording"
}

/** A tenant id from the heartbeat, only when the recorder lists it. */
function validOwner(r: Recorder, t: unknown): string | null {
    return typeof t === "string" && Array.isArray(r.tenants) && r.tenants.includes(t) ? t : null
}

/** A service_recordings doc in state `recording` this old or more is not taken as a live recording. */
const LIVE_SESSION_MAX_MS = 6 * 60 * 60 * 1000

/** Tenants with a service recording from this recorder in state `recording`, started in the last 6 hours. */
async function liveSessionOwners(db: Firestore, r: Recorder, now: number): Promise<Set<string>> {
    const snap = await db.collection(SERVICE_RECORDINGS).where("recorderId", "==", r.id).where("state", "==", "recording").get()
    const out = new Set<string>()
    for (const d of snap.docs) {
        const s = d.data() as ServiceRecording
        const started = Date.parse(s.startedAt ?? "")
        if (Number.isFinite(started) && now - started > LIVE_SESSION_MAX_MS) continue
        const o = validOwner(r, s.orgId)
        if (o) out.add(o)
    }
    return out
}

export interface ActiveRecording {
    /** Recording now, by the heartbeat or a live service recording. */
    active: boolean
    /** Who it is for; empty when nobody can tell. */
    owners: Set<string>
}

/** Who owns the recording in progress: the heartbeat's recordingOrgId, plus any live service_recordings doc. */
export async function activeRecording(db: Firestore, r: Recorder, now: number): Promise<ActiveRecording> {
    const owners = await liveSessionOwners(db, r, now)
    const hb = isRecording(r)
    const o = hb ? validOwner(r, r.recordingOrgId) : null
    if (o) owners.add(o)
    return { active: hb || owners.size > 0, owners }
}

/** The tenants (of `tenants`) where `uid` is at least `min`. */
async function tenantsWhere(db: Firestore, uid: string, tenants: string[], min: "admin" | "band_leader"): Promise<Set<string>> {
    const out = new Set<string>()
    for (const t of tenants) {
        if (!isValidOrgId(t)) continue
        if (hasTenantRole(await getTenantAccess(uid, t, { db }), min)) out.add(t)
    }
    return out
}

/** Every owner is in `mine`; when no owner is known, `mine` must hold every tenant the recorder lists. */
function ownsAll(owners: Set<string>, mine: Set<string>, tenants: string[]): boolean {
    if (owners.size === 0) return tenants.every((t) => mine.has(t))
    return [...owners].every((o) => mine.has(o))
}

/** The recorder, when it exists and lists `org`; otherwise not_found (no hint that it exists elsewhere). */
export async function recorderForTenant(db: Firestore, recorderId: unknown, org: string): Promise<Op<{ recorder: Recorder }>> {
    const nf = fail("not_found", 404, "No recorder with that id records for this organization.")
    if (typeof recorderId !== "string" || !RECORDER_ID_RE.test(recorderId)) return nf
    const snap = await db.collection(RECORDERS).doc(recorderId).get()
    if (!snap.exists) return nf
    const recorder = { ...(snap.data() as Recorder), id: recorderId }
    if (!Array.isArray(recorder.tenants) || !recorder.tenants.includes(org)) return nf
    return { ok: true, recorder }
}

export async function listRecordersFor(db: Firestore, org: string): Promise<RecorderSummary[]> {
    const snap = await db.collection(RECORDERS).where("tenants", "array-contains", org).get()
    return snap.docs
        .map((d) => summarize({ ...(d.data() as Recorder), id: d.id }, org))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
}

function isOpen(d: { status: string; expiresAt: number }, now: number): boolean {
    return d.status === "open" && typeof d.expiresAt === "number" && d.expiresAt > now
}

export function toWireRequest(d: StoredRecordRequest): RecorderRequest {
    return {
        id: d.id,
        tenant: d.orgId,
        kind: d.kind,
        ...(d.setlistId ? { setlistId: d.setlistId } : {}),
        ...(d.name ? { name: d.name } : {}),
        at: d.createdAt,
        expiresAt: d.expiresAt,
    }
}

export function toWireAction(d: StoredRecorderAction): RecorderAction {
    return {
        id: d.id,
        tenant: d.orgId,
        action: d.action,
        ...(d.serviceRecordingId ? { serviceRecordingId: d.serviceRecordingId } : {}),
        at: d.createdAt,
        expiresAt: d.expiresAt,
    }
}

async function openOf<T extends { status: string; expiresAt: number; createdAt: string }>(
    db: Firestore,
    recorderId: string,
    sub: typeof REQUESTS | typeof ACTIONS,
    now: number,
): Promise<T[]> {
    const snap = await recorderSub(db, recorderId, sub).where("status", "==", "open").get()
    return snap.docs
        .map((d) => d.data() as T)
        .filter((d) => isOpen(d, now))
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** For the recorder's config poll: its open, unexpired items for the tenants given (feature on). */
export async function openItemsForRecorder(
    db: Firestore,
    recorderId: string,
    tenants: string[],
    now: number,
): Promise<{ requests: RecorderRequest[]; actions: RecorderAction[] }> {
    const allowed = new Set(tenants)
    const [reqs, acts] = await Promise.all([
        openOf<StoredRecordRequest>(db, recorderId, REQUESTS, now),
        openOf<StoredRecorderAction>(db, recorderId, ACTIONS, now),
    ])
    return {
        requests: reqs.filter((r) => allowed.has(r.orgId)).map(toWireRequest),
        actions: acts.filter((a) => allowed.has(a.orgId)).map(toWireAction),
    }
}

export interface RecorderStatus {
    recorder: RecorderSummary
    openRequests: RecorderRequest[]
    openActions: RecorderAction[]
    audit: RecorderAuditRecord[]
}

/** One recorder for a person of `org`: its summary, `org`'s open items and `org`'s last audit rows. */
export async function recorderStatusFor(db: Firestore, org: string, recorderId: unknown, now: number): Promise<Op<{ status: RecorderStatus }>> {
    const found = await recorderForTenant(db, recorderId, org)
    if (!found.ok) return found
    const id = found.recorder.id
    const [reqs, acts, auditSnap] = await Promise.all([
        openOf<StoredRecordRequest>(db, id, REQUESTS, now),
        openOf<StoredRecorderAction>(db, id, ACTIONS, now),
        recorderSub(db, id, AUDIT).orderBy("at", "desc").limit(AUDIT_SCAN).get(),
    ])
    const audit = auditSnap.docs
        .map((d) => d.data() as RecorderAuditRecord)
        .filter((a) => a.orgId === org)
        .slice(0, AUDIT_SHOWN)
    return {
        ok: true,
        status: {
            recorder: summarize(found.recorder, org),
            openRequests: reqs.filter((r) => r.orgId === org).map(toWireRequest),
            openActions: acts.filter((a) => a.orgId === org).map(toWireAction),
            audit,
        },
    }
}

// ── busy ──────────────────────────────────────────────────────────────────

export type BusyReason = { reason: "recording" } | { reason: "recording_soon"; nextRecordingAt: string }

/** Recording now (by its last heartbeat), or its next recording is within 30 minutes either side of now. */
export function busyReason(r: Recorder, now: number): BusyReason | null {
    if (isRecording(r)) return { reason: "recording" }
    const next = r.nextRecordingAt ? Date.parse(r.nextRecordingAt) : NaN
    if (Number.isFinite(next) && Math.abs(next - now) <= BUSY_WINDOW_MS) return { reason: "recording_soon", nextRecordingAt: r.nextRecordingAt! }
    return null
}

const BUSY_TEXT: Record<BusyReason["reason"], string> = {
    recording: "Refused: the recorder says it is recording. Pass override: true only if you mean to interrupt the recording.",
    recording_soon:
        "Refused: the recorder's next recording starts within 30 minutes. Pass override: true only if you mean to risk that recording.",
}

// ── record requests (the Record button) ───────────────────────────────────

export interface RecordRequestInput {
    org: string
    uid: string
    recorderId: unknown
    kind: RecordRequestKind
    setlistId?: string
    name?: string
    via: "app" | "mcp"
    now: number
    dryRun?: boolean
}

export const SETLIST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/**
 * Leaves a start or stop request for the recorder. The caller has already
 * passed `checkAccess(..., "leader")` (or "admin" from MCP). The recorder must
 * be active and list `org`; a setlist must be `org`'s and not deleted. At most
 * one open request of each kind per recorder. Expires in 2 minutes.
 */
export async function createRecordRequest(db: Firestore, input: RecordRequestInput): Promise<Op<{ request: RecorderRequest; dryRun: boolean }>> {
    const found = await recorderForTenant(db, input.recorderId, input.org)
    if (!found.ok) return found
    const recorder = found.recorder
    if (recorder.status !== "active") return fail("recorder_not_active", 409, "The recorder is not paired and active.", { recorderStatus: recorder.status })
    if (input.kind === "stop" && (input.setlistId !== undefined || input.name !== undefined)) {
        return fail("invalid_argument", 400, "setlistId and name go with a start request only.")
    }
    // A shared recorder: one tenant may not stop, or start over, another's recording.
    const live = await activeRecording(db, recorder, input.now)
    if (input.kind === "stop" && live.active) {
        const mine = await tenantsWhere(db, input.uid, recorder.tenants, "band_leader")
        if (!ownsAll(live.owners, mine, recorder.tenants)) {
            return fail("not_your_recording", 409, "The recorder is recording for another organization. Only that organization's band leaders can stop it.")
        }
    }
    if (input.kind === "start" && live.active && (live.owners.size === 0 || [...live.owners].some((o) => o !== input.org))) {
        return fail("recorder_busy_other_tenant", 409, "The recorder is already recording for another organization. Try again when that recording has ended.")
    }
    if (input.setlistId !== undefined) {
        if (!SETLIST_ID_RE.test(input.setlistId)) return fail("setlist_not_found", 404, "No such setlist in this organization.")
        const s = await db.collection("setlists").doc(input.setlistId).get()
        const d = s.exists ? (s.data() as Record<string, unknown>) : null
        if (!d || d.orgId !== input.org || d.deletedAt) return fail("setlist_not_found", 404, "No such setlist in this organization.")
    }

    const createdAt = new Date(input.now).toISOString()
    const stored: StoredRecordRequest = {
        id: newId("rq"),
        orgId: input.org,
        recorderId: recorder.id,
        kind: input.kind,
        ...(input.setlistId ? { setlistId: input.setlistId } : {}),
        ...(input.name ? { name: input.name } : {}),
        requestedBy: input.uid,
        via: input.via,
        createdAt,
        expiresAt: input.now + REQUEST_TTL_MS,
        status: "open",
    }

    if (input.dryRun) {
        const open = await openOf<StoredRecordRequest>(db, recorder.id, REQUESTS, input.now)
        const dup = open.find((r) => r.kind === input.kind && r.orgId === input.org)
        if (dup) return fail("request_open", 409, `A ${input.kind} request is already waiting for the recorder.`, { requestId: dup.id })
        return { ok: true, request: toWireRequest(stored), dryRun: true }
    }

    const outcome = await db.runTransaction(async (tx) => {
        const opsRef = recorderOpsRef(db, recorder.id)
        const opsSnap = await tx.get(opsRef)
        const openSnap = await tx.get(recorderSub(db, recorder.id, REQUESTS).where("status", "==", "open"))
        const dup = openSnap.docs.map((d) => d.data() as StoredRecordRequest).find((r) => isOpen(r, input.now) && r.kind === input.kind && r.orgId === input.org)
        if (dup) return { dup: dup.id }
        const seq = ((opsSnap.exists ? (opsSnap.data() as { seq?: number }).seq : 0) ?? 0) + 1
        tx.set(opsRef, { seq, updatedAt: createdAt }, { merge: true })
        tx.create(recorderSub(db, recorder.id, REQUESTS).doc(stored.id), stored)
        const a = auditRow(recorder.id, input.now, { orgId: input.org, event: "requested", item: "request", itemId: stored.id, what: input.kind, by: input.uid })
        tx.set(recorderSub(db, recorder.id, AUDIT).doc(a.id), a)
        return { dup: null }
    })
    if (outcome.dup) return fail("request_open", 409, `A ${input.kind} request is already waiting for the recorder.`, { requestId: outcome.dup })
    return { ok: true, request: toWireRequest(stored), dryRun: false }
}

// ── admin actions ─────────────────────────────────────────────────────────

export interface AdminActionInput {
    org: string
    uid: string
    recorderId: unknown
    action: RecorderActionName
    serviceRecordingId?: string
    override?: boolean
    via: "app" | "mcp"
    now: number
    dryRun?: boolean
}

/**
 * Leaves an admin action for the recorder. The caller has already passed
 * `checkAccess(..., "admin")`. `reprocess` needs a service recording of this
 * recorder and this tenant; no other action takes one. Restarts, reboot and
 * update are refused (409 recorder_busy, and an audit row) while the recorder
 * records or within 30 minutes of its next recording, unless `override`. At
 * most 5 open per recorder; each expires in 10 minutes.
 */
export async function createAdminAction(db: Firestore, input: AdminActionInput): Promise<Op<{ action: RecorderAction; dryRun: boolean }>> {
    const found = await recorderForTenant(db, input.recorderId, input.org)
    if (!found.ok) return found
    const recorderId = found.recorder.id
    if (found.recorder.status !== "active") return fail("recorder_not_active", 409, "The recorder is not paired and active.", { recorderStatus: found.recorder.status })

    if (input.action === "reprocess") {
        const id = input.serviceRecordingId
        if (!id) return fail("invalid_argument", 400, "reprocess needs serviceRecordingId.")
        const nf = fail("recording_not_found", 404, "No service recording with that id from this recorder for this organization.")
        if (!SERVICE_RECORDING_ID_RE.test(id)) return nf
        const s = await db.collection(SERVICE_RECORDINGS).doc(id).get()
        const d = s.exists ? (s.data() as ServiceRecording) : null
        if (!d || d.recorderId !== recorderId || d.orgId !== input.org) return nf
    } else if (input.serviceRecordingId !== undefined) {
        return fail("invalid_argument", 400, "Only reprocess takes serviceRecordingId.")
    }

    const override = input.override === true
    const createdAt = new Date(input.now).toISOString()
    const stored: StoredRecorderAction = {
        id: newId("ra"),
        orgId: input.org,
        recorderId,
        action: input.action,
        ...(input.serviceRecordingId ? { serviceRecordingId: input.serviceRecordingId } : {}),
        override,
        requestedBy: input.uid,
        via: input.via,
        createdAt,
        expiresAt: input.now + ACTION_TTL_MS,
        status: "open",
    }
    const refusal = (b: BusyReason) => fail("recorder_busy", 409, BUSY_TEXT[b.reason], { ...b })
    // Override counts only from an admin of the tenant whose recording it is
    // (or, when nobody can tell whose, an admin of every listed tenant).
    const adminOf = override && DISRUPTIVE_ACTIONS.has(input.action) ? await tenantsWhere(db, input.uid, found.recorder.tenants, "admin") : new Set<string>()
    const sessionOwners = override && DISRUPTIVE_ACTIONS.has(input.action) ? await liveSessionOwners(db, found.recorder, input.now) : new Set<string>()
    const busyFor = (r: Recorder): BusyReason | null => {
        if (!DISRUPTIVE_ACTIONS.has(input.action)) return null
        const b = busyReason(r, input.now) ?? (sessionOwners.size ? ({ reason: "recording" } as BusyReason) : null)
        if (!b || !override) return b
        const owners = new Set<string>()
        if (b.reason === "recording") {
            for (const o of sessionOwners) owners.add(o)
            const o = validOwner(r, r.recordingOrgId)
            if (o && isRecording(r)) owners.add(o)
        } else {
            const o = validOwner(r, r.nextRecordingOrgId)
            if (o) owners.add(o)
        }
        return ownsAll(owners, adminOf, r.tenants) ? null : b
    }
    const full = () => fail("too_many_open_actions", 409, `The recorder already has ${MAX_OPEN_ACTIONS} actions waiting. Wait for it to collect them.`)

    if (input.dryRun) {
        const busy = busyFor(found.recorder)
        if (busy) return refusal(busy)
        if ((await openOf<StoredRecorderAction>(db, recorderId, ACTIONS, input.now)).length >= MAX_OPEN_ACTIONS) return full()
        return { ok: true, action: toWireAction(stored), dryRun: true }
    }

    const outcome = await db.runTransaction(async (tx) => {
        const opsRef = recorderOpsRef(db, recorderId)
        const recRef = db.collection(RECORDERS).doc(recorderId)
        const [opsSnap, recSnap, openSnap] = await Promise.all([
            tx.get(opsRef),
            tx.get(recRef),
            tx.get(recorderSub(db, recorderId, ACTIONS).where("status", "==", "open")),
        ])
        const fresh = recSnap.exists ? ({ ...(recSnap.data() as Recorder), id: recorderId }) : found.recorder
        const busy = busyFor(fresh)
        if (busy) {
            const a = auditRow(recorderId, input.now, { orgId: input.org, event: "refused", item: "action", what: input.action, by: input.uid, reason: busy.reason })
            tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
            return { busy, full: false }
        }
        const openCount = openSnap.docs.filter((d) => isOpen(d.data() as StoredRecorderAction, input.now)).length
        if (openCount >= MAX_OPEN_ACTIONS) return { busy: null, full: true }
        const seq = ((opsSnap.exists ? (opsSnap.data() as { seq?: number }).seq : 0) ?? 0) + 1
        tx.set(opsRef, { seq, updatedAt: createdAt }, { merge: true })
        tx.create(recorderSub(db, recorderId, ACTIONS).doc(stored.id), stored)
        const a = auditRow(recorderId, input.now, {
            orgId: input.org,
            event: "requested",
            item: "action",
            itemId: stored.id,
            what: input.action,
            by: input.uid,
            override,
        })
        tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
        return { busy: null, full: false }
    })
    if (outcome.busy) return refusal(outcome.busy)
    if (outcome.full) return full()
    return { ok: true, action: toWireAction(stored), dryRun: false }
}

// ── device side ───────────────────────────────────────────────────────────

export interface AckInput {
    kind: "request" | "action"
    id: string
    status: RecorderAckStatus
    message?: string
}

/**
 * The recorder reports on one of ITS items: the item is looked up under its
 * own `recorders/{id}`, so another recorder's item is simply not found. An
 * open item takes any status until it expires; a `started` one may then be
 * finished (`done`/`failed`) once. Anything else is 409.
 */
export async function ackItem(db: Firestore, recorderId: string, input: AckInput, now: number): Promise<Op<{ status: string }>> {
    if (!ITEM_ID_RE.test(input.id)) return fail("not_found", 404, "No such item for this recorder.")
    const ref = recorderSub(db, recorderId, input.kind === "request" ? REQUESTS : ACTIONS).doc(input.id)
    const message = input.message !== undefined ? redactAndCap(input.message, ACK_MESSAGE_MAX) : undefined
    const ackedAt = new Date(now).toISOString()
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        if (!snap.exists) return fail("not_found", 404, "No such item for this recorder.")
        const d = snap.data() as StoredRecordRequest | StoredRecorderAction
        if (d.recorderId !== recorderId) return fail("not_found", 404, "No such item for this recorder.")
        if (d.status === "open") {
            if (!(d.expiresAt > now)) return fail("expired", 409, "The item expired before it was collected.")
        } else if (!(d.status === "started" && (input.status === "done" || input.status === "failed"))) {
            return fail("already_acked", 409, "The item was already acknowledged.", { status: d.status })
        }
        tx.update(ref, { status: input.status, ackedAt, ...(message !== undefined ? { message } : {}) })
        const what = "kind" in d ? d.kind : d.action
        const a = auditRow(recorderId, now, {
            orgId: d.orgId,
            event: "acked",
            item: input.kind,
            itemId: d.id,
            what,
            by: "recorder",
            status: input.status,
            ...(message !== undefined ? { message } : {}),
        })
        tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
        return { ok: true as const, status: input.status }
    })
}

function utf8Bytes(s: string): number {
    return Buffer.byteLength(s, "utf8")
}

/**
 * Appends redacted lines to the recorder's rolling log for one source: each
 * line redacted then cut to 400 characters, the newest 1,000 kept, and the
 * oldest dropped further if the document would pass 600 KB.
 */
export async function appendLogs(db: Firestore, recorderId: string, source: RecorderLogSource, lines: string[], now: number): Promise<{ stored: number; kept: number }> {
    const clean = lines.map((l) => redactAndCap(l, LOG_LINE_MAX))
    const ref = recorderSub(db, recorderId, LOGS).doc(source)
    const updatedAt = new Date(now).toISOString()
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const prev = snap.exists ? ((snap.data() as RecorderLogDoc).lines ?? []) : []
        let next = [...prev, ...clean].slice(-LOG_KEEP_LINES)
        let bytes = next.reduce((n, l) => n + utf8Bytes(l) + 8, 0)
        let drop = 0
        while (bytes > LOG_DOC_MAX_BYTES && drop < next.length) bytes -= utf8Bytes(next[drop++]) + 8
        if (drop) next = next.slice(drop)
        const doc: RecorderLogDoc = { source, lines: next, updatedAt }
        tx.set(ref, doc)
        return { stored: clean.length, kept: next.length }
    })
}

/** The stored lines for one source, newest last, at most `limit` (≤ 300). */
export async function readRecorderLogs(db: Firestore, recorderId: string, source: RecorderLogSource, limit: number): Promise<{ lines: string[]; updatedAt: string | null }> {
    const snap = await recorderSub(db, recorderId, LOGS).doc(source).get()
    if (!snap.exists) return { lines: [], updatedAt: null }
    const d = snap.data() as RecorderLogDoc
    const n = Math.max(1, Math.min(LOG_READ_MAX, Math.floor(limit)))
    // Lines were redacted on the way in; redact again on the way out in case a pattern was added since.
    return { lines: (d.lines ?? []).slice(-n).map(redactSecrets), updatedAt: d.updatedAt ?? null }
}
