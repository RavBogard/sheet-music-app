import type { NextRequest } from "next/server"
import { z } from "zod"

import { getFirestore } from "@/lib/firebase-admin"
import { authenticateRecorder, deviceError, deviceJson, readCappedJson } from "@/lib/service-recordings/device-auth"
import { anyTenantOn } from "@/lib/service-recordings/device-routes"
import { ACK_MESSAGE_MAX, ackItem } from "@/lib/service-recordings/ops"
import { RECORDER_ACK_STATUSES } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const MAX_BODY = 8 * 1024
const Body = z
    .object({
        kind: z.enum(["request", "action"]),
        id: z.string().max(64),
        status: z.enum(RECORDER_ACK_STATUSES),
        // Longer messages are accepted and cut to 500 characters (after redaction).
        message: z.string().max(ACK_MESSAGE_MAX * 8).optional(),
    })
    .strict()

/**
 * POST /api/recorder/ack {kind: request|action, id, status: started|done|failed|refused, message?}
 *
 * The recorder reports on an item it collected. Only the recorder that owns
 * the item can find it (404 otherwise); an expired or already-acked item is
 * 409. A `started` item may be finished once with done or failed. The message
 * is redacted and cut to 500 characters, and the ack is kept as an audit row.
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

    const out = await ackItem(getFirestore(), recorder.id, parsed.data, Date.now())
    if (!out.ok) return deviceJson({ error: out.code, ...(out.extra ?? {}) }, out.status)
    return deviceJson({ ok: true, status: out.status })
}
