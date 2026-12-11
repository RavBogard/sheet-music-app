import "server-only"

import { randomBytes } from "node:crypto"

import type { DocumentReference, Firestore, Query, Transaction } from "firebase-admin/firestore"
import { z } from "zod"

import { getTenantAccess, hasTenantRole } from "@/lib/org/access"
import { hasFeature } from "@/lib/org/features"
import { isValidOrgId } from "@/lib/org/org-id"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { redactAndCap, redactLines } from "@/lib/service-recordings/redact"
import {
    ACTIONS,
    AUDIT,
    LOGS,
    RECORDERS,
    REQUESTS,
    RETENTION_MS,
    SERVICE_RECORDINGS,
    recorderControlRef,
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
    type RecorderControl,
    type RecorderLogDoc,
    type RecorderLogLine,
    type RecorderLogSource,
    type RecorderRequest,
    type RecordRequestKind,
    type ServiceRecording,
    type StoredRecordRequest,
    type StoredRecorderAction,
} from "@/types/service-recording"

/**
 * Service recording slice A2a: recorder operations. People leave requests
 * (start/stop) and admin actions; the recorder collects them on its next
 * config poll and acks them. Shared by the app routes and the MCP tools.
 * Every function returns a result, never throws for a refusal.
 *
 * A recorder may be shared by two tenants, so control of it is SERIALISED:
 * every create of a start, stop or action, and every delivery, runs in one
 * transaction that reads the recorder, its server-only control doc, its live
 * service recordings and its open items, decides, and writes the item and the
 * control doc. No decision is made outside a transaction (a dry run reads the
 * same state without one and writes nothing).
 *
 * The HOLDER of a recorder is every tenant with an open or started start
 * request, a live service recording, or (when the heartbeat says it is
 * recording) the heartbeat's recordingOrgId. While another tenant holds it, a
 * start is refused, a stop is refused, and a disruptive action is refused
 * unless overridden by an admin of every affected tenant.
 *
 * Tenancy: every item and audit row carries the `orgId` of the tenant that
 * asked. Reads for a person filter to the host tenant.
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
/** A heartbeat this fresh that says "not recording" outranks a session stuck in `recording`. */
export const FRESH_HEARTBEAT_MS = 2 * 60 * 1000
/** Items other than reboot/restart_agent/update_agent are re-delivered at most this many times, this far apart. */
export const MAX_REDELIVERIES = 3
export const REDELIVER_AFTER_MS = 30 * 1000
/** Delivered once only: a repeat could reboot twice. */
export const DELIVER_ONCE: ReadonlySet<RecorderActionName> = new Set(["reboot", "restart_agent", "update_agent"])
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

export const ITEM_ID_RE = /^(rq|ra)-[a-f0-9]{16}$/

/**
 * A recording's name: letters (any script), digits, spaces and - _ . , ' ( ) &,
 * trimmed, at most 80, no "..". No control characters or slashes can pass.
 */
export const RecordingNameSchema = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(/^[\p{L}\p{M}\p{N} _.,'()&-]+$/u, "letters, digits, spaces and - _ . , ' ( ) & only")
    .refine((s) => !s.includes(".."), "no ..")

function newId(prefix: "rq" | "ra"): string {
    return `${prefix}-${randomBytes(8).toString("hex")}`
}

const retention = (now: number) => new Date(now + RETENTION_MS)

export function auditRow(recorderId: string, now: number, row: Omit<RecorderAuditRecord, "id" | "recorderId" | "at" | "expireAt">): RecorderAuditRecord {
    // Sortable by time: au-<epoch ms, 15 digits>-<random>.
    const id = `au-${String(now).padStart(15, "0")}-${randomBytes(4).toString("hex")}`
    return { id, recorderId, at: new Date(now).toISOString(), expireAt: retention(now), ...row }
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

/** The tenants (of `tenants`) where `uid` is at least `min`. */
async function tenantsWhere(db: Firestore, uid: string, tenants: string[], min: "admin" | "band_leader"): Promise<Set<string>> {
    const out = new Set<string>()
    for (const t of tenants) {
        if (!isValidOrgId(t)) continue
        if (hasTenantRole(await getTenantAccess(uid, t, { db }), min)) out.add(t)
    }
    return out
}

// ── the recorder's state, read in one go ──────────────────────────────────

/** The recorder says it is recording now (last heartbeat). */
export function isRecording(r: Recorder): boolean {
    return r.recording === true || r.state === "recording"
}

/** A tenant id, only when the recorder lists it. */
function listed(r: Recorder, t: unknown): string | null {
    return typeof t === "string" && Array.isArray(r.tenants) && r.tenants.includes(t) ? t : null
}

type Reader = <T extends DocumentReference | Query>(x: T) => Promise<T extends Query ? FirebaseFirestore.QuerySnapshot : FirebaseFirestore.DocumentSnapshot>

function readerFor(tx: Transaction | null): Reader {
    return ((x: DocumentReference | Query) => (tx ? tx.get(x as DocumentReference) : x.get())) as Reader
}

export interface RecorderState {
    recorder: Recorder
    control: RecorderControl
    /** Open, unexpired requests (any tenant). */
    openRequests: StoredRecordRequest[]
    /** Open, unexpired actions (any tenant). */
    openActions: StoredRecorderAction[]
    /** Start requests that hold the recorder: open and unexpired, or started and not yet superseded by an idle heartbeat. */
    holdingStarts: StoredRecordRequest[]
    /** Tenants holding the recorder. */
    holders: Set<string>
    /** Recording now: heartbeat, a live session or a started start. */
    recordingActive: boolean
    /** Recording by the heartbeat, but nobody can tell for whom. */
    unknownRecording: boolean
    /** nextRecordingAt within 30 minutes either side of now. */
    nextSoon: boolean
    /** The tenant of that next recording, or null when unknown. */
    nextOwner: string | null
}

/** Read everything a control decision needs, through `tx` when given (then every read is part of it). */
export async function readRecorderState(db: Firestore, tx: Transaction | null, recorderId: string, now: number): Promise<RecorderState | null> {
    const read = readerFor(tx)
    const reqs = recorderSub(db, recorderId, REQUESTS)
    const [recSnap, ctlSnap, sessSnap, openReqSnap, startedReqSnap, openActSnap] = await Promise.all([
        read(db.collection(RECORDERS).doc(recorderId)),
        read(recorderControlRef(db, recorderId)),
        read(db.collection(SERVICE_RECORDINGS).where("recorderId", "==", recorderId).where("state", "==", "recording")),
        read(reqs.where("status", "==", "open")),
        read(reqs.where("status", "==", "started")),
        read(recorderSub(db, recorderId, ACTIONS).where("status", "==", "open")),
    ])
    if (!recSnap.exists) return null
    const recorder = { ...(recSnap.data() as Recorder), id: recorderId }
    const control = (ctlSnap.exists ? ctlSnap.data() : {}) as RecorderControl

    // A fresh heartbeat that says "not recording" outranks stale state.
    const hb = recorder.lastHeartbeatAt ? Date.parse(recorder.lastHeartbeatAt) : NaN
    const hbNow = isRecording(recorder)
    const idleSince = (t: string | undefined) => {
        const ms = t ? Date.parse(t) : NaN
        return Number.isFinite(hb) && !hbNow && now - hb < FRESH_HEARTBEAT_MS && Number.isFinite(ms) && hb > ms
    }

    // Live sessions, by the server's own creation time, never the device's startedAt.
    const sessions = sessSnap.docs.map((d) => d.data() as ServiceRecording).filter((s) => !idleSince(s.createdAt))
    const openRequests = openReqSnap.docs.map((d) => d.data() as StoredRecordRequest).filter((r) => r.expiresAt > now)
    const started = startedReqSnap.docs.map((d) => d.data() as StoredRecordRequest).filter((r) => r.kind === "start" && !idleSince(r.ackedAt))
    const holdingStarts = [...openRequests.filter((r) => r.kind === "start"), ...started]
    const openActions = openActSnap.docs.map((d) => d.data() as StoredRecorderAction).filter((a) => a.expiresAt > now)

    const holders = new Set<string>()
    for (const s of sessions) {
        const o = listed(recorder, s.orgId)
        if (o) holders.add(o)
    }
    for (const r of holdingStarts) {
        const o = listed(recorder, r.orgId)
        if (o) holders.add(o)
    }
    const hbOwner = hbNow ? listed(recorder, control.recordingOrgId) : null
    if (hbOwner) holders.add(hbOwner)

    const recordingActive = hbNow || sessions.length > 0 || started.length > 0
    const unknownRecording = hbNow && !hbOwner && sessions.length === 0 && started.length === 0
    const next = recorder.nextRecordingAt ? Date.parse(recorder.nextRecordingAt) : NaN
    const nextSoon = Number.isFinite(next) && Math.abs(next - now) <= BUSY_WINDOW_MS
    return {
        recorder,
        control,
        openRequests,
        openActions,
        holdingStarts,
        holders,
        recordingActive,
        unknownRecording,
        nextSoon,
        nextOwner: nextSoon ? listed(recorder, control.nextRecordingOrgId) : null,
    }
}

function bumpControl(tx: Transaction, db: Firestore, recorderId: string, control: RecorderControl, now: number) {
    tx.set(recorderControlRef(db, recorderId), { seq: (control.seq ?? 0) + 1, updatedAt: new Date(now).toISOString() }, { merge: true })
}

const subset = (a: Iterable<string>, b: Set<string>) => [...a].every((x) => b.has(x))

// ── reading recorders ─────────────────────────────────────────────────────

import type { RecorderSummary } from "@/types/service-recording"
export type { RecorderSummary }

export function summarize(r: Recorder, control: RecorderControl, org: string): RecorderSummary {
    const owner = isRecording(r) ? listed(r, control.recordingOrgId) : null
    const nextOwner = r.nextRecordingAt ? listed(r, control.nextRecordingOrgId) : null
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
        recordingIsYours: owner ? owner === org : null,
        nextRecordingIsYours: nextOwner ? nextOwner === org : null,
    }
}

async function controlOf(db: Firestore, recorderId: string): Promise<RecorderControl> {
    const s = await recorderControlRef(db, recorderId).get()
    return (s.exists ? s.data() : {}) as RecorderControl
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
    const out = await Promise.all(snap.docs.map(async (d) => summarize({ ...(d.data() as Recorder), id: d.id }, await controlOf(db, d.id), org)))
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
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

/**
 * A request as the recorder itself receives it (config poll only). A stop also
 * carries `stopFor`: the other tenants whose recording the requester was
 * authorised to stop, taken only from the stored, server-computed field and
 * kept only for tenants this recorder lists. Never in a leader's view of the
 * request (`toWireRequest`), which must not name another tenant.
 */
export function toDeviceRequest(d: StoredRecordRequest, recorderTenants: readonly string[]): RecorderRequest {
    const wire = toWireRequest(d)
    if (d.kind !== "stop" || !Array.isArray(d.stopFor)) return wire
    const listed = new Set(recorderTenants)
    const stopFor = [...new Set(d.stopFor)].filter((t): t is string => typeof t === "string" && t !== d.orgId && listed.has(t))
    return stopFor.length ? { ...wire, stopFor } : wire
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
    const [state, auditSnap] = await Promise.all([
        readRecorderState(db, null, id, now),
        recorderSub(db, id, AUDIT).where("orgId", "==", org).orderBy("at", "desc").limit(AUDIT_SHOWN).get(),
    ])
    const audit = auditSnap.docs.map((d) => {
        const { expireAt: _drop, ...row } = d.data() as RecorderAuditRecord
        return row as RecorderAuditRecord
    })
    return {
        ok: true,
        status: {
            recorder: summarize(found.recorder, state?.control ?? {}, org),
            openRequests: (state?.openRequests ?? []).filter((r) => r.orgId === org).map(toWireRequest),
            openActions: (state?.openActions ?? []).filter((a) => a.orgId === org).map(toWireAction),
            audit,
        },
    }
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

type Decision<T> = { refuse: OpFail; audit?: never } | ({ refuse?: never } & T)

function decideRequest(st: RecorderState, input: RecordRequestInput, leaderOf: Set<string>): Decision<{ stopFor: string[] }> {
    const others = [...st.holders].filter((t) => t !== input.org)
    if (input.kind === "start") {
        if (others.length || st.unknownRecording) {
            return { refuse: fail("recorder_busy_other_tenant", 409, "The recorder is in use by another organization. Try again when that recording has ended.") }
        }
        const own = st.holdingStarts.find((r) => r.orgId === input.org)
        if (own) return { refuse: fail("request_open", 409, "A start for this organization is already waiting or running.", { requestId: own.id }) }
        return { stopFor: [] }
    }
    // stop
    const need = st.unknownRecording ? st.recorder.tenants : others
    if (!subset(need, leaderOf)) {
        return { refuse: fail("not_your_recording", 409, "The recorder is recording for another organization. Only that organization's band leaders can stop it.") }
    }
    const dup = st.openRequests.find((r) => r.kind === "stop" && r.orgId === input.org)
    if (dup) return { refuse: fail("request_open", 409, "A stop for this organization is already waiting for the recorder.", { requestId: dup.id }) }
    return { stopFor: need.filter((t) => t !== input.org) }
}

/**
 * Leaves a start or stop request for the recorder. The caller has already
 * passed `checkAccess(..., "leader")` (or "admin" from MCP). The recorder must
 * be active and list `org`; a setlist must be `org`'s and not deleted. One
 * open-or-started start per recorder across tenants; a start or stop against
 * another tenant's hold is refused. Expires in 2 minutes.
 */
export async function createRecordRequest(db: Firestore, input: RecordRequestInput): Promise<Op<{ request: RecorderRequest; dryRun: boolean }>> {
    const found = await recorderForTenant(db, input.recorderId, input.org)
    if (!found.ok) return found
    const recorderId = found.recorder.id
    if (input.kind === "stop" && (input.setlistId !== undefined || input.name !== undefined)) {
        return fail("invalid_argument", 400, "setlistId and name go with a start request only.")
    }
    if (input.name !== undefined && !RecordingNameSchema.safeParse(input.name).success) {
        return fail("invalid_argument", 400, "A name may use letters, digits, spaces and - _ . , ' ( ) & only, at most 80.")
    }
    if (input.setlistId !== undefined) {
        if (!SETLIST_ID_RE.test(input.setlistId)) return fail("setlist_not_found", 404, "No such setlist in this organization.")
        const s = await db.collection("setlists").doc(input.setlistId).get()
        const d = s.exists ? (s.data() as Record<string, unknown>) : null
        if (!d || d.orgId !== input.org || d.deletedAt) return fail("setlist_not_found", 404, "No such setlist in this organization.")
    }
    // Rights in the recorder's other tenants matter only for a cross-tenant stop.
    const leaderOf = input.kind === "stop" ? await tenantsWhere(db, input.uid, found.recorder.tenants, "band_leader") : new Set([input.org])

    const createdAt = new Date(input.now).toISOString()
    const stored: StoredRecordRequest = {
        id: newId("rq"),
        orgId: input.org,
        recorderId,
        kind: input.kind,
        ...(input.setlistId ? { setlistId: input.setlistId } : {}),
        ...(input.name ? { name: RecordingNameSchema.parse(input.name) } : {}),
        requestedBy: input.uid,
        via: input.via,
        createdAt,
        expiresAt: input.now + REQUEST_TTL_MS,
        status: "open",
        expireAt: retention(input.now),
    }

    const run = async (tx: Transaction | null): Promise<OpFail | null> => {
        const st = await readRecorderState(db, tx, recorderId, input.now)
        if (!st) return fail("not_found", 404, "No recorder with that id records for this organization.")
        if (st.recorder.status !== "active") return fail("recorder_not_active", 409, "The recorder is not paired and active.", { recorderStatus: st.recorder.status })
        const d = decideRequest(st, input, leaderOf)
        if (d.refuse) return d.refuse
        if (!tx) return null
        if (d.stopFor.length) stored.stopFor = d.stopFor
        bumpControl(tx, db, recorderId, st.control, input.now)
        tx.create(recorderSub(db, recorderId, REQUESTS).doc(stored.id), stored)
        const row = { event: "requested" as const, item: "request" as const, itemId: stored.id, what: input.kind, by: input.uid }
        const a = auditRow(recorderId, input.now, { orgId: input.org, ...row })
        tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
        // A stop against another tenant's recording is on that tenant's record too.
        for (const owner of d.stopFor) {
            const b = auditRow(recorderId, input.now, { orgId: owner, ...row, actingFrom: input.org })
            tx.set(recorderSub(db, recorderId, AUDIT).doc(b.id), b)
        }
        return null
    }
    const refused = input.dryRun ? await run(null) : await db.runTransaction((tx) => run(tx))
    if (refused) return refused
    return { ok: true, request: toWireRequest(stored), dryRun: !!input.dryRun }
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

export type BusyReason = "recording" | "start_pending" | "recording_soon"

const BUSY_TEXT: Record<BusyReason, string> = {
    recording: "Refused: the recorder is recording. Pass override: true only if you mean to interrupt the recording; it counts only from an admin of every organization affected.",
    start_pending: "Refused: a recording is about to start on this recorder. Pass override: true only if you mean to risk it; it counts only from an admin of every organization affected.",
    recording_soon:
        "Refused: the recorder's next recording starts within 30 minutes. Pass override: true only if you mean to risk it; it counts only from an admin of every organization affected.",
}

/**
 * Whether a disruptive action may go now: busy when anyone holds the recorder,
 * it records for nobody-knows-whom, or its next recording is within 30
 * minutes. Then only an override by an admin of EVERY affected tenant (all
 * holders, plus the next owner when that is soon; every listed tenant when
 * an owner is unknown) lets it through.
 */
function decideDisruptive(st: RecorderState, override: boolean, adminOf: Set<string>): { busy: BusyReason | null; overrideFor: string[] } {
    const affected = new Set(st.holders)
    if (st.unknownRecording || (st.nextSoon && !st.nextOwner)) for (const t of st.recorder.tenants) affected.add(t)
    if (st.nextOwner) affected.add(st.nextOwner)
    const busy: BusyReason | null =
        st.recordingActive || st.unknownRecording ? "recording" : st.holders.size ? "start_pending" : st.nextSoon ? "recording_soon" : null
    if (!busy) return { busy: null, overrideFor: [] }
    if (override && subset(affected, adminOf)) return { busy: null, overrideFor: [...affected] }
    return { busy, overrideFor: [] }
}

/**
 * Leaves an admin action for the recorder. The caller has already passed
 * `checkAccess(..., "admin")`. `reprocess` needs a service recording of this
 * recorder and this tenant; no other action takes one. Restarts, reboot and
 * update are refused (409 recorder_busy, and an audit row) while busy, unless
 * overridden as above. At most 5 open per recorder; each expires in 10 minutes.
 */
export async function createAdminAction(db: Firestore, input: AdminActionInput): Promise<Op<{ action: RecorderAction; dryRun: boolean }>> {
    const found = await recorderForTenant(db, input.recorderId, input.org)
    if (!found.ok) return found
    const recorderId = found.recorder.id

    if (input.action === "reprocess") {
        const id = input.serviceRecordingId
        if (!id) return fail("invalid_argument", 400, "reprocess needs serviceRecordingId.")
        const nf = fail("recording_not_found", 404, "No service recording with that id from this recorder for this organization.")
        if (!SERVICE_RECORDING_ID_RE.test(id)) return nf
        const s = await db.collection(SERVICE_RECORDINGS).doc(id).get()
        const d = s.exists ? (s.data() as ServiceRecording) : null
        if (!d || d.recorderId !== recorderId || d.orgId !== input.org) return nf
        // A released service is not processed again: a re-sent manifest would take it back to processed and drop its public links.
        if (d.state === "released") return fail("invalid_argument", 409, "This service is released; it cannot be reprocessed.")
    } else if (input.serviceRecordingId !== undefined) {
        return fail("invalid_argument", 400, "Only reprocess takes serviceRecordingId.")
    }

    const disruptive = DISRUPTIVE_ACTIONS.has(input.action)
    const wantsOverride = disruptive && input.override === true
    const adminOf = wantsOverride ? await tenantsWhere(db, input.uid, found.recorder.tenants, "admin") : new Set<string>()
    const createdAt = new Date(input.now).toISOString()
    const stored: StoredRecorderAction = {
        id: newId("ra"),
        orgId: input.org,
        recorderId,
        action: input.action,
        ...(input.serviceRecordingId ? { serviceRecordingId: input.serviceRecordingId } : {}),
        override: false,
        requestedBy: input.uid,
        via: input.via,
        createdAt,
        expiresAt: input.now + ACTION_TTL_MS,
        status: "open",
        expireAt: retention(input.now),
    }

    const run = async (tx: Transaction | null): Promise<OpFail | null> => {
        const st = await readRecorderState(db, tx, recorderId, input.now)
        if (!st) return fail("not_found", 404, "No recorder with that id records for this organization.")
        if (st.recorder.status !== "active") return fail("recorder_not_active", 409, "The recorder is not paired and active.", { recorderStatus: st.recorder.status })
        const d = disruptive ? decideDisruptive(st, wantsOverride, adminOf) : { busy: null, overrideFor: [] as string[] }
        if (d.busy) {
            const refusal = fail("recorder_busy", 409, BUSY_TEXT[d.busy], {
                reason: d.busy,
                ...(d.busy === "recording_soon" ? { nextRecordingAt: st.recorder.nextRecordingAt } : {}),
            })
            if (tx && !wantsOverride) {
                // A plain busy refusal is kept (it passed authorization and validation);
                // an override the caller had no right to is an authorization failure: no row.
                const a = auditRow(recorderId, input.now, { orgId: input.org, event: "refused", item: "action", what: input.action, by: input.uid, reason: d.busy })
                tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
                bumpControl(tx, db, recorderId, st.control, input.now)
            }
            return refusal
        }
        if (st.openActions.length >= MAX_OPEN_ACTIONS) {
            return fail("too_many_open_actions", 409, `The recorder already has ${MAX_OPEN_ACTIONS} actions waiting. Wait for it to collect them.`)
        }
        if (!tx) return null
        if (d.overrideFor.length) {
            stored.override = true
            stored.overrideFor = d.overrideFor
        }
        bumpControl(tx, db, recorderId, st.control, input.now)
        tx.create(recorderSub(db, recorderId, ACTIONS).doc(stored.id), stored)
        const row = { event: "requested" as const, item: "action" as const, itemId: stored.id, what: input.action, by: input.uid, override: stored.override }
        const a = auditRow(recorderId, input.now, { orgId: input.org, ...row })
        tx.set(recorderSub(db, recorderId, AUDIT).doc(a.id), a)
        // An override of another tenant's recording is on that tenant's record too.
        for (const owner of d.overrideFor.filter((t) => t !== input.org)) {
            const b = auditRow(recorderId, input.now, { orgId: owner, ...row, actingFrom: input.org })
            tx.set(recorderSub(db, recorderId, AUDIT).doc(b.id), b)
        }
        return null
    }
    // A refused real run still writes its audit row, so the transaction commits and the refusal is returned after.
    const refused = input.dryRun ? await run(null) : await db.runTransaction((tx) => run(tx))
    if (refused) return refused
    return { ok: true, action: toWireAction(stored), dryRun: !!input.dryRun }
}

// ── device side ───────────────────────────────────────────────────────────

/** Whether an open item may be handed to the recorder now (the delivery re-check). */
function deliverable(st: RecorderState, item: StoredRecordRequest | StoredRecorderAction, now: number): boolean {
    // Re-delivery limits.
    const deliveries = item.deliveries ?? 0
    if (deliveries > 0) {
        if ("action" in item && DELIVER_ONCE.has(item.action)) return false
        if (deliveries > MAX_REDELIVERIES) return false
        const last = item.lastDeliveredAt ? Date.parse(item.lastDeliveredAt) : 0
        if (now - last < REDELIVER_AFTER_MS) return false
    }
    const othersHolding = [...st.holders].filter((t) => t !== item.orgId)
    if ("kind" in item) {
        if (item.kind === "start") return othersHolding.length === 0 && !st.unknownRecording
        // A stop goes only when every other holder was authorised at creation;
        // when nobody knows whom it records for, that means every other tenant.
        const need = st.unknownRecording ? st.recorder.tenants.filter((t) => t !== item.orgId) : othersHolding
        return subset(need, new Set(item.stopFor ?? []))
    }
    if (!DISRUPTIVE_ACTIONS.has(item.action)) return true
    // The same gate as at creation (recording, a waiting start, or a recording
    // within 30 minutes): held unless the override accepted then covers
    // everyone affected now.
    return decideDisruptive(st, !!item.override, new Set(item.overrideFor ?? [])).busy === null
}

/**
 * For the recorder's config poll: its open, unexpired items for the tenants
 * given (feature on) that pass the delivery re-check. Each delivery is marked
 * (`deliveredAt`, `lastDeliveredAt`, `deliveries`) in the same transaction.
 * A held item is not delivered and not expired early; it expires on time.
 */
export async function openItemsForRecorder(
    db: Firestore,
    recorderId: string,
    tenants: string[],
    now: number,
): Promise<{ requests: RecorderRequest[]; actions: RecorderAction[] }> {
    const allowed = new Set(tenants)
    const at = new Date(now).toISOString()
    return db.runTransaction(async (tx) => {
        const st = await readRecorderState(db, tx, recorderId, now)
        if (!st) return { requests: [], actions: [] }
        const byTime = <T extends { createdAt: string }>(a: T, b: T) => a.createdAt.localeCompare(b.createdAt)
        const reqs = st.openRequests.filter((r) => allowed.has(r.orgId) && deliverable(st, r, now)).sort(byTime)
        const acts = st.openActions.filter((a) => allowed.has(a.orgId) && deliverable(st, a, now)).sort(byTime)
        const mark = (sub: typeof REQUESTS | typeof ACTIONS, d: StoredRecordRequest | StoredRecorderAction) =>
            tx.update(recorderSub(db, recorderId, sub).doc(d.id), {
                ...(d.deliveredAt ? {} : { deliveredAt: at }),
                lastDeliveredAt: at,
                deliveries: (d.deliveries ?? 0) + 1,
            })
        for (const r of reqs) mark(REQUESTS, r)
        for (const a of acts) mark(ACTIONS, a)
        if (reqs.length || acts.length) bumpControl(tx, db, recorderId, st.control, now)
        return { requests: reqs.map((r) => toDeviceRequest(r, st.recorder.tenants)), actions: acts.map(toWireAction) }
    })
}

export interface AckInput {
    kind: "request" | "action"
    id: string
    status: RecorderAckStatus
    message?: string
}

/**
 * The recorder reports on one of ITS items: the item is looked up under its
 * own `recorders/{id}`, so another recorder's item is simply not found. Only
 * a delivered item can be acked. An open item takes any status if it was
 * delivered before it expired; a `started` one may then be finished
 * (`done`/`failed`) once. Anything else is 409.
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
            const delivered = d.deliveredAt ? Date.parse(d.deliveredAt) : NaN
            if (!(delivered < d.expiresAt)) {
                return now >= d.expiresAt || Number.isFinite(delivered)
                    ? fail("expired", 409, "The item expired before it was collected.")
                    : fail("not_delivered", 409, "The item was never delivered to this recorder.")
            }
        } else if (d.status === "expired") {
            return fail("expired", 409, "The item expired before it was collected.")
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
 * line redacted (with the line before it, for a token split across two) then
 * cut to 400 characters, tagged with `tenant` when given, the newest 1,000
 * kept, and the oldest dropped further if the document would pass 600 KB.
 */
export async function appendLogs(
    db: Firestore,
    recorderId: string,
    source: RecorderLogSource,
    lines: string[],
    tenant: string | undefined,
    now: number,
): Promise<{ stored: number; kept: number }> {
    const clean: RecorderLogLine[] = redactLines(lines).map((l) => ({ text: l.length > LOG_LINE_MAX ? l.slice(0, LOG_LINE_MAX) : l, ...(tenant ? { tenant } : {}) }))
    const ref = recorderSub(db, recorderId, LOGS).doc(source)
    const updatedAt = new Date(now).toISOString()
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const prevRaw = snap.exists ? ((snap.data() as { lines?: unknown[] }).lines ?? []) : []
        const prev = prevRaw.map((l) => (typeof l === "string" ? { text: l } : (l as RecorderLogLine)))
        let next = [...prev, ...clean].slice(-LOG_KEEP_LINES)
        const size = (l: RecorderLogLine) => utf8Bytes(l.text) + (l.tenant?.length ?? 0) + 24
        let bytes = next.reduce((n, l) => n + size(l), 0)
        let drop = 0
        while (bytes > LOG_DOC_MAX_BYTES && drop < next.length) bytes -= size(next[drop++])
        if (drop) next = next.slice(drop)
        const doc: RecorderLogDoc = { source, lines: next, updatedAt }
        tx.set(ref, doc)
        return { stored: clean.length, kept: next.length }
    })
}

/** The stored lines for one source that are untagged or tagged with `org`, newest last, at most `limit` (≤ 300). */
export async function readRecorderLogs(
    db: Firestore,
    recorderId: string,
    source: RecorderLogSource,
    org: string,
    limit: number,
): Promise<{ lines: string[]; updatedAt: string | null }> {
    const snap = await recorderSub(db, recorderId, LOGS).doc(source).get()
    if (!snap.exists) return { lines: [], updatedAt: null }
    const d = snap.data() as RecorderLogDoc
    const n = Math.max(1, Math.min(LOG_READ_MAX, Math.floor(limit)))
    const mine = ((d.lines ?? []) as Array<RecorderLogLine | string>)
        .map((l): RecorderLogLine => (typeof l === "string" ? { text: l } : l))
        .filter((l) => !l.tenant || l.tenant === org)
        .map((l) => l.text)
    // Lines were redacted on the way in; redact again on the way out in case a pattern was added since.
    return { lines: redactLines(mine.slice(-n)), updatedAt: d.updatedAt ?? null }
}
