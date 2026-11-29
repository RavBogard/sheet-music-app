// @vitest-environment node
/**
 * transport.ts's `onerror`: a server factory or registration that throws is
 * answered with a bare 500 (no detail in the body) and LOGGED through the
 * repo's logger with the surface, the tenant, error.name and error.message
 * only. A refused request is not logged (its message can carry caller-supplied
 * header values, and the caller already has the answer).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

const log = vi.hoisted(() => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }))
vi.mock("@/lib/logger", () => ({ logger: log }))

import { createMcpTransport } from "@/lib/mcp/transport"

const SECRET = "boom: registration failed near crl_live_should_never_be_logged"
const authInfo = { token: "crl_live_should_never_be_logged", clientId: "u", scopes: [], extra: { uid: "u", orgId: "brotherslazaroff" } }

function req(body: unknown, headers: Record<string, string> = {}): Request {
    return new Request("https://x.test/api/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify(body),
    })
}

const MODERN = {
    jsonrpc: "2.0",
    id: 1,
    method: "server/discover",
    params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
}
const LEGACY = {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } },
}

beforeEach(() => {
    log.error.mockClear()
    log.warn.mockClear()
})

describe("transport onerror", () => {
    const throwing = createMcpTransport(
        () => {
            throw new TypeError(SECRET)
        },
        { endpoint: "/api/mcp", serverInfo: { name: "t", version: "1" }, logContext: { surface: "authoring", orgId: "brotherslazaroff" } },
    )

    for (const [era, body, headers] of [
        ["2026-07-28", MODERN, { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" }],
        ["2025", LEGACY, {}],
    ] as const) {
        it(`${era}: a throwing factory is a bare 500, and one log line with surface, tenant, name and message only`, async () => {
            const res = await throwing(req(body, headers), { authInfo })
            expect(res.status).toBe(500)
            const text = await res.text()
            expect(text).not.toContain("boom")
            expect(text).not.toContain("crl_live_")
            expect(log.error).toHaveBeenCalledTimes(1)
            const [msg, ctx] = log.error.mock.calls[0]
            expect(msg).toBe("[mcp] transport error")
            expect(ctx).toEqual({ surface: "authoring", orgId: "brotherslazaroff", name: "TypeError", message: SECRET })
            // nothing from the request: no headers, body, token or arguments
            expect(Object.keys(ctx).sort()).toEqual(["message", "name", "orgId", "surface"])
        })
    }

    it("a refused request (header mismatch, unsupported revision) is not logged", async () => {
        const ok = createMcpTransport(() => undefined, {
            endpoint: "/api/mcp",
            serverInfo: { name: "t", version: "1" },
            logContext: { surface: "ops" },
        })
        const mismatch = await ok(req(MODERN, { "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list" }), { authInfo })
        expect(mismatch.status).toBe(400)
        const old = await ok(
            req({ ...MODERN, params: { _meta: { ...MODERN.params._meta, "io.modelcontextprotocol/protocolVersion": "2027-01-01" } } }, { "mcp-protocol-version": "2027-01-01", "mcp-method": "server/discover" }),
            { authInfo },
        )
        expect(old.status).toBe(400)
        expect(log.error).not.toHaveBeenCalled()
    })
})
