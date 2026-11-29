import { createMcpHandler, McpServer, ProtocolError } from "@modelcontextprotocol/server"
import type { AuthInfo } from "@/lib/mcp/sdk"
import { VERCEL_BODY_LIMIT_BYTES } from "@/lib/mcp/tools/inline-file-limit"
import { logger } from "@/lib/logger"

/**
 * The MCP transport, in one place: `@modelcontextprotocol/server` 2.x's
 * `createMcpHandler`, which serves MCP revision 2026-07-28 (per-request `_meta`
 * envelope, `server/discover`) and, from the same factory, 2025-era clients
 * statelessly through `initialize` (2024-11-05 … 2025-11-25), exactly as the
 * SDK v1 + mcp-handler 1.x stack served them before.
 *
 * The handler verifies NOTHING itself (no token, no Host, no Origin). Every
 * caller of `createMcpTransport` puts its own bearer verification in front
 * and passes the verified AuthInfo explicitly (build-handler.ts,
 * platform/handler.ts). Nothing here reads auth from the request.
 *
 * What this file decides, each with its reason:
 *
 *   - The exact address. The SDK does not route by path (it serves whatever it
 *     is handed); mcp-handler 1.x answered 404 "Not found" anywhere but
 *     `<basePath>/mcp`, AFTER auth. So a path that is not `endpoint` gets that
 *     same 404 here, in the same place in the chain.
 *   - `listChanged: false` on every capability the server advertises. Nothing
 *     here ever sends a list_changed notice (serverless, no shared bus), and
 *     with the bit advertised a 2026 client holds a `subscriptions/listen`
 *     stream open to the function limit and reconnects it forever. With every
 *     bit false the SDK's listen router acknowledges with `notifications: {}`
 *     and closes the stream at once.
 *   - `tools/list` cache hint `{ ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "private" }`
 *     on the 2026 wire (2025 responses never carry cache fields).
 *   - The request body limit: the SDK's default is 4 MiB; Vercel's own limit
 *     (4.5 MB, inline-file-limit.ts) was the only one on the v1 stack, and the
 *     inline upload tools are sized against it. Same limit, so a call that
 *     reached a tool before still does.
 *   - `onerror` logs what the SDK could not serve (a server factory or
 *     registration that threw, an internal error behind a bare 500) through
 *     the repo's logger: the surface, the tenant, `error.name` and
 *     `error.message`, nothing else (never headers, bodies, tool arguments or
 *     tokens). A REFUSED request is not logged (a protocol error answered to
 *     the caller, or the SDK's "Rejected inbound request …" note), because
 *     those messages can carry caller-supplied header values and the caller
 *     already has the answer; the v1 stack logged none of them either.
 */

/**
 * How long a 2026-era client may keep a `tools/list` answer before asking
 * again: 5 minutes.
 *
 * What changes a tool list here: a deploy (a tool added or retired), a tenant's
 * feature switches (set_tenant_features: feature tools drop out), a tenant's
 * config (instructions; tenant-dispatch.ts re-plans on every request), and the
 * bearer (crl_read_ and other scoped lists, hence `cacheScope: "private"`, one
 * cache per authorization context). Of these only the feature switch is a
 * thing a person flips and then looks for, and five minutes is the longest a
 * band leader should wait to see a tool appear; a deploy is rarer than that.
 * Nothing about access rides on the list: every call is re-checked on the
 * server (tool-access, the feature gate, the tenant pin, the crl_read_ gate),
 * so a stale list can only show a tool that then refuses, or hide one for at
 * most five minutes. A refetch costs one cheap request per client per five
 * minutes.
 */
export const TOOLS_LIST_TTL_MS = 5 * 60_000

export interface TransportOptions {
    /** The exact pathname this server answers on, e.g. "/api/mcp". */
    endpoint: string
    serverInfo: { name: string; version: string }
    instructions?: string
    /** Who is logged on a transport error: the surface and, on authoring, the tenant. */
    logContext: { surface: string; orgId?: string }
}

/** True for what the SDK reports when it REFUSES a request (answered to the caller; not logged). */
function isRefusal(error: Error): boolean {
    return error instanceof ProtocolError || /^Rejected /.test(error.message)
}

/** The transport's `onerror`: name and message only, with the surface and tenant. */
export function transportErrorLogger(ctx: { surface: string; orgId?: string }): (error: Error) => void {
    return (error: Error) => {
        if (isRefusal(error)) return
        logger.error("[mcp] transport error", {
            surface: ctx.surface,
            orgId: ctx.orgId ?? null,
            name: error.name,
            message: error.message,
        })
    }
}

/** A served MCP handler: the Request, and the AuthInfo our own code verified. */
export type ServedHandler = (req: Request, opts: { authInfo: AuthInfo }) => Promise<Response>

/** mcp-handler 1.x's 404 for any other path: "Not found", no content type. */
function notFound(): Response {
    return new Response(new TextEncoder().encode("Not found"), { status: 404 })
}

/** Every advertised list capability says it never changes (see the file comment). */
export function lockListChanged(server: McpServer): void {
    const caps = server.server.getCapabilities()
    const lock: Record<string, { listChanged: false }> = {}
    for (const key of ["tools", "resources", "prompts"] as const) {
        if (caps[key]) lock[key] = { listChanged: false }
    }
    if (Object.keys(lock).length > 0) server.server.registerCapabilities(lock)
}

export function createMcpTransport(register: (server: McpServer) => void, options: TransportOptions): ServedHandler {
    const handler = createMcpHandler(
        () => {
            const server = new McpServer(options.serverInfo, {
                ...(options.instructions ? { instructions: options.instructions } : {}),
                cacheHints: { "tools/list": { ttlMs: TOOLS_LIST_TTL_MS, cacheScope: "private" } },
            })
            register(server)
            lockListChanged(server)
            return server
        },
        { legacy: "stateless", maxRequestBodySize: VERCEL_BODY_LIMIT_BYTES, onerror: transportErrorLogger(options.logContext) },
    )
    return async (req, opts) => {
        if (new URL(req.url).pathname !== options.endpoint) return notFound()
        return handler.fetch(req, opts)
    }
}

/**
 * `Cache-Control: no-store` on every response a route sends (MCP answers,
 * 401/403 challenges, 404/405, gate refusals): they are per caller and never
 * to be kept by any cache in between. An SSE response also keeps
 * `no-transform`, so no proxy buffers or recompresses the stream. The body is
 * passed through untouched (never read), so streaming is unaffected.
 */
export function withNoStore(handler: (req: Request) => Promise<Response>): (req: Request) => Promise<Response> {
    return async (req: Request) => noStore(await handler(req))
}

export function noStore(res: Response): Response {
    const sse = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    const value = sse ? "no-store, no-transform" : "no-store"
    try {
        res.headers.set("cache-control", value)
        return res
    } catch {
        // A Response with immutable headers: rebuild it around the same body.
        const headers = new Headers(res.headers)
        headers.set("cache-control", value)
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }
}
