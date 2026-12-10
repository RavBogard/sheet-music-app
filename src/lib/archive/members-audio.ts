import "server-only"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { hasFeature } from "@/lib/org/features"
import { requestOrg } from "@/lib/org/request-org"
import { isPlayable } from "@/lib/recordings/featured"
import { getServerUser } from "@/lib/server-auth"
import { recordingPrivateRef } from "@/lib/service-recordings/manifest"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { privateMediaBucket, signedReadUrl } from "@/lib/service-recordings/storage"
import type { RecordingPrivateMedia, ServiceRecording } from "@/types/service-recording"

/**
 * Service recording C2: where a member's player gets audio that has no public
 * copy. Decides everything for /api/archive/audio/[id]; null means 404.
 *
 * Who: a signed-in member of the host's tenant (the host comes from x-org-id,
 * set by the proxy), with the feature on. What: a recording of that tenant
 * (strict orgId, no default) that is playable and cut from a released service
 * of that tenant, or (`s-<service id>`) that service's whole mix. The object
 * is a stored name under that tenant's and that service's own prefix.
 */

export const MEMBERS_AUDIO_TTL_MS = 10 * 60 * 1000
const RECORDING_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

async function objectFor(orgId: string, id: string): Promise<string | null> {
    const db = getFirestore()
    if (id.startsWith("s-")) {
        const sid = id.slice(2)
        if (!SERVICE_RECORDING_ID_RE.test(sid)) return null
        const snap = await db.collection("service_recordings").doc(sid).get()
        const svc = snap.exists ? (snap.data() as ServiceRecording) : null
        if (!svc || svc.orgId !== orgId || svc.state !== "released") return null
        const object = svc.mix?.object
        return typeof object === "string" && object.startsWith(`${orgId}/service/${sid}/mix/`) ? object : null
    }
    if (!RECORDING_ID_RE.test(id)) return null
    const recSnap = await db.collection("recordings").doc(id).get()
    const rec = recSnap.exists ? (recSnap.data() as Record<string, unknown>) : null
    if (!rec || rec.orgId !== orgId || !isPlayable({ status: rec.status as never })) return null
    const sid = rec.serviceRecordingId
    if (typeof sid !== "string" || !SERVICE_RECORDING_ID_RE.test(sid)) return null
    const [svcSnap, mediaSnap] = await Promise.all([db.collection("service_recordings").doc(sid).get(), recordingPrivateRef(db, id).get()])
    const svc = svcSnap.exists ? (svcSnap.data() as ServiceRecording) : null
    if (!svc || svc.orgId !== orgId || svc.state !== "released") return null
    const media = mediaSnap.exists ? (mediaSnap.data() as RecordingPrivateMedia) : null
    if (!media || media.orgId !== orgId || media.serviceRecordingId !== sid) return null
    return typeof media.object === "string" && media.object.startsWith(`${orgId}/service/${sid}/clip/`) ? media.object : null
}

/** A signed URL for this member, or null (answered as 404). Never throws. */
export async function membersAudioTarget(id: string): Promise<string | null> {
    try {
        if (!id || id.length > 140) return null
        const { orgId } = await requestOrg()
        if (!(await hasFeature(orgId, "serviceRecordings"))) return null
        const user = await getServerUser()
        if (!user || !user.isMember || user.orgId !== orgId) return null
        const bucket = privateMediaBucket()
        if (!bucket || !initAdmin()) return null
        const object = await objectFor(orgId, id)
        if (!object) return null
        return await signedReadUrl(bucket, object, MEMBERS_AUDIO_TTL_MS)
    } catch {
        logger.warn("[archive] members audio lookup failed", { code: "members_audio_lookup_failed" })
        return null
    }
}
