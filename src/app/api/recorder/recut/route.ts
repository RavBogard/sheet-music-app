import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import { authenticateRecorder, deviceError, deviceJson, readCappedJson } from "@/lib/service-recordings/device-auth"
import { anyTenantOn } from "@/lib/service-recordings/device-routes"
import { MAX_RECUT_REV, SERVICE_ITEM_ID_RE } from "@/lib/service-recordings/media"
import { ACK_MESSAGE_MAX } from "@/lib/service-recordings/ops"
import { reportRecut } from "@/lib/service-recordings/recut"
import { RECUT_STATUSES } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 8 * 1024
const Body = z
    .object({
        recordingId: z.string().regex(SERVICE_ITEM_ID_RE),
        rev: z.number().int().min(1).max(MAX_RECUT_REV),
        status: z.enum(RECUT_STATUSES),
        // Longer messages are accepted and cut to 500 characters (after redaction).
        message: z.string().max(ACK_MESSAGE_MAX * 8).optional(),
    })
    .strict()

/**
 * POST /api/recorder/recut {recordingId, rev, status: done|failed, message?}
 *
 * The recorder reports on a re-cut it collected from its heartbeat answer.
 * Only the recorder the request was left for can find it, and only for one of
 * its tenants with the feature on (404 otherwise; the tenant is the stored
 * request's, never the body's). A report for an older rev answers 200
 * `stale` and changes nothing. `done` needs the clip for exactly that rev
 * uploaded and completed (409 `upload_missing` otherwise); it points the item
 * at the new clip and clears its pending edit, and the item stays held.
 * `failed` is counted; the fifth marks the request failed. Every report is
 * kept as an audit row; the message is redacted and cut to 500 characters.
 */
export async function POST(req: NextRequest) {
    const authed = await authenticateRecorder(req)
    if (authed instanceof Response) return authed
    const { recorder } = authed
    const off = await anyTenantOn(recorder)
    if (off) return off

    const read = await readCappedJson(req, MAX_BODY)
    if (read instanceof Response) return read
    const parsed = Body.safeParse(read.data)
    if (!parsed.success) return deviceError("invalid_body", 400)

    const out = await reportRecut(getFirestore(), recorder, parsed.data, Date.now())
    if (!out.ok) return deviceError(out.code, out.status)
    return deviceJson({ ok: true, status: out.status, ...(out.stale ? { stale: true } : {}), ...(out.already ? { already: true } : {}) })
}
