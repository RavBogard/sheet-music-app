import type { NextRequest } from "next/server"

import { authenticateRecorder, deviceError, deviceJson } from "@/lib/service-recordings/device-auth"
import { tenantsOn, todayUrlFor } from "@/lib/service-recordings/device-routes"
import type { RecorderConfigResponse } from "@/types/service-recording"

export const dynamic = "force-dynamic"

/**
 * GET /api/recorder/config
 *
 * What the recorder needs to run: its name and site, and for each of its
 * tenants (feature on) the public today.json to poll. `requests` and
 * `actions` are seams for the next slice and are always empty.
 */
export async function GET(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const on = await tenantsOn(recorder)
    if (!on.length) return deviceError("feature_off", 404)

    const body: RecorderConfigResponse = {
        recorderId: recorder.id,
        name: recorder.name,
        site: recorder.site,
        tenants: await Promise.all(on.map(async (tenant) => ({ tenant, todayUrl: await todayUrlFor(tenant) }))),
        requests: [],
        actions: [],
    }
    return deviceJson(body)
}
