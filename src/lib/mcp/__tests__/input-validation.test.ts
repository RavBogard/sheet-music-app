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
// Valid-input parity: the library calls behind a few tools record what they
// were handed, so old and new pipelines can be compared on the parsed input.
const seen = vi.hoisted(() => ({ calls: [] as Array<{ fn: string; args: unknown }> }))
vi.mock("@/lib/mcp/tools/setlists", async (orig) => ({
    ...(await orig<typeof import("@/lib/mcp/tools/setlists")>()),
    listSetlists: vi.fn(async (_uid: string, args: unknown, org: string) => {
        seen.calls.push({ fn: "listSetlists", args: { args, org } })
        return [{ id: "s1", name: "Shabbat", date: null, eventDate: null, trackCount: 0 }]
    }),
    getSetlist: vi.fn(async (_uid: string, args: unknown, org: string) => {
        seen.calls.push({ fn: "getSetlist", args: { args, org } })
        return { id: "s1", name: "Shabbat", tracks: [] }
    }),
}))
vi.mock("@/lib/mcp/tools/backfill-heal-metadata", () => ({
    backfillHealMetadata: vi.fn(async (_uid: string, args: unknown, org: string) => {
        seen.calls.push({ fn: "backfillHealMetadata", args: { args, org } })
        return { ok: true, dryRun: true, action: "would-stamp" }
    }),
}))
vi.mock("@/lib/platform/tenants", async (orig) => ({
    ...(await orig<typeof import("@/lib/platform/tenants")>()),
    listTenants: vi.fn(async () => {
        seen.calls.push({ fn: "listTenants", args: null })
        return [{ orgId: "crc" }]
    }),
    getTenant: vi.fn(async (orgId: unknown) => {
        seen.calls.push({ fn: "getTenant", args: orgId })
        return { orgId, config: {} }
    }),
}))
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

const VALID: Case[] = [
    // `junk` is an unknown key: both pipelines must strip it identically.
    { label: "authoring crc list_setlists", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: null, params: { name: "list_setlists", arguments: { limit: 5, sort: "recent_event", junk: 1 } } },
    { label: "authoring crc get_setlist", surface: "authoring", path: "/api/mcp", orgId: "crc", kind: null, params: { name: "get_setlist", arguments: { id: "s1", junk: true } } },
    { label: "authoring brotherslazaroff get_setlist", surface: "authoring", path: "/api/mcp", host: "www.brotherslazaroff.live", orgId: "brotherslazaroff", kind: null, params: { name: "get_setlist", arguments: { id: "s2" } } },
    { label: "ops backfill_heal_metadata", surface: "ops", path: "/api/ops/mcp", orgId: "crc", kind: null, params: { name: "backfill_heal_metadata", arguments: { fileId: "f1", junk: [1] } } },
    { label: "platform list_tenants", surface: "platform", path: "/api/platform/mcp", orgId: "crc", kind: "platform", params: { name: "list_tenants", arguments: { junk: 1 } } },
    { label: "platform get_tenant", surface: "platform", path: "/api/platform/mcp", orgId: "crc", kind: "platform", params: { name: "get_tenant", arguments: { orgId: "crc", junk: 1 } } },
]

describe("valid input: old pipeline vs new, identical answers and identical parsed input", () => {
    const out: Record<string, Record<string, { res: Awaited<ReturnType<typeof send>>; calls: unknown[] }>> = {}

    beforeAll(async () => {
        const variants = {
            old: await build({ oldValidation: true, remap: true }),
            neu: await build({ oldValidation: false, remap: true }),
        }
        for (const [v, p] of Object.entries(variants)) {
            out[v] = {}
            for (const c of VALID) {
                seen.calls = []
                const res = await send(p, c)
                out[v][c.label] = { res, calls: seen.calls }
            }
        }
    }, 60_000)

    for (const c of VALID) {
        it(`${c.label}: byte-identical response, and the tool got the same parsed input`, () => {
            const old = out.old[c.label]
            const neu = out.neu[c.label]
            expect(neu.res).toEqual(old.res) // status, content type, body bytes
            expect(neu.calls).toEqual(old.calls)
            expect(neu.calls).toHaveLength(1) // the tool really ran
            expect(JSON.stringify(neu.calls)).not.toContain("junk") // unknown keys stripped, as before
            expect(JSON.parse(toolText2(neu.res.body)).ok).not.toBe(false)
        })
    }
})

function toolText2(body: string): string {
    const line = body.split("\n").find((l) => l.startsWith("data: "))
    const msg = JSON.parse(line ? line.slice(6) : body) as { result: { content: Array<{ text: string }> } }
    return msg.result.content[0].text
}

describe("withInputValidation: a later RegisteredTool.update() cannot slip past the check", () => {
    type Reg = { update: (u: Record<string, unknown>) => void; remove: () => void; disable: () => void }
    type Tools = Record<string, { handler: (...a: unknown[]) => Promise<unknown>; enabled: boolean }>
    const toolsOf = (raw: McpServer) => (raw as unknown as { _registeredTools: Tools })._registeredTools

    async function setup() {
        const { withInputValidation, validatesHere } = await import("@/lib/mcp/input-validation")
        const raw = new McpServer({ name: "t", version: "0" })
        const first = vi.fn(async () => ({ content: [{ type: "text" as const, text: "first" }] }))
        const reg = withInputValidation(raw).registerTool("t1", { inputSchema: { a: z.string() } }, first) as unknown as Reg
        const call = (args: unknown) =>
            toolsOf(raw)[Object.keys(toolsOf(raw))[0]].handler(args, {}) as Promise<{
                isError?: boolean
                content: Array<{ text: string }>
            }>
        return { raw, reg, first, call, validatesHere }
    }

    it("a new callback runs behind the same check: bad input never reaches it", async () => {
        const { reg, call, first } = await setup()
        const second = vi.fn(async (args: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(args) }] }))
        reg.update({ callback: second })
        const bad = await call({ a: 1 })
        expect(JSON.parse(bad.content[0].text).error.machine_code).toBe("validation_error")
        expect(second).not.toHaveBeenCalled()
        const good = await call({ a: "x", junk: 1 })
        expect(good.content[0].text).toBe('{"a":"x"}')
        expect(first).not.toHaveBeenCalled()
    })

    it("a new paramsSchema is the one validated", async () => {
        const { reg, call, first } = await setup()
        reg.update({ paramsSchema: { b: z.number() } })
        const bad = await call({ a: "x" })
        const env = JSON.parse(bad.content[0].text)
        expect(env.error.machine_code).toBe("validation_error")
        expect(env.issues[0].path).toBe("b")
        await call({ b: 2 })
        expect(first).toHaveBeenCalledWith({ b: 2 }, {})
    })

    it("a schema the wrapper cannot read throws instead of being half-applied", async () => {
        const { reg, call, first } = await setup()
        expect(() => reg.update({ paramsSchema: { b: "not a schema" } })).toThrow(/paramsSchema/)
        expect(() => reg.update({ callback: "nope" })).toThrow(/callback/)
        // Unchanged: the old schema still holds.
        expect(JSON.parse((await call({ a: 1 })).content[0].text).error.machine_code).toBe("validation_error")
        await call({ a: "ok" })
        expect(first).toHaveBeenCalledTimes(1)
    })

    it("rename and remove move the skip-the-SDK entry with the tool", async () => {
        const { raw, reg, validatesHere } = await setup()
        expect(validatesHere(raw, "t1")).toBe(true)
        reg.update({ name: "t2" })
        expect(validatesHere(raw, "t1")).toBe(false)
        expect(validatesHere(raw, "t2")).toBe(true)
        reg.remove()
        expect(validatesHere(raw, "t2")).toBe(false)
    })

    it("disable/enable still work (they go through update)", async () => {
        const { raw, reg } = await setup()
        reg.disable()
        expect(toolsOf(raw).t1.enabled).toBe(false)
    })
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
