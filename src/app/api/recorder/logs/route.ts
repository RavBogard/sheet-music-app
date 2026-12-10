import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { authenticateRecorder, deviceError, deviceJson, readCappedJson } from "@/lib/service-recordings/device-auth"
import { anyTenantOn } from "@/lib/service-recordings/device-routes"
import { LOG_BYTES_PER_CALL, LOG_LINES_PER_CALL, appendLogs } from "@/lib/service-recordings/ops"
import { RECORDER_LOG_SOURCES } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const Body = z
    .object({
        source: z.enum(RECORDER_LOG_SOURCES),
        lines: z.array(z.string()).max(LOG_LINES_PER_CALL),
        /** The lines are about this tenant's session; it must be one of the recorder's tenants. */
        tenant: z.string().max(40).optional(),
    })
    .strict()

/**
 * POST /api/recorder/logs {source: agent|reaper|upload, lines[], tenant?}
 *
 * The recorder's recent log lines, kept server-only as a small rolling set
 * per source (the newest 1,000). At most 200 lines and 64 KB per call, with
 * its own limit (12 calls a minute per recorder). Every line is redacted
 * before it is stored (see redact.ts). Lines sent with `tenant` (one of the
 * recorder's tenants) are shown only to that tenant; untagged lines to all.
 */
export async function POST(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const off = await anyTenantOn(recorder)
    if (off) return off
    if (await checkUserRateLimit(`logs:${recorder.id}`, "recorderLogs")) return deviceError("rate_limited", 429)

    const read = await readCappedJson(req, LOG_BYTES_PER_CALL)
    if (read instanceof Response) return read
    const parsed = Body.safeParse(read.data)
    if (!parsed.success) return deviceError("invalid_body", 400)

    const tenant = parsed.data.tenant
    if (tenant !== undefined && !(Array.isArray(recorder.tenants) && recorder.tenants.includes(tenant))) return deviceError("tenant_not_allowed", 400)

    const out = await appendLogs(getFirestore(), recorder.id, parsed.data.source, parsed.data.lines, tenant, Date.now())
    return deviceJson({ ok: true, ...out })
}
