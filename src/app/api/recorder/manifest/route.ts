import type { NextRequest } from "next/server"

import { getFirestore } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { authenticateRecorder, deviceError, deviceJson, readCappedJson, requireRecorderTenant } from "@/lib/service-recordings/device-auth"
import { MANIFEST_MAX_BODY, ManifestBody, acceptManifest } from "@/lib/service-recordings/manifest"
import { releaseServiceRecording } from "@/lib/service-recordings/release"
import type { ManifestAnswer } from "@/types/service-recording-wire"

export const dynamic = "force-dynamic"

/**
 * POST /api/recorder/manifest (ServiceManifest)
 *
 * The box's account of a processed service: loudness, channels, chapters and
 * one item per clip. Validated whole (400 on any shape, cap, time or kind
 * problem); refused when the service is not this recorder's or not the named
 * tenant's (404), or when any object it names is not one this service
 * confirmed (422). On success the records are written in one transaction,
 * then the release rule runs. A release that could not finish its copies
 * answers 503 release_pending, so the box posts the same manifest again
 * later; the records it wrote stay as they are.
 */
export async function POST(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed

    const read = await readCappedJson(req, MANIFEST_MAX_BODY)
    if (read instanceof Response) return read
    const parsed = ManifestBody.safeParse(read.data)
    if (!parsed.success) return deviceError("invalid_body", 400)
    const m = parsed.data

    const refused = await requireRecorderTenant(recorder, m.tenant)
    if (refused) return refused

    const db = getFirestore()
    const accepted = await acceptManifest(db, recorder, m)
    if (!accepted.ok) return deviceError(accepted.error, accepted.status)

    const released = await releaseServiceRecording(db, m.serviceRecordingId)
    if (!released.ok) {
        if (released.error !== "superseded") {
            logger.warn("[recorder] manifest stored, release pending", { serviceRecordingId: m.serviceRecordingId, error: released.error })
            return deviceError("release_pending", 503)
        }
        const body: ManifestAnswer = { ok: true, state: "processed" }
        return deviceJson(body)
    }
    const body: ManifestAnswer = { ok: true, state: released.state }
    return deviceJson(body)
}
