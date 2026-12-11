import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { authenticateRecorder, deviceError, deviceJson, readCappedJson } from "@/lib/service-recordings/device-auth"
import { tenantsOn } from "@/lib/service-recordings/device-routes"
import { openRecutsForRecorder } from "@/lib/service-recordings/recut"
import { RECORDERS, nowIso, recorderControlRef } from "@/lib/service-recordings/store"
import type { RecorderHeartbeatAnswer, RecorderSelfCheck } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 16 * 1024
const word = z.string().max(64)
/** An ISO time within a year either side of now; null clears it. */
const nextAt = z
    .string()
    .max(40)
    .refine((v) => {
        const ms = Date.parse(v)
        return Number.isFinite(ms) && Math.abs(ms - Date.now()) <= 366 * 24 * 60 * 60 * 1000
    }, "iso time")
const Body = z
    .object({
        agentVersion: word.optional(),
        state: word.optional(),
        recording: z.boolean().optional(),
        nextRecordingAt: nextAt.nullable().optional(),
        recordingOrgId: z.string().max(40).nullable().optional(),
        nextRecordingOrgId: z.string().max(40).nullable().optional(),
        freeDiskBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        uploadQueue: z
            .object({ count: z.number().int().min(0).max(1_000_000), bytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) })
            .strict()
            .optional(),
        selfCheck: z
            .object({
                ok: z.boolean(),
                items: z.array(z.object({ name: word, ok: z.boolean(), detail: z.string().max(200).optional() }).strict()).max(32),
            })
            .strict()
            .optional(),
    })
    .strict()

/**
 * POST /api/recorder/heartbeat
 *
 * The recorder's status: version, state, disk, upload queue, last self-check,
 * and (slice A2a) whether it is recording and when it next will, and for which
 * of its tenants (each must be one it lists).
 * Recorder-level (no tenant in the body); answers 404 when the feature is off
 * for every tenant the recorder lists. Body capped at 16 KB, strings capped.
 * Its own limit: 6 a minute per recorder.
 *
 * The answer (slice E) carries the recorder's open re-cut requests for its
 * tenants with the feature on, oldest first, at most 10: ids, seconds and rev
 * only. None while this heartbeat says it is recording.
 */
export async function POST(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const on = await tenantsOn(recorder)
    if (!on.length) return deviceError("feature_off", 404)
    if (await checkUserRateLimit(`heartbeat:${recorder.id}`, "recorderHeartbeat")) return deviceError("rate_limited", 429)

    const read = await readCappedJson(req, MAX_BODY)
    if (read instanceof Response) return read
    const parsed = Body.safeParse(read.data)
    if (!parsed.success) return deviceError("invalid_body", 400)
    const b = parsed.data
    // Which tenant a recording is for must be one the recorder lists.
    for (const t of [b.recordingOrgId, b.nextRecordingOrgId]) {
        if (typeof t === "string" && !(recorder.tenants ?? []).includes(t)) return deviceError("tenant_not_allowed", 400)
    }

    const at = nowIso()
    const patch: Record<string, unknown> = { lastHeartbeatAt: at }
    if (b.agentVersion !== undefined) patch.agentVersion = b.agentVersion
    if (b.state !== undefined) patch.state = b.state
    if (b.recording !== undefined) patch.recording = b.recording
    if (b.nextRecordingAt !== undefined) patch.nextRecordingAt = b.nextRecordingAt === null ? null : new Date(b.nextRecordingAt).toISOString()
    if (b.freeDiskBytes !== undefined) patch.freeDiskBytes = b.freeDiskBytes
    if (b.uploadQueue !== undefined) patch.uploadQueue = b.uploadQueue
    if (b.selfCheck !== undefined) {
        const selfCheck: RecorderSelfCheck = { ok: b.selfCheck.ok, items: b.selfCheck.items, at }
        patch.lastSelfCheck = selfCheck
    }
    const db = getFirestore()
    // Which tenant a recording is for is server-only (private/control), never on the readable doc.
    const owners: Record<string, unknown> = {}
    if (b.recordingOrgId !== undefined) owners.recordingOrgId = b.recordingOrgId
    // A report of recording (or not) that names no owner clears the last one, so an old owner never sticks to a new recording.
    else if (b.recording !== undefined) owners.recordingOrgId = null
    if (b.nextRecordingOrgId !== undefined) owners.nextRecordingOrgId = b.nextRecordingOrgId
    if (Object.keys(owners).length) await recorderControlRef(db, recorder.id).set(owners, { merge: true })
    await db.collection(RECORDERS).doc(recorder.id).update(patch)
    // Re-cut delivery is extra: if its query fails, the heartbeat (clock check, last seen) still answers.
    let recuts: RecorderHeartbeatAnswer["recuts"] = []
    if (b.recording !== true) {
        try {
            recuts = await openRecutsForRecorder(db, recorder.id, on, Date.now())
        } catch {
            logger.warn("[recorder] heartbeat: re-cut lookup failed", { recorderId: recorder.id })
        }
    }
    const answer: RecorderHeartbeatAnswer = { ok: true, at, recuts }
    return deviceJson(answer)
}
