import "server-only"

import { NextResponse } from "next/server"

import type { OpFail } from "@/lib/service-recordings/ops"

/** An ops refusal as a route answer: `{error, message, ...extra}` with its status, never cached. */
export function opError(f: OpFail): NextResponse {
    return NextResponse.json({ error: f.code, message: f.message, ...(f.extra ?? {}) }, { status: f.status, headers: { "cache-control": "no-store" } })
}
