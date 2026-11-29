/**
 * The transport parity oracle: a fixed set of requests sent through the REAL
 * exported route handlers (src/app/api/{mcp,ops/mcp,platform/mcp}/route.ts),
 * and a recorder that turns each Response into a stable, comparable record.
 *
 * Captured once on the SDK v1 + mcp-handler 1.x stack (fixtures/
 * transport-parity.json) and replayed on every later stack by
 * transport-parity.test.ts, which allows only the per-field differences it
 * lists and justifies.
 *
 * The bearer verifier, Firestore, owners and org config are mocked in the test
 * file (vi.mock must live there); TOKENS below is the verifier's table.
 */
import { createHash } from "node:crypto"

export type SurfaceKey = "crc" | "bl" | "ops" | "platform"

/** What the mocked verifyBearer answers for each raw bearer. */
export interface FakeToken {
    uid: string
    tokenId: string
    orgId: string
    kind: string | null
    allowedTools: string[] | null
    readOnly?: true
}

export const READER_TOOLS = ["list_setlists", "get_setlist", "get_congregation_context"]

export const TOKENS: Record<string, FakeToken> = {
    crl_live_crc: { uid: "u-crc", tokenId: "t-crc", orgId: "crc", kind: null, allowedTools: null },
    crl_live_bl: { uid: "u-bl", tokenId: "t-bl", orgId: "brotherslazaroff", kind: null, allowedTools: null },
    crl_view_crc: { uid: "u-plat", tokenId: "t-view-crc", orgId: "crc", kind: "view_as", allowedTools: null, readOnly: true },
    crl_view_bl: { uid: "u-plat", tokenId: "t-view-bl", orgId: "brotherslazaroff", kind: "view_as", allowedTools: null, readOnly: true },
    crl_read_crc: { uid: "u-crc", tokenId: "t-read-crc", orgId: "crc", kind: "setlist_reader", allowedTools: READER_TOOLS },
    crl_read_bl: { uid: "u-bl", tokenId: "t-read-bl", orgId: "brotherslazaroff", kind: "setlist_reader", allowedTools: READER_TOOLS },
    crl_plat_owner: { uid: "u-plat", tokenId: "t-plat", orgId: "crc", kind: "platform", allowedTools: null },
}

/**
 * The mocked verifyBearer, faithful to auth.ts on the branches the oracle
 * reaches: unknown bearer 401; a platform token only on the platform surface
 * and a tenant token there 403 with auth.ts's text; everything else verified.
 */
export function fakeVerify(req: Request, opts?: { surface?: "platform" }): FakeToken | Response {
    const header = req.headers.get("authorization")
    if (!header?.startsWith("Bearer ")) return new Response("Unauthorized", { status: 401 })
    const raw = header.slice(7).trim()
    const t = TOKENS[raw]
    if (!t) return new Response("Unauthorized", { status: 401 })
    if ((t.kind === "platform") !== (opts?.surface === "platform")) {
        return opts?.surface === "platform"
            ? new Response(
                  "This is a tenant connector token. /api/platform/mcp accepts only a platform token (crl_plat_…) minted for the platform owner.",
                  { status: 403 },
              )
            : new Response("Unauthorized", { status: 401 })
    }
    return { ...t, ...(t.readOnly ? { readOnly: true as const } : {}) }
}

export interface ParityCase {
    id: string
    surface: SurfaceKey
    method?: "POST" | "GET" | "DELETE"
    path?: string
    host?: string
    token?: string | null
    body?: unknown
    /** Extra request headers (e.g. a stale Mcp-Session-Id). */
    headers?: Record<string, string>
    /** Leave out the MCP-Protocol-Version header a 2025-06-18 client sends after initialize. */
    noVersionHeader?: boolean
    /** Send these exact bytes as the body instead of JSON.stringify(body). */
    rawBody?: string
}

const CRC_HOST = "www.centralreform.live"
const BL_HOST = "www.brotherslazaroff.live"

export const SURFACE_PATH: Record<SurfaceKey, string> = {
    crc: "/api/mcp",
    bl: "/api/mcp",
    ops: "/api/ops/mcp",
    platform: "/api/platform/mcp",
}

const OWN_TOKEN: Record<SurfaceKey, string> = {
    crc: "crl_live_crc",
    bl: "crl_live_bl",
    ops: "crl_live_crc",
    platform: "crl_plat_owner",
}

const HOST: Record<SurfaceKey, string> = { crc: CRC_HOST, bl: BL_HOST, ops: CRC_HOST, platform: CRC_HOST }

/** A read tool that answers without a token row, per surface. */
const READ_CALL: Record<SurfaceKey, { name: string; arguments: Record<string, unknown> }> = {
    crc: { name: "list_books", arguments: {} },
    bl: { name: "list_books", arguments: {} },
    ops: { name: "get_ai_config", arguments: {} },
    platform: { name: "list_tenants", arguments: {} },
}

/** A call whose arguments fail the tool's own schema. */
const BAD_CALL: Record<SurfaceKey, { name: string; arguments: Record<string, unknown> }> = {
    crc: { name: "lookup_book_page", arguments: { book: 7 } },
    bl: { name: "lookup_book_page", arguments: { book: 7 } },
    ops: { name: "dump_collection_size", arguments: {} },
    platform: { name: "get_tenant", arguments: { orgId: 12 } },
}

/** A write tool (refused to a view_as bearer and to a crl_read_ bearer). */
const WRITE_CALL: Record<SurfaceKey, { name: string; arguments: Record<string, unknown> }> = {
    crc: { name: "create_setlist", arguments: { name: "Parity", date: "2026-12-04" } },
    bl: { name: "create_setlist", arguments: { name: "Parity", date: "2026-12-04" } },
    ops: { name: "set_ai_auto_apply", arguments: { enabled: true } },
    platform: { name: "create_tenant", arguments: {} },
}

const rpc = (id: number, method: string, params?: unknown) => ({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) })

export const INITIALIZE_PARAMS = {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "parity-oracle", version: "1.0.0" },
}

function surfaceCases(s: SurfaceKey): ParityCase[] {
    const base = { surface: s, path: SURFACE_PATH[s], host: HOST[s], token: OWN_TOKEN[s] }
    const otherTenant = s === "bl" ? "crl_live_crc" : "crl_live_bl"
    const view = s === "bl" ? "crl_view_bl" : "crl_view_crc"
    const reader = s === "bl" ? "crl_read_bl" : "crl_read_crc"
    const cases: ParityCase[] = [
        { ...base, id: `${s}:initialize`, body: rpc(1, "initialize", INITIALIZE_PARAMS), noVersionHeader: true },
        { ...base, id: `${s}:initialized-notification`, body: { jsonrpc: "2.0", method: "notifications/initialized" } },
        { ...base, id: `${s}:tools/list`, body: rpc(2, "tools/list") },
        { ...base, id: `${s}:tools/list:no-version-header`, body: rpc(2, "tools/list"), noVersionHeader: true },
        { ...base, id: `${s}:ping`, body: rpc(3, "ping") },
        { ...base, id: `${s}:call:read`, body: rpc(4, "tools/call", READ_CALL[s]) },
        { ...base, id: `${s}:call:validation-error`, body: rpc(5, "tools/call", BAD_CALL[s]) },
        { ...base, id: `${s}:call:unknown-tool`, body: rpc(6, "tools/call", { name: "no_such_tool", arguments: {} }) },
        { ...base, id: `${s}:prompts/list`, body: rpc(7, "prompts/list") },
        { ...base, id: `${s}:resources/list`, body: rpc(8, "resources/list") },
        { ...base, id: `${s}:resources/templates/list`, body: rpc(9, "resources/templates/list") },
        { ...base, id: `${s}:resources/read:dropzone`, body: rpc(24, "resources/read", { uri: "ui://chart-dropzone/app.html" }) },
        { ...base, id: `${s}:unknown-method`, body: rpc(10, "no/such/method") },
        { ...base, id: `${s}:stale-session-id`, body: rpc(11, "tools/list"), headers: { "mcp-session-id": "stale-session-0000" } },
        // Auth
        { ...base, id: `${s}:no-bearer`, token: null, body: rpc(12, "tools/list") },
        { ...base, id: `${s}:unknown-bearer`, token: "crl_live_nobody", body: rpc(13, "tools/list") },
        { ...base, id: `${s}:other-tenant-bearer:tools/list`, token: otherTenant, body: rpc(14, "tools/list") },
        { ...base, id: `${s}:other-tenant-bearer:call:read`, token: otherTenant, body: rpc(15, "tools/call", READ_CALL.crc) },
        { ...base, id: `${s}:view-bearer:call:write`, token: view, body: rpc(16, "tools/call", WRITE_CALL[s]) },
        { ...base, id: `${s}:view-bearer:tools/list`, token: view, body: rpc(17, "tools/list") },
        { ...base, id: `${s}:reader-bearer:tools/list`, token: reader, body: rpc(18, "tools/list") },
        { ...base, id: `${s}:reader-bearer:call:write`, token: reader, body: rpc(19, "tools/call", WRITE_CALL[s]) },
        {
            ...base,
            id: `${s}:reader-bearer:batch-with-write`,
            token: reader,
            body: [rpc(20, "tools/call", { name: "list_setlists", arguments: {} }), rpc(21, "tools/call", WRITE_CALL[s])],
        },
        { ...base, id: `${s}:reader-bearer:resources/list`, token: reader, body: rpc(22, "resources/list") },
        { ...base, id: `${s}:reader-bearer:initialize`, token: reader, body: rpc(23, "initialize", INITIALIZE_PARAMS), noVersionHeader: true },
        // Bodies and headers a careless or hostile client sends
        { ...base, id: `${s}:content-type:text-plain`, body: rpc(25, "tools/list"), headers: { "content-type": "text/plain" } },
        { ...base, id: `${s}:invalid-json`, rawBody: "{not json" },
        { ...base, id: `${s}:empty-body`, rawBody: "" },
        { ...base, id: `${s}:batch:full-bearer`, body: [rpc(26, "ping"), rpc(27, "tools/call", READ_CALL[s])] },
        { ...base, id: `${s}:origin:foreign`, body: rpc(28, "ping"), headers: { origin: "https://evil.example" } },
        { ...base, id: `${s}:accept:json-only`, body: rpc(29, "ping"), headers: { accept: "application/json" } },
        // Transport plumbing on the exact address
        { ...base, id: `${s}:GET`, method: "GET" },
        { ...base, id: `${s}:DELETE`, method: "DELETE" },
        { ...base, id: `${s}:GET:no-bearer`, method: "GET", token: null },
    ]
    return cases
}

/** Addresses other than the exact MCP path, reaching the route handler. */
function pathCases(s: SurfaceKey): ParityCase[] {
    const base = { surface: s, host: HOST[s], token: OWN_TOKEN[s], body: rpc(30, "tools/list") }
    const p = SURFACE_PATH[s]
    const prefix = p.slice(0, -"/mcp".length)
    const out: ParityCase[] = [
        { ...base, id: `${s}:path:sub-path`, path: `${p}/extra` },
        { ...base, id: `${s}:path:trailing-slash`, path: `${p}/` },
        { ...base, id: `${s}:path:sse`, path: `${prefix}/sse` },
        { ...base, id: `${s}:path:message`, path: `${prefix}/message` },
        { ...base, id: `${s}:path:other-surface`, path: s === "ops" ? "/api/mcp" : "/api/ops/mcp" },
        { ...base, id: `${s}:path:query-string`, path: `${p}?x=1` },
        { ...base, id: `${s}:path:sub-path:no-bearer`, path: `${p}/extra`, token: null },
        { ...base, id: `${s}:path:sse:GET`, path: `${prefix}/sse`, method: "GET", body: undefined },
    ]
    return out
}

export const SURFACES: SurfaceKey[] = ["crc", "bl", "ops", "platform"]

/**
 * A body just under Vercel's 4.5 MB request limit (the only limit the v1
 * stack had; the inline upload tools are sized against it).
 */
const BIG_PAD = "x".repeat(4_300_000)

/** More validation envelopes: missing field, wrong type, no `arguments` at all, a write for a view_as bearer. */
function validationCases(): ParityCase[] {
    const crc = { surface: "crc" as const, host: CRC_HOST, token: "crl_live_crc" }
    const call = (id: number, params: Record<string, unknown>) => rpc(id, "tools/call", params)
    return [
        { ...crc, id: "crc:validation:get_setlist {}", body: call(40, { name: "get_setlist", arguments: {} }) },
        { ...crc, id: "crc:validation:get_setlist id:5", body: call(41, { name: "get_setlist", arguments: { id: 5 } }) },
        { ...crc, id: "crc:validation:get_setlist (no arguments)", body: call(42, { name: "get_setlist" }) },
        { ...crc, id: "crc:validation:view_as create_setlist {}", token: "crl_view_crc", body: call(43, { name: "create_setlist", arguments: {} }) },
        { surface: "bl", host: BL_HOST, token: "crl_live_bl", id: "bl:validation:get_setlist {id:''}", body: call(44, { name: "get_setlist", arguments: { id: "" } }) },
        { surface: "ops", host: CRC_HOST, token: "crl_live_crc", id: "ops:validation:backfill_heal_metadata fileId:[]", body: call(45, { name: "backfill_heal_metadata", arguments: { fileId: [] } }) },
        { surface: "platform", host: CRC_HOST, token: "crl_plat_owner", id: "platform:validation:get_tenant {}", body: call(46, { name: "get_tenant", arguments: {} }) },
    ]
}

export const PARITY_CASES: ParityCase[] = [
    ...SURFACES.flatMap((s) => [...surfaceCases(s), ...pathCases(s)]),
    ...validationCases(),
    { id: "crc:body:4.3MB", surface: "crc", host: CRC_HOST, token: "crl_live_crc", body: rpc(31, "ping", { pad: BIG_PAD }) },
]

export function buildRequest(c: ParityCase, protocolVersion = "2025-06-18"): Request {
    const host = c.host ?? CRC_HOST
    const headers: Record<string, string> = {
        host,
        "x-forwarded-host": host,
        "x-forwarded-proto": "https",
        // The proxy always sets x-org-id from the host (src/proxy.ts).
        "x-org-id": host === BL_HOST ? "brotherslazaroff" : "crc",
        accept: "application/json, text/event-stream",
    }
    if (c.token) headers.authorization = `Bearer ${c.token}`
    const method = c.method ?? "POST"
    if (method === "POST") {
        headers["content-type"] = "application/json"
        if (!c.noVersionHeader) headers["mcp-protocol-version"] = protocolVersion
    }
    Object.assign(headers, c.headers ?? {})
    return new Request(`https://internal.vercel${c.path ?? SURFACE_PATH[c.surface]}`, {
        method,
        headers,
        ...(method === "POST" && c.rawBody !== undefined ? { body: c.rawBody } : {}),
        ...(method === "POST" && c.rawBody === undefined && c.body !== undefined ? { body: JSON.stringify(c.body) } : {}),
    })
}

export function sha(s: string): string {
    return createHash("sha256").update(s).digest("hex")
}

/** The headers the oracle records: everything a client or a cache acts on. */
export const RECORDED_HEADERS = [
    "content-type",
    "www-authenticate",
    "mcp-session-id",
    "cache-control",
    "allow",
    "access-control-allow-origin",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-max-age",
] as const

export interface ResponseRecord {
    status: number
    headers: Record<string, string>
    /** "json" | "sse" | "text" | "empty" */
    framing: string
    /** Parsed JSON-RPC message(s), or the text body. */
    body: unknown
}

/** A tools/list result's `tools` replaced by `{name, sha}` so the record stays small; the golden has the entries. */
function compactToolsList(msg: unknown): unknown {
    if (Array.isArray(msg)) return msg.map(compactToolsList)
    if (!msg || typeof msg !== "object") return msg
    const m = msg as { result?: { tools?: unknown } }
    if (!m.result || !Array.isArray(m.result.tools)) return msg
    return {
        ...m,
        result: {
            ...m.result,
            tools: (m.result.tools as Array<{ name: string }>).map((t) => ({ name: t.name, sha: sha(JSON.stringify(t)) })),
        },
    }
}

/** A resource read's long text (the drop zone's HTML) replaced by its hash. */
function compactResourceText(msg: unknown): unknown {
    if (Array.isArray(msg)) return msg.map(compactResourceText)
    if (!msg || typeof msg !== "object") return msg
    const m = msg as { result?: { contents?: unknown } }
    if (!m.result || !Array.isArray(m.result.contents)) return msg
    return {
        ...m,
        result: {
            ...m.result,
            contents: (m.result.contents as Array<Record<string, unknown>>).map((c) =>
                typeof c?.text === "string" && c.text.length > 200 ? { ...c, text: `sha256:${sha(c.text)}` } : c,
            ),
        },
    }
}

/** A text content block that holds JSON is parsed, so a record compares structure, not whitespace. */
function parseContentJson(msg: unknown): unknown {
    if (Array.isArray(msg)) return msg.map(parseContentJson)
    if (!msg || typeof msg !== "object") return msg
    const m = msg as { result?: { content?: unknown } }
    if (!m.result || !Array.isArray(m.result.content)) return msg
    return {
        ...m,
        result: {
            ...m.result,
            content: (m.result.content as Array<Record<string, unknown>>).map((b) => {
                if (b?.type !== "text" || typeof b.text !== "string") return b
                try {
                    return { ...b, text: { __json: JSON.parse(b.text) } }
                } catch {
                    return b
                }
            }),
        },
    }
}

export async function recordResponse(res: Response): Promise<ResponseRecord> {
    const headers: Record<string, string> = {}
    for (const h of RECORDED_HEADERS) {
        const v = res.headers.get(h)
        if (v !== null) headers[h] = v
    }
    const ct = res.headers.get("content-type") ?? ""
    const text = await res.text()
    let framing = "text"
    let body: unknown = text
    if (text.length === 0) {
        framing = "empty"
        body = null
    } else if (ct.includes("text/event-stream")) {
        framing = "sse"
        body = text
            .split("\n\n")
            .map((ev) => ev.split("\n").find((l) => l.startsWith("data: ")))
            .filter((l): l is string => !!l && l.length > 6)
            .map((l) => JSON.parse(l.slice(6)))
        if ((body as unknown[]).length === 1) body = (body as unknown[])[0]
    } else {
        try {
            body = JSON.parse(text)
            framing = "json"
        } catch {
            framing = "text"
        }
    }
    if (framing === "json" || framing === "sse") body = parseContentJson(compactResourceText(compactToolsList(body)))
    return { status: res.status, headers, framing, body }
}

// ── The tool-list golden's per-field record ────────────────────────────────

/**
 * Every leaf of a tool entry as `path → value` (short strings, numbers,
 * booleans, null) or `path → "sha256:<16 hex>"` for long strings, so a
 * difference names the exact field that changed. Empty objects and arrays are
 * leaves too (`{}`, `[]`), so a field that appears empty is not invisible.
 */
export function leaves(v: unknown, path = "", out: Record<string, unknown> = {}): Record<string, unknown> {
    if (v === null || typeof v !== "object") {
        out[path || "."] = typeof v === "string" && v.length > 80 ? `sha256:${sha(v).slice(0, 16)}` : v
        return out
    }
    const entries = Array.isArray(v) ? v.map((x, i) => [String(i), x] as const) : Object.entries(v)
    if (entries.length === 0) {
        out[path || "."] = Array.isArray(v) ? "[]" : "{}"
        return out
    }
    for (const [k, x] of entries) leaves(x, path ? `${path}/${k}` : k, out)
    return out
}
