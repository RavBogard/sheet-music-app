import type { NextRequest } from "next/server"

import { getFirestore } from "@/lib/firebase-admin"
import { buildServiceBrief } from "@/lib/service-recordings/brief"
import { authenticateRecorder, deviceError, deviceJson, requireRecorderTenant } from "@/lib/service-recordings/device-auth"
import { anyTenantOn } from "@/lib/service-recordings/device-routes"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { SERVICE_RECORDINGS } from "@/lib/service-recordings/store"
import type { ServiceRecording } from "@/types/service-recording"

export const dynamic = "force-dynamic"

/**
 * GET /api/recorder/brief?service=<serviceRecordingId>
 *
 * The service brief the box cuts with (ServiceBrief): the service's own
 * setlist rows in the author's order (titles, song or other, song id when
 * bound), its service type, the setlist's rabbi as the speaker, the channel
 * names frozen on the service record, and the cues (none yet). Only for a
 * service this recorder started, for one of its tenants with the feature on;
 * any other id is 404. A service with no setlist answers a brief with no rows.
 */
export async function GET(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const off = await anyTenantOn(recorder)
    if (off) return off

    const id = req.nextUrl.searchParams.get("service") ?? ""
    if (!SERVICE_RECORDING_ID_RE.test(id)) return deviceError("invalid_query", 400)

    const db = getFirestore()
    const snap = await db.collection(SERVICE_RECORDINGS).doc(id).get()
    const svc = snap.exists ? ({ ...(snap.data() as ServiceRecording), id }) : null
    if (!svc || svc.recorderId !== recorder.id || !Array.isArray(recorder.tenants) || !recorder.tenants.includes(svc.orgId)) {
        return deviceError("not_found", 404)
    }
    const refused = await requireRecorderTenant(recorder, svc.orgId)
    if (refused) return refused

    return deviceJson(await buildServiceBrief(db, svc))
}
