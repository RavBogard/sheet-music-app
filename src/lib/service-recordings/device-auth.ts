import "server-only"

import { NextResponse, type NextRequest } from "next/server"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { requireFeature } from "@/lib/org/features"
import { isValidOrgId } from "@/lib/org/org-id"
import { checkRateLimit, checkUserRateLimit } from "@/lib/rate-limit"
import { RECORDERS, recorderAuthRef } from "@/lib/service-recordings/store"
import { deviceTokenHash, hashesEqual, parseDeviceToken } from "@/lib/service-recordings/tokens"
import type { Recorder, RecorderAuth } from "@/types/service-recording"

/**
 * Service recording: the device side of auth. A recorder sends
 * `Authorization: Bearer crrec_<recorderId>.<secret>`; the server hashes it,
 * compares (constant time) against `recorders/{id}/private/auth.tokenHash` and
 * requires `status === 'active'`.
 *
 * The two kinds of credential never cross: a device token is not a Firebase
 * ID token or an MCP bearer, so every non-device route refuses it; a Firebase
 * ID token or MCP bearer is not shaped like a device token, so every device
 * route refuses it before any lookup.
 */

export const FEATURE = "serviceRecordings" as const

export function deviceJson(body: unknown, status = 200): NextResponse {
    return NextResponse.json(body, { status, headers: { "cache-control": "no-store" } })
}

export function deviceError(code: string, status: number): NextResponse {
    return deviceJson({ error: code }, status)
}

export interface AuthedRecorder {
    recorder: Recorder
}

export async function authenticateRecorder(req: NextRequest): Promise<AuthedRecorder | NextResponse> {
    // Per client IP first, so a flood of forged tokens costs no lookups.
    const limited = await checkRateLimit(req, "recorderDevice")
    if (limited) return limited

    const header = req.headers.get("authorization") ?? ""
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : ""
    const parsed = token ? parseDeviceToken(token) : null
    if (!parsed) return deviceError("invalid_token", 401)

    if (!initAdmin()) return deviceError("server_not_ready", 503)
    const db = getFirestore()
    const [recSnap, authSnap] = await Promise.all([
        db.collection(RECORDERS).doc(parsed.recorderId).get(),
        recorderAuthRef(db, parsed.recorderId).get(),
    ])
    const recorder = recSnap.exists ? ({ ...(recSnap.data() as Recorder), id: parsed.recorderId }) : null
    const auth = authSnap.exists ? (authSnap.data() as RecorderAuth) : null
    const matches = auth?.tokenHash ? hashesEqual(deviceTokenHash(token), auth.tokenHash) : false
    if (!recorder || !matches || recorder.status !== "active") return deviceError("invalid_token", 401)

    const perDevice = await checkUserRateLimit(`recorder:${recorder.id}`, "recorderDevice")
    if (perDevice) return deviceJson({ error: "rate_limited" }, 429)

    return { recorder }
}

/**
 * The tenant a device call acts for, from its body. Refused (403) unless it is
 * one of the recorder's tenants; 404 when the feature is off for it.
 */
export async function requireRecorderTenant(recorder: Recorder, tenant: unknown): Promise<NextResponse | null> {
    if (!isValidOrgId(tenant) || !Array.isArray(recorder.tenants) || !recorder.tenants.includes(tenant)) {
        return deviceError("tenant_not_allowed", 403)
    }
    return requireFeature(tenant, FEATURE)
}

/**
 * Reads a JSON body of at most `maxBytes`. 413 when larger (by header or by
 * what arrived), 400 when it is not JSON. The body is read as a stream and
 * reading stops as soon as it passes the cap, so a body with no (or a false)
 * Content-Length is never buffered whole.
 */
export async function readCappedJson(req: NextRequest, maxBytes: number): Promise<{ data: unknown } | NextResponse> {
    const declared = Number(req.headers.get("content-length") ?? "0")
    if (Number.isFinite(declared) && declared > maxBytes) return deviceError("body_too_large", 413)
    const chunks: Uint8Array[] = []
    let total = 0
    if (req.body) {
        const reader = req.body.getReader()
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > maxBytes) {
                await reader.cancel().catch(() => {})
                return deviceError("body_too_large", 413)
            }
            chunks.push(value)
        }
    }
    const text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8")
    try {
        return { data: JSON.parse(text) as unknown }
    } catch {
        return deviceError("invalid_json", 400)
    }
}
