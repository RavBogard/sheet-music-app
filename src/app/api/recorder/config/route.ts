import type { NextRequest } from "next/server"

import { getFirestore } from "@/lib/firebase-admin"
import { authenticateRecorder, deviceError, deviceJson } from "@/lib/service-recordings/device-auth"
import { tenantsOn, todayUrlFor } from "@/lib/service-recordings/device-routes"
import { openItemsForRecorder } from "@/lib/service-recordings/ops"
import type { RecorderConfigResponse } from "@/types/service-recording"

export const dynamic = "force-dynamic"

/**
 * GET /api/recorder/config
 *
 * What the recorder needs to run: its name and site, and for each of its
 * tenants (feature on) the public today.json to poll, and the open, unexpired
 * start/stop requests and admin actions left for it (for those tenants only):
 * ids, kind or action word, and the checked ids each allows. Nothing else.
 */
export async function GET(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const on = await tenantsOn(recorder)
    if (!on.length) return deviceError("feature_off", 404)

    const items = await openItemsForRecorder(getFirestore(), recorder.id, on, Date.now())
    const body: RecorderConfigResponse = {
        recorderId: recorder.id,
        name: recorder.name,
        site: recorder.site,
        tenants: await Promise.all(on.map(async (tenant) => ({ tenant, todayUrl: await todayUrlFor(tenant) }))),
        requests: items.requests,
        actions: items.actions,
    }
    return deviceJson(body)
}
