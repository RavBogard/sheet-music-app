import { randomUUID } from "node:crypto"

import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import {
    authenticateRecorder,
    deviceError,
    deviceJson,
    readCappedJson,
    requireRecorderTenant,
} from "@/lib/service-recordings/device-auth"
import { SERVICE_RECORDING_ID_RE, MAX_CHANNEL } from "@/lib/service-recordings/media"
import { SERVICE_RECORDINGS, nowIso, recorderLimitsRef, visibilityFor } from "@/lib/service-recordings/store"
import { sha256Hex } from "@/lib/service-recordings/tokens"
import type { RecorderLimits, ServiceRecording, ServiceRecordingState } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 32 * 1024
const isoTime = z.string().max(40).refine((s) => !Number.isNaN(Date.parse(s)), "iso time")
const tenant = z.string().max(40)

const Channel = z
    .object({
        number: z.number().int().min(1).max(MAX_CHANNEL),
        name: z.string().trim().min(1).max(40),
        inputId: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
        kept: z.boolean(),
    })
    .strict()

const Start = z
    .object({
        action: z.literal("start"),
        tenant,
        /** The recorder's own id for this take; a retried start returns the same session. */
        sessionKey: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/).optional(),
        setlistId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).optional(),
        eventDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        serviceType: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/).optional(),
        name: z.string().trim().min(1).max(200),
        startedAt: isoTime,
        channels: z
            .array(Channel)
            .max(MAX_CHANNEL)
            .refine((cs) => new Set(cs.map((c) => c.number)).size === cs.length, "channel numbers repeat"),
    })
    .strict()

const Update = z
    .object({
        action: z.literal("update"),
        tenant,
        serviceRecordingId: z.string().regex(SERVICE_RECORDING_ID_RE),
        endedAt: isoTime.optional(),
        state: z.enum(["uploaded", "failed"]).optional(),
        failReason: z.string().trim().min(1).max(500).optional(),
    })
    .strict()
    .refine((b) => b.state !== "failed" || b.failReason !== undefined, "failReason required")

const Body = z.union([Start, Update])

/** A recorder may hold this many sessions in `recording` at once… */
const MAX_OPEN_SESSIONS = 3
/** …and start this many in any rolling 24 hours. */
const MAX_STARTS_PER_DAY = 20
const START_WINDOW_MS = 24 * 60 * 60 * 1000

/** Which states a recorder may move a session out of, and to. */
const MAY_MOVE: Partial<Record<ServiceRecordingState, ServiceRecordingState[]>> = {
    recording: ["recording", "uploaded", "failed"],
    uploaded: ["uploaded", "failed"],
}

/**
 * POST /api/recorder/session
 *
 * `start`: opens a service recording for one of the recorder's tenants, in
 * state `recording`, with its channel list frozen. A setlist, when named,
 * must belong to that tenant. Visibility comes from the tenant's
 * recordingRelease (auto → public, members → members), never from the body.
 *
 * Caps per recorder: at most 3 sessions in `recording` at once and 20 starts
 * in any rolling 24 hours (429 too_many_open_sessions / too_many_starts).
 *
 * `update`: end time, and `uploaded` or `failed` (with a reason). Only the
 * recorder that started a session may update it; any other gets 404.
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
    const db = getFirestore()

    if (b.action === "start") {
        if (b.setlistId) {
            const s = await db.collection("setlists").doc(b.setlistId).get()
            const d = s.exists ? (s.data() as Record<string, unknown>) : null
            if (!d || d.orgId !== b.tenant || d.deletedAt) return deviceError("setlist_not_found", 404)
        }
        const id = b.sessionKey
            ? `srec-${sha256Hex(`${recorder.id}:${b.sessionKey}`).slice(0, 20)}`
            : `srec-${sha256Hex(`${recorder.id}:${randomUUID()}`).slice(0, 20)}`
        const ref = db.collection(SERVICE_RECORDINGS).doc(id)
        const at = nowIso()
        const doc: ServiceRecording = {
            id,
            orgId: b.tenant,
            recorderId: recorder.id,
            ...(b.setlistId ? { setlistId: b.setlistId } : {}),
            eventDate: b.eventDate,
            ...(b.serviceType ? { serviceType: b.serviceType } : {}),
            name: b.name,
            startedAt: new Date(b.startedAt).toISOString(),
            state: "recording",
            visibility: visibilityFor(b.tenant),
            channels: b.channels.map((c) => ({ number: c.number, name: c.name, kept: c.kept, ...(c.inputId ? { inputId: c.inputId } : {}) })),
            chapters: [],
            counts: { stems: 0, bytes: 0 },
            createdAt: at,
            updatedAt: at,
        }
        const limitsRef = recorderLimitsRef(db, recorder.id)
        const openQuery = db
            .collection(SERVICE_RECORDINGS)
            .where("recorderId", "==", recorder.id)
            .where("state", "==", "recording")
            .limit(MAX_OPEN_SESSIONS)
        const result = await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref)
            if (snap.exists) {
                const prev = snap.data() as ServiceRecording
                // A retried start: same recorder, same tenant → the same session; it counts once.
                if (prev.recorderId === recorder.id && prev.orgId === b.tenant) return { id, created: false }
                return "session_conflict" as const
            }
            const open = await tx.get(openQuery)
            const limitsSnap = await tx.get(limitsRef)
            if (open.size >= MAX_OPEN_SESSIONS) return "too_many_open_sessions" as const
            const since = Date.now() - START_WINDOW_MS
            const starts = ((limitsSnap.exists ? (limitsSnap.data() as RecorderLimits).starts : null) ?? []).filter(
                (t) => Date.parse(t) > since,
            )
            if (starts.length >= MAX_STARTS_PER_DAY) return "too_many_starts" as const
            const nextLimits: RecorderLimits = { starts: [...starts, at] }
            tx.set(limitsRef, nextLimits)
            tx.create(ref, doc)
            return { id, created: true }
        })
        if (result === "session_conflict") return deviceError(result, 409)
        if (typeof result === "string") return deviceError(result, 429)
        return deviceJson({ serviceRecordingId: result.id, visibility: doc.visibility, created: result.created }, result.created ? 201 : 200)
    }

    const ref = db.collection(SERVICE_RECORDINGS).doc(b.serviceRecordingId)
    const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const cur = snap.exists ? (snap.data() as ServiceRecording) : null
        if (!cur || cur.recorderId !== recorder.id || cur.orgId !== b.tenant) return { ok: false, error: "not_found", status: 404 } as const
        // The box marks a session uploaded after its manifest was taken (slice C2): already past that, nothing to do.
        if ((cur.state === "processed" || cur.state === "released") && b.state !== "failed") return { ok: true, state: cur.state } as const
        const next = b.state ?? cur.state
        if (!(MAY_MOVE[cur.state] ?? []).includes(next)) return { ok: false, error: "state_locked", status: 409 } as const
        const patch: Record<string, unknown> = { state: next, updatedAt: nowIso() }
        if (b.endedAt) patch.endedAt = new Date(b.endedAt).toISOString()
        if (b.state === "failed") patch.failReason = b.failReason
        tx.update(ref, patch)
        return { ok: true, state: next } as const
    })
    if (!outcome.ok) return deviceError(outcome.error, outcome.status)
    return deviceJson({ serviceRecordingId: b.serviceRecordingId, state: outcome.state })
}
