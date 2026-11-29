// @vitest-environment node
/**
 * Input validation moved from "the SDK validates, then zod-envelope-remap
 * rewrites its prose" to "the registration wrapper validates and returns the
 * envelope" (input-validation.ts). Proven here:
 *
 *   (a) the same bad requests, sent through the OLD pipeline (SDK validation +
 *       remap; withInputValidation mocked to the identity) and the NEW one, on
 *       the authoring (crc and brotherslazaroff), ops and platform servers,
 *       give the same status, content type and SSE framing, a byte-identical
 *       tool result (the `content[0].text` envelope agents parse, and the whole
 *       `result` object serialised), and a deep-equal JSON-RPC message.
 *
 *       The ONE byte difference, measured here: the remap rebuilt the message
 *       as `{jsonrpc, id, result}`, while the SDK serialises `{result,
 *       jsonrpc, id}`, so the old frame and the new frame list the same three
 *       keys in a different order. No JSON reader can see key order; the test
 *       pins exactly that difference and nothing else.
 *   (b) the new path does not depend on the SDK's "MCP error" text: with the
 *       remap switched off it still answers the envelope, and the module never
 *       mentions that text, while the old path without the remap shows it.
 *
 * The advertised tools/list entries are pinned separately, byte for byte, by
 * tool-list-schemas.golden.test.ts.
 */
import fs from "node:fs"
import path from "node:path"
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { z } from "zod"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => ({})),
    getAuth: vi.fn(() => ({ getUser: vi.fn(async () => ({ email: "po@example.test" })) })),
    getStorage: vi.fn(),
}))
const state = vi.hoisted(() => ({ orgId: "crc" as string, kind: null as string | null }))
vi.mock("@/lib/mcp/auth", () => ({
    verifyBearer: vi.fn(async () => ({
        uid: "u-val",
        tokenId: "tok",
        parentTokenId: null,
        orgId: state.orgId,
        kind: state.kind,
        allowedTools: null,
    })),
}))
vi.mock("@/lib/org/claims", () => ({ readOwners: vi.fn(async () => ["u-val"]) }))
vi.mock("@/lib/org/access", () => ({ listTenantMembers: vi.fn(async () => []) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

type Handler = (req: Request) => Promise<Response>
interface Pipeline {
    authoring: Handler
    ops: Handler
    platform: Handler
}

async function build(opts: { oldValidation: boolean; remap: boolean }): Promise<Pipeline> {
    vi.resetModules()
    vi.doUnmock("@/lib/mcp/input-validation")
    vi.doUnmock("@/lib/mcp/zod-envelope-remap")
    if (opts.oldValidation)
        vi.doMock("@/lib/mcp/input-validation", async (orig) => ({
            ...(await orig<typeof import("@/lib/mcp/input-validation")>()),
            withInputValidation: (s: unknown) => s,
        }))
    if (!opts.remap)
        vi.doMock("@/lib/mcp/zod-envelope-remap", async (orig) => ({
            ...(await orig<typeof import("@/lib/mcp/zod-envelope-remap")>()),
            wrapWithValidationRemap: (h: Handler) => h,
        }))
    const { buildMcpHandler } = await import("@/lib/mcp/build-handler")
    const { buildPlatformMcpHandler } = await import("@/lib/mcp/platform/handler")
    return {
        authoring: buildMcpHandler("authoring", "/api"),
        ops: buildMcpHandler("ops", "/api/ops"),
        platform: buildPlatformMcpHandler("/api/platform"),
    }
}

interface Case {
    label: string
    surface: keyof Pipeline
    path: string
    host?: string
    orgId: string
    kind: string | null
    params: Record<string, unknown>
}

const CASES: Case[] = [
    // authoring, crc: a missing required field, a wrong type, no arguments at all.
    { label: "authoring crc get_setlist {}", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: null, params: { name: "get_setlist", arguments: {} } },
    { label: "authoring crc get_setlist id:5", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: null, params: { name: "get_setlist", arguments: { id: 5 } } },
    { label: "authoring crc get_setlist (no arguments)", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: null, params: { name: "get_setlist" } },
    // a write tool for a read-only bearer: validation still answers before the read-only gate.
    { label: "authoring view_as create_setlist {}", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: "view_as", params: { name: "create_setlist", arguments: {} } },
    // authoring, the second tenant.
    { label: "authoring brotherslazaroff get_setlist {id:''}", surface: "authoring", path: "/api/mcp", host: "www.brotherslazaroff.live", orgId: "brotherslazaroff", kind: null, params: { name: "get_setlist", arguments: { id: "" } } },
    // ops
    { label: "ops backfill_heal_metadata {}", surface: "ops", path: "/api/ops/mcp", orgId: "crc", kind: null, params: { name: "backfill_heal_metadata", arguments: {} } },
    { label: "ops backfill_heal_metadata fileId:[]", surface: "ops", path: "/api/ops/mcp", orgId: "crc", kind: null, params: { name: "backfill_heal_metadata", arguments: { fileId: [] } } },
    // platform
    { label: "platform get_tenant {}", surface: "platform", path: "/api/platform/mcp", orgId: "crc", kind: "platform", params: { name: "get_tenant", arguments: {} } },
    { label: "platform get_tenant orgId:7", surface: "platform", path: "/api/platform/mcp", orgId: "crc", kind: "platform", params: { name: "get_tenant", arguments: { orgId: 7 } } },
]

function request(c: Case): Request {
    const host = c.host ?? "www.centralreform.live"
    return new Request(`https://internal.vercel${c.path}`, {
        method: "POST",
        headers: {
            host,
            "x-forwarded-host": host,
            "x-forwarded-proto": "https",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${c.kind === "platform" ? "crl_plat_x" : "crl_live_x"}`,
            "x-org-id": c.orgId,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: c.params }),
    })
}

async function send(p: Pipeline, c: Case) {
    state.orgId = c.orgId
    state.kind = c.kind
    const res = await p[c.surface](request(c))
    return { status: res.status, type: res.headers.get("content-type"), body: await res.text() }
}

type RpcMessage = { result: { content: Array<{ text: string }>; isError: boolean }; jsonrpc: string; id: number }

/** Split an SSE body around its one data line. */
function frame(body: string): { before: string; message: RpcMessage; after: string } {
    const start = body.indexOf("data: ")
    expect(start).toBeGreaterThanOrEqual(0)
    const end = body.indexOf("\n", start)
    return {
        before: body.slice(0, start),
        message: JSON.parse(body.slice(start + 6, end === -1 ? undefined : end)) as RpcMessage,
        after: end === -1 ? "" : body.slice(end),
    }
}

function toolText(body: string): string {
    const line = body.split("\n").find((l) => l.startsWith("data: "))
    const msg = JSON.parse(line ? line.slice(6) : body) as { result: { content: Array<{ text: string }>; isError: boolean } }
    expect(msg.result.isError).toBe(true)
    return msg.result.content[0].text
}

describe("validation envelopes: old pipeline vs new, byte for byte", () => {
    const out: Record<string, Record<string, Awaited<ReturnType<typeof send>>>> = {}

    beforeAll(async () => {
        const variants = {
            old: await build({ oldValidation: true, remap: true }),
            oldNoRemap: await build({ oldValidation: true, remap: false }),
            neu: await build({ oldValidation: false, remap: true }),
            neuNoRemap: await build({ oldValidation: false, remap: false }),
        }
        for (const [v, p] of Object.entries(variants)) {
            out[v] = {}
            for (const c of CASES) out[v][c.label] = await send(p, c)
        }
    }, 60_000)

    for (const c of CASES) {
        it(`${c.label}: the new path answers exactly what the old one did`, () => {
            const old = out.old[c.label]
            const neu = out.neu[c.label]
            expect(neu.status).toBe(old.status)
            expect(neu.type).toBe(old.type)
            const o = frame(old.body)
            const n = frame(neu.body)
            expect(n.before).toBe(o.before) // the "event: message" framing
            expect(n.after).toBe(o.after)
            expect(n.message).toEqual(o.message)
            expect(JSON.stringify(n.message.result)).toBe(JSON.stringify(o.message.result))
            expect(toolText(neu.body)).toBe(toolText(old.body))
            // The only byte difference is the order of the frame's top-level keys.
            expect(Object.keys(o.message)).toEqual(["jsonrpc", "id", "result"])
            expect(Object.keys(n.message)).toEqual(["result", "jsonrpc", "id"])
            const { result, ...rest } = n.message
            expect(JSON.stringify({ ...rest, result })).toBe(JSON.stringify(o.message))
            // And it is the house envelope, not prose.
            const env = JSON.parse(toolText(neu.body))
            expect(env.ok).toBe(false)
            expect(env.error.machine_code).toBe("validation_error")
            expect(env.toolName).toBe(c.params.name)
            expect(env.issues.length).toBeGreaterThan(0)
        })

        it(`${c.label}: the new path needs neither the remap nor the SDK's "MCP error" text`, () => {
            expect(out.neuNoRemap[c.label].body).toBe(out.neu[c.label].body)
            expect(out.neu[c.label].body).not.toContain("MCP error")
            // The old path really was the SDK's: without the remap it is prose.
            expect(toolText(out.oldNoRemap[c.label].body).startsWith("MCP error -32602: Input validation error:")).toBe(true)
        })
    }
})

describe("withInputValidation, unit", () => {
    it("never mentions the SDK's error text", () => {
        const src = fs.readFileSync(path.join(__dirname, "..", "input-validation.ts"), "utf8")
        expect(src).not.toMatch(/MCP error|-32602|Input validation error/)
    })

    it("takes over validation on the installed SDK's McpServer (the hook exists)", async () => {
        const { withInputValidation, validatesHere } = await import("@/lib/mcp/input-validation")
        const raw = new McpServer({ name: "t", version: "0" })
        const server = withInputValidation(raw)
        expect(server).not.toBe(raw)
        server.registerTool("t1", { inputSchema: { a: z.string() } }, async () => ({ content: [] }))
        expect(validatesHere(raw, "t1")).toBe(true)
        expect(validatesHere(raw, "other")).toBe(false)
    })

    it("hands the tool the PARSED input (defaults applied, unknown keys stripped), as the SDK did", async () => {
        const { withInputValidation } = await import("@/lib/mcp/input-validation")
        const seen: unknown[] = []
        const fake = {
            validateToolInput: async (_t: unknown, a: unknown) => a,
            registerTool(_n: string, _c: unknown, h: (...a: unknown[]) => unknown) {
                ;(fake as { h?: typeof h }).h = h
            },
        }
        const server = withInputValidation(fake as never)
        server.registerTool(
            "t",
            { inputSchema: { a: z.string(), n: z.number().default(3) } },
            async (args: unknown, extra: unknown) => {
                seen.push(args, extra)
                return { content: [] }
            },
        )
        const h = (fake as unknown as { h: (...a: unknown[]) => Promise<unknown> }).h
        await h({ a: "x", junk: 1 }, { ctx: true })
        expect(seen).toEqual([{ a: "x", n: 3 }, { ctx: true }])
        const bad = (await h({ a: 1 }, {})) as { isError: boolean; content: Array<{ text: string }> }
        expect(bad.isError).toBe(true)
        expect(JSON.parse(bad.content[0].text).error.machine_code).toBe("validation_error")
        expect(seen).toHaveLength(2) // the tool did not run
    })

    it("leaves the SDK validating a tool registered on the raw server, and a tool with no inputSchema untouched", async () => {
        const { withInputValidation, validatesHere } = await import("@/lib/mcp/input-validation")
        const raw = new McpServer({ name: "t", version: "0" })
        const server = withInputValidation(raw)
        const noArgs = async () => ({ content: [] })
        server.registerTool("no_schema", { description: "x" }, noArgs)
        raw.registerTool("direct", { inputSchema: { a: z.string() } }, async () => ({ content: [] }))
        expect(validatesHere(raw, "no_schema")).toBe(false)
        expect(validatesHere(raw, "direct")).toBe(false)
        const v = (raw as unknown as { validateToolInput: (t: unknown, a: unknown, n: string) => Promise<unknown> })
            .validateToolInput
        const tool = (raw as unknown as { _registeredTools: Record<string, unknown> })._registeredTools.direct
        await expect(v.call(raw, tool, { a: 1 }, "direct")).rejects.toThrow(/Input validation error/)
    })

    it("an SDK without the hook keeps its own validation: the wrapper steps aside", async () => {
        const { withInputValidation } = await import("@/lib/mcp/input-validation")
        const bare = { registerTool: vi.fn() }
        expect(withInputValidation(bare as never)).toBe(bare)
    })
})
