// @vitest-environment node
/**
 * MCP revision 2026-07-28 through the REAL exported route handlers
 * (src/app/api/{mcp,ops/mcp,platform/mcp}/route.ts), as a 2026 client speaks
 * it: the per-request `_meta` envelope, `MCP-Protocol-Version: 2026-07-28`,
 * and the `Mcp-Method` / `Mcp-Name` headers. For crc, Brothers Lazaroff, ops
 * and platform:
 *
 *   - server/discover, tools/list (with its cache hint), a tools/call;
 *   - a header/body mismatch refused with -32020 and the tool not run; an
 *     unsupported version refused with -32022 naming the supported list;
 *   - no bearer → 401 with the challenge, server/discover included;
 *   - the other tenant's bearer at an address is served as ITS tenant;
 *   - crl_read_ write and batch refused, and the Mcp-Method / Mcp-Name headers
 *     cannot desynchronise the crl_read_ gate (which decides from the body)
 *     from the dispatcher, on either era, single or batch;
 *   - crl_view_ write refused;
 *   - the drop-zone app tool listed with its UI resource;
 *   - subscriptions/listen acknowledged with nothing and closed at once;
 *   - no Mcp-Session-Id, Cache-Control: no-store, the 4.5 MB body limit, and
 *     only the exact address served.
 *
 * The 2025 wire is covered, against the SDK v1 stack's own answers, by
 * transport-parity.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

const fake = vi.hoisted(() => {
    // An empty Firestore that counts every use: a refused call must not reach
    // a tool body (verifyBearer and org config are mocked, so nothing else
    // touches it).
    const counter = { uses: 0 }
    const snapshot = { exists: false, empty: true, size: 0, docs: [] as unknown[], id: "none", data: () => undefined, forEach: () => undefined, get: () => undefined }
    const node: unknown = new Proxy(function () {} as object, {
        get(_t, prop) {
            if (prop === "then") return undefined
            if (prop === "get") return async () => snapshot
            if (prop === "id" || prop === "path") return "none"
            if (prop === "getAll" || prop === "listDocuments" || prop === "listCollections") return async () => []
            if (prop === "set" || prop === "update" || prop === "delete" || prop === "create" || prop === "commit") return async () => undefined
            if (prop === "runTransaction") return async (fn: (tx: unknown) => unknown) => fn(node)
            return () => node
        },
        apply() {
            return node
        },
    })
    return { node, counter }
})

vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => {
        fake.counter.uses++
        return fake.node
    }),
    getAuth: vi.fn(() => ({ getUser: vi.fn(async () => ({ email: "owner@example.test" })) })),
    getStorage: vi.fn(() => fake.node),
}))
vi.mock("@/lib/mcp/auth", async () => {
    const { fakeVerify } = await import("./helpers/transport-parity")
    return { verifyBearer: vi.fn(async (req: Request, opts?: { surface?: "platform" }) => fakeVerify(req, opts)) }
})
vi.mock("@/lib/org/claims", () => ({ readOwners: vi.fn(async () => ["u-plat"]) }))
vi.mock("@/lib/org/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/org/access")>()),
    listTenantMembers: vi.fn(async () => []),
    readMembershipRole: vi.fn(async () => "admin"),
}))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

import * as authoringRoute from "@/app/api/mcp/route"
import * as opsRoute from "@/app/api/ops/mcp/route"
import * as platformRoute from "@/app/api/platform/mcp/route"
import { TOOLS_LIST_TTL_MS } from "@/lib/mcp/transport"

type RouteFn = (req: Request, ctx?: unknown) => Promise<Response>
type Surface = "crc" | "bl" | "ops" | "platform"
const POST: Record<Surface, RouteFn> = {
    crc: authoringRoute.POST as unknown as RouteFn,
    bl: authoringRoute.POST as unknown as RouteFn,
    ops: opsRoute.POST as unknown as RouteFn,
    platform: platformRoute.POST as unknown as RouteFn,
}
const PATH: Record<Surface, string> = { crc: "/api/mcp", bl: "/api/mcp", ops: "/api/ops/mcp", platform: "/api/platform/mcp" }
const HOST: Record<Surface, string> = {
    crc: "www.centralreform.live",
    bl: "www.brotherslazaroff.live",
    ops: "www.centralreform.live",
    platform: "www.centralreform.live",
}
const TOKEN: Record<Surface, string> = { crc: "crl_live_crc", bl: "crl_live_bl", ops: "crl_live_crc", platform: "crl_plat_owner" }
const SURFACES: Surface[] = ["crc", "bl", "ops", "platform"]
const READ: Record<Surface, { name: string; arguments: Record<string, unknown> }> = {
    crc: { name: "list_books", arguments: {} },
    bl: { name: "list_books", arguments: {} },
    ops: { name: "get_ai_config", arguments: {} },
    platform: { name: "list_tenants", arguments: {} },
}

const V = "2026-07-28"
const META = {
    "io.modelcontextprotocol/protocolVersion": V,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "transport-2026-test", version: "1.0.0" },
}

interface Send {
    surface: Surface
    method: string
    params?: Record<string, unknown>
    id?: number | string
    token?: string | null
    host?: string
    path?: string
    /** Header overrides (a key set to null removes that header). */
    headers?: Record<string, string | null>
    /** A raw body instead of the one built from method/params. */
    body?: unknown
    meta?: Record<string, unknown> | null
}

function request(s: Send): Request {
    const host = s.host ?? HOST[s.surface]
    const params = { ...(s.params ?? {}), ...(s.meta === null ? {} : { _meta: s.meta ?? META }) }
    const body = s.body ?? { jsonrpc: "2.0", id: s.id ?? 1, method: s.method, params }
    const name = typeof s.params?.name === "string" ? s.params.name : typeof s.params?.uri === "string" ? s.params.uri : undefined
    const headers: Record<string, string> = {
        host,
        "x-forwarded-host": host,
        "x-forwarded-proto": "https",
        "x-org-id": host === HOST.bl ? "brotherslazaroff" : "crc",
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": V,
        "mcp-method": s.method,
        ...(name ? { "mcp-name": name } : {}),
    }
    const token = s.token === undefined ? TOKEN[s.surface] : s.token
    if (token) headers.authorization = `Bearer ${token}`
    for (const [k, v] of Object.entries(s.headers ?? {})) {
        if (v === null) delete headers[k]
        else headers[k] = v
    }
    return new Request(`https://internal.vercel${s.path ?? PATH[s.surface]}`, { method: "POST", headers, body: JSON.stringify(body) })
}

/** All JSON-RPC messages in a response (JSON or SSE). */
async function messages(res: Response): Promise<Array<Record<string, unknown>>> {
    const text = await res.text()
    if ((res.headers.get("content-type") ?? "").includes("text/event-stream")) {
        return text
            .split("\n\n")
            .map((ev) => ev.split("\n").find((l) => l.startsWith("data: ")))
            .filter((l): l is string => !!l)
            .map((l) => JSON.parse(l.slice(6)))
    }
    try {
        const j = JSON.parse(text)
        return Array.isArray(j) ? j : [j]
    } catch {
        return [] // a plain-text answer (a 401/403/404 body)
    }
}

async function send(s: Send): Promise<{ res: Response; msgs: Array<Record<string, unknown>> }> {
    const res = await POST[s.surface](request(s), { params: Promise.resolve({}) })
    const clone = res.clone()
    return { res, msgs: await messages(clone) }
}

function resultOf(msgs: Array<Record<string, unknown>>): Record<string, unknown> {
    const m = msgs.find((x) => "result" in x || "error" in x)
    if (!m || !("result" in m)) throw new Error(`no result: ${JSON.stringify(msgs).slice(0, 300)}`)
    return m.result as Record<string, unknown>
}

function errorOf(msgs: Array<Record<string, unknown>>): { code: number; message: string; data?: Record<string, unknown> } {
    const m = msgs.find((x) => "error" in x)
    if (!m) throw new Error(`no error: ${JSON.stringify(msgs).slice(0, 300)}`)
    return m.error as { code: number; message: string; data?: Record<string, unknown> }
}

function envelopeText(result: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse((result.content as Array<{ text: string }>)[0].text)
}

async function legacyToolNames(surface: Surface, token = TOKEN[surface]): Promise<string[]> {
    return (await legacyTools(surface, token)).map((t) => t.name)
}

/** The whole tools/list entries a 2025-06-18 client is given. */
async function legacyTools(surface: Surface, token = TOKEN[surface]): Promise<Array<{ name: string }>> {
    const host = HOST[surface]
    const res = await POST[surface](
        new Request(`https://internal.vercel${PATH[surface]}`, {
            method: "POST",
            headers: {
                host,
                "x-forwarded-host": host,
                "x-forwarded-proto": "https",
                "x-org-id": host === HOST.bl ? "brotherslazaroff" : "crc",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
                "mcp-protocol-version": "2025-06-18",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        }),
    )
    return resultOf(await messages(res)).tools as Array<{ name: string }>
}

beforeEach(() => {
    fake.counter.uses = 0
})

/** Firestore uses before any tool runs: the platform gate reads the owners list once per request. */
const GATE_USES: Record<Surface, number> = { crc: 0, bl: 0, ops: 0, platform: 1 }

describe("2026-07-28 client: server/discover, tools/list, tools/call on every surface", () => {
    for (const s of SURFACES) {
        it(`${s}: server/discover names the one modern revision and advertises no list changes`, async () => {
            const { res, msgs } = await send({ surface: s, method: "server/discover" })
            expect(res.status).toBe(200)
            expect(res.headers.get("mcp-session-id")).toBeNull()
            expect(res.headers.get("cache-control")).toMatch(/no-store/)
            const r = resultOf(msgs)
            expect(r.resultType).toBe("complete")
            expect(r.supportedVersions).toEqual([V])
            const caps = r.capabilities as Record<string, { listChanged?: boolean }>
            expect(caps.tools).toEqual({ listChanged: false })
            for (const k of Object.keys(caps)) if (caps[k] && "listChanged" in caps[k]) expect(caps[k].listChanged, k).toBe(false)
            expect(typeof r.instructions).toBe("string")
            const meta = r._meta as Record<string, { name: string }>
            expect(meta["io.modelcontextprotocol/serverInfo"].name).toMatch(/^centralreform-live/)
        })

        it(`${s}: tools/list is the same list as on the 2025 wire, private, with the ttl`, async () => {
            const { res, msgs } = await send({ surface: s, method: "tools/list" })
            expect(res.status).toBe(200)
            const r = resultOf(msgs)
            expect(r.resultType).toBe("complete")
            expect(r.ttlMs).toBe(TOOLS_LIST_TTL_MS)
            expect(r.cacheScope).toBe("private")
            const names = (r.tools as Array<{ name: string }>).map((t) => t.name)
            expect(names).toEqual(await legacyToolNames(s))
            // Entry for entry, byte for byte, what a 2025 client is told.
            expect(JSON.stringify(r.tools)).toBe(JSON.stringify(await legacyTools(s)))
            expect(names.length).toBeGreaterThan(10)
        })

        it(`${s}: tools/call runs a read tool`, async () => {
            const { res, msgs } = await send({ surface: s, method: "tools/call", params: READ[s] })
            expect(res.status).toBe(200)
            const r = resultOf(msgs)
            expect(r.resultType).toBe("complete")
            expect(r.isError).not.toBe(true)
            expect(envelopeText(r)).toBeTruthy()
        })

        it(`${s}: a bad call gets the validation_error envelope`, async () => {
            const bad = { crc: "lookup_book_page", bl: "lookup_book_page", ops: "dump_collection_size", platform: "get_tenant" }[s]
            const r = resultOf((await send({ surface: s, method: "tools/call", params: { name: bad, arguments: {} } })).msgs)
            expect(r.isError).toBe(true)
            expect((envelopeText(r).error as { machine_code: string }).machine_code).toBe("validation_error")
        })

        it(`${s}: an Mcp-Method header that does not match the body is refused -32020, and nothing runs`, async () => {
            const { res, msgs } = await send({ surface: s, method: "tools/call", params: READ[s], headers: { "mcp-method": "tools/list" } })
            expect(res.status).toBe(400)
            expect(errorOf(msgs).code).toBe(-32020)
            expect(fake.counter.uses).toBe(GATE_USES[s])
        })

        it(`${s}: an Mcp-Name header that does not match the body is refused -32020`, async () => {
            const { res, msgs } = await send({ surface: s, method: "tools/call", params: READ[s], headers: { "mcp-name": "something_else" } })
            expect(res.status).toBe(400)
            expect(errorOf(msgs).code).toBe(-32020)
            expect(fake.counter.uses).toBe(GATE_USES[s])
        })

        it(`${s}: an unsupported revision is refused -32022 with the supported list`, async () => {
            const { res, msgs } = await send({
                surface: s,
                method: "tools/list",
                meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2027-01-01" },
                headers: { "mcp-protocol-version": "2027-01-01" },
            })
            expect(res.status).toBe(400)
            const e = errorOf(msgs)
            expect(e.code).toBe(-32022)
            expect(e.data?.supported).toEqual([V])
        })

        it(`${s}: no bearer is a 401, server/discover included`, async () => {
            for (const method of ["server/discover", "tools/list"]) {
                const { res } = await send({ surface: s, method, token: null })
                expect(res.status, method).toBe(401)
                expect(res.headers.get("cache-control")).toBe("no-store")
                if (s !== "platform") {
                    const www = res.headers.get("www-authenticate") ?? ""
                    expect(www).toContain('error="invalid_token"')
                    expect(www).toContain(`resource_metadata="https://${HOST[s]}/.well-known/oauth-protected-resource"`)
                }
            }
        })

        it(`${s}: subscriptions/listen is acknowledged with nothing and the stream ends at once`, async () => {
            const req = request({ surface: s, method: "subscriptions/listen", params: { notifications: { toolsListChanged: true, resourcesListChanged: true } } })
            const res = await Promise.race([
                POST[s](req),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error("listen did not answer")), 3000)),
            ])
            expect(res.status).toBe(200)
            const text = await Promise.race([
                res.text(),
                new Promise<never>((_, rej) => setTimeout(() => rej(new Error("listen stream held open")), 3000)),
            ])
            const msgs = text
                .split("\n\n")
                .map((ev) => ev.split("\n").find((l) => l.startsWith("data: ")))
                .filter((l): l is string => !!l)
                .map((l) => JSON.parse(l.slice(6)))
            expect(msgs[0].method).toBe("notifications/subscriptions/acknowledged")
            expect(msgs[0].params.notifications).toEqual({})
            expect(msgs.at(-1).result.resultType).toBe("complete")
            expect(msgs.some((m) => "error" in m)).toBe(false)
        })

        it(`${s}: only the exact address answers`, async () => {
            for (const p of [`${PATH[s]}/extra`, `${PATH[s].replace(/\/mcp$/, "")}/sse`]) {
                const { res } = await send({ surface: s, method: "tools/list", path: p })
                expect(res.status, p).toBe(404)
            }
        })
    }

    it("a body just under the 4.5 MB platform limit is served (the SDK's own 4 MiB default would refuse it)", async () => {
        const { res, msgs } = await send({ surface: "crc", method: "tools/call", params: { name: "list_books", arguments: { pad: "x".repeat(4_300_000) } } })
        expect(res.status).toBe(200)
        expect(resultOf(msgs).resultType).toBe("complete")
        expect(resultOf(msgs).isError).not.toBe(true)
    })

    it("a body just over the 4.5 MB limit is refused 413 by the SDK, after auth, on both eras, and nothing runs", async () => {
        const pad = "x".repeat(4_600_000)
        const modern = await send({ surface: "crc", method: "tools/call", params: { name: "list_books", arguments: { pad } } })
        expect(modern.res.status).toBe(413)
        expect(errorOf(modern.msgs).code).toBe(-32000)
        const legacy = await send({
            surface: "ops",
            method: "tools/call",
            params: { name: "get_ai_config", arguments: { pad } },
            meta: null,
            headers: { "mcp-protocol-version": "2025-06-18", "mcp-method": null, "mcp-name": null },
        })
        expect(legacy.res.status).toBe(413)
        // without a bearer the same body is a 401: the limit applies only after auth
        expect((await send({ surface: "crc", method: "tools/call", params: { name: "list_books", arguments: { pad } }, token: null })).res.status).toBe(401)
        expect(fake.counter.uses).toBe(0)
    })

    it("platform: past the gate, a bearer withMcpAuth cannot parse (the verifier returns nothing) is the inner 401, and nothing runs", async () => {
        // "Bearer  <token>": verifyBearer trims and the platform gate accepts it,
        // but withMcpAuth splits on one space, finds no token, and our verifier
        // returns nothing for it.
        const { res } = await send({ surface: "platform", method: "server/discover", token: null, headers: { authorization: "Bearer  crl_plat_owner" } })
        expect(res.status).toBe(401)
        expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"')
        expect(res.headers.get("cache-control")).toBe("no-store")
        expect(fake.counter.uses).toBe(GATE_USES.platform)
    })

    it("no response carries Mcp-Session-Id, and a client sending a stale one is still served", async () => {
        for (const s of SURFACES) {
            const { res, msgs } = await send({ surface: s, method: "tools/list", headers: { "mcp-session-id": "stale-session-0000" } })
            expect(res.status, s).toBe(200)
            expect(res.headers.get("mcp-session-id"), s).toBeNull()
            expect((resultOf(msgs).tools as unknown[]).length, s).toBeGreaterThan(10)
        }
    })

    it("ping is not a 2026-07-28 method (the revision removed it): -32601, while 2025 clients keep it (parity)", async () => {
        const { res, msgs } = await send({ surface: "crc", method: "ping" })
        expect(res.status).toBe(404)
        expect(errorOf(msgs).code).toBe(-32601)
    })
})

describe("2026-07-28 client: tenants", () => {
    it("a CRC bearer at Brothers Lazaroff's address is served as CRC, and the reverse", async () => {
        const crcAtBl = (resultOf((await send({ surface: "bl", method: "tools/list", token: "crl_live_crc" })).msgs).tools as Array<{ name: string }>).map((t) => t.name)
        const blAtCrc = (resultOf((await send({ surface: "crc", method: "tools/list", token: "crl_live_bl" })).msgs).tools as Array<{ name: string }>).map((t) => t.name)
        expect(crcAtBl).toEqual(await legacyToolNames("crc"))
        expect(crcAtBl).toContain("get_mix")
        expect(blAtCrc).toEqual(await legacyToolNames("bl"))
        expect(blAtCrc).not.toContain("get_mix")
        const crcGuide = resultOf((await send({ surface: "bl", method: "server/discover", token: "crl_live_crc" })).msgs).instructions
        const blGuide = resultOf((await send({ surface: "crc", method: "server/discover", token: "crl_live_bl" })).msgs).instructions
        expect(crcGuide).not.toEqual(blGuide)
        expect(String(blGuide)).toContain("Brothers Lazaroff")
    })

    it("a tenant bearer at the platform address is refused 403", async () => {
        for (const token of ["crl_live_crc", "crl_live_bl", "crl_view_crc", "crl_read_crc"]) {
            const { res } = await send({ surface: "platform", method: "server/discover", token })
            expect(res.status, token).toBe(403)
        }
    })
})

describe("2026-07-28 client: crl_view_ and crl_read_ bearers", () => {
    for (const s of ["crc", "bl"] as const) {
        const view = s === "crc" ? "crl_view_crc" : "crl_view_bl"
        const reader = s === "crc" ? "crl_read_crc" : "crl_read_bl"
        const write = { name: "create_setlist", arguments: { name: "Parity", date: "2026-12-04" } }

        it(`${s}: a crl_view_ write is refused read_only_token, and nothing runs`, async () => {
            const r = resultOf((await send({ surface: s, method: "tools/call", params: write, token: view })).msgs)
            expect(r.isError).toBe(true)
            expect((envelopeText(r).error as { machine_code: string }).machine_code).toBe("read_only_token")
            expect(fake.counter.uses).toBe(0)
        })

        it(`${s}: a crl_read_ bearer gets the filtered list, and its write is refused forbidden_scope (a 2026 result)`, async () => {
            const list = resultOf((await send({ surface: s, method: "tools/list", token: reader })).msgs)
            expect((list.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(["get_congregation_context", "get_setlist", "list_setlists"])
            expect(list.ttlMs).toBe(TOOLS_LIST_TTL_MS)
            const r = resultOf((await send({ surface: s, method: "tools/call", params: write, token: reader })).msgs)
            expect(r.isError).toBe(true)
            expect(r.resultType).toBe("complete")
            expect((envelopeText(r).error as { machine_code: string }).machine_code).toBe("forbidden_scope")
            expect(fake.counter.uses).toBe(0)
            const d = resultOf((await send({ surface: s, method: "server/discover", token: reader })).msgs)
            expect(d.supportedVersions).toEqual([V])
        })

        it(`${s}: a crl_read_ batch carrying a write is refused whole; an all-read 2026 batch is refused by the SDK`, async () => {
            const mk = (id: number, params: Record<string, unknown>) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { ...params, _meta: META } })
            const withWrite = await send({
                surface: s,
                method: "tools/call",
                token: reader,
                body: [mk(1, { name: "list_setlists", arguments: {} }), mk(2, write)],
            })
            expect(withWrite.res.status).toBe(200)
            expect(withWrite.msgs).toHaveLength(2)
            for (const m of withWrite.msgs) expect((envelopeText(m.result as Record<string, unknown>).error as { machine_code: string }).machine_code).toBe("forbidden_scope")
            const allRead = await send({ surface: s, method: "tools/call", token: reader, body: [mk(3, { name: "list_setlists", arguments: {} })] })
            expect(allRead.res.status).toBe(400)
            expect(fake.counter.uses).toBe(0)
        })

        describe(`${s}: Mcp-Method / Mcp-Name cannot desynchronise the crl_read_ gate from the dispatcher`, () => {
            it("2026: allowed method in the header, a write in the body → refused by the gate (body), nothing runs", async () => {
                for (const headers of [{ "mcp-method": "tools/list", "mcp-name": null }, { "mcp-name": "get_setlist" }] as Array<Record<string, string | null>>) {
                    const r = resultOf((await send({ surface: s, method: "tools/call", params: write, token: reader, headers })).msgs)
                    expect((envelopeText(r).error as { machine_code: string }).machine_code).toBe("forbidden_scope")
                }
                expect(fake.counter.uses).toBe(0)
            })

            it("2026: a write in the headers, an allowed method in the body → the gate allows the body, the SDK refuses the mismatch -32020", async () => {
                const { res, msgs } = await send({
                    surface: s,
                    method: "tools/list",
                    token: reader,
                    headers: { "mcp-method": "tools/call", "mcp-name": "create_setlist" },
                })
                expect(res.status).toBe(400)
                expect(errorOf(msgs).code).toBe(-32020)
                const named = await send({
                    surface: s,
                    method: "tools/call",
                    params: { name: "get_setlist", arguments: { id: "s1" } },
                    token: reader,
                    headers: { "mcp-name": "create_setlist" },
                })
                expect(named.res.status).toBe(400)
                expect(errorOf(named.msgs).code).toBe(-32020)
                expect(fake.counter.uses).toBe(0)
            })

            it("2025: the headers are ignored and the body decides, for the gate and the SDK alike", async () => {
                // A write in the body, an allowed method in the headers: refused by the gate.
                const refused = resultOf(
                    (await send({ surface: s, method: "tools/call", params: write, token: reader, meta: null, headers: { "mcp-protocol-version": "2025-06-18", "mcp-method": "tools/list", "mcp-name": null } })).msgs,
                )
                expect((envelopeText(refused).error as { machine_code: string }).machine_code).toBe("forbidden_scope")
                // tools/list in the body, a write in the headers: the SDK serves the body's tools/list, filtered.
                const listed = resultOf(
                    (await send({ surface: s, method: "tools/list", token: reader, meta: null, headers: { "mcp-protocol-version": "2025-06-18", "mcp-method": "tools/call", "mcp-name": "create_setlist" } })).msgs,
                )
                expect((listed.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(["get_congregation_context", "get_setlist", "list_setlists"])
                // A 2025 batch with a write behind an allowed header: refused whole.
                const batch = await send({
                    surface: s,
                    method: "tools/list",
                    token: reader,
                    meta: null,
                    headers: { "mcp-protocol-version": "2025-06-18" },
                    body: [{ jsonrpc: "2.0", id: 1, method: "tools/list" }, { jsonrpc: "2.0", id: 2, method: "tools/call", params: write }],
                })
                expect(batch.msgs).toHaveLength(2)
                expect(batch.msgs.every((m) => !("result" in m) || (m.result as { isError?: boolean }).isError === true)).toBe(true)
                expect(fake.counter.uses).toBe(0)
            })

            it("an unparseable body from a crl_read_ bearer is refused by the gate itself (fail closed)", async () => {
                const req = request({ surface: s, method: "tools/call", token: reader })
                const bad = new Request(req.url, { method: "POST", headers: req.headers, body: "{not json" })
                const res = await POST[s](bad)
                expect(res.status).toBe(400)
                expect(errorOf(await messages(res)).code).toBe(-32700)
            })
        })
    }
})

describe("2026-07-28 client: the chart drop zone (MCP Apps)", () => {
    it("open_chart_dropzone is listed with its UI resource, and the resource is served", async () => {
        const tools = resultOf((await send({ surface: "crc", method: "tools/list" })).msgs).tools as Array<{ name: string; _meta?: Record<string, unknown> }>
        const dz = tools.find((t) => t.name === "open_chart_dropzone")
        expect(dz?._meta).toEqual({ ui: { resourceUri: "ui://chart-dropzone/app.html" }, "ui/resourceUri": "ui://chart-dropzone/app.html" })
        const resources = resultOf((await send({ surface: "crc", method: "resources/list" })).msgs).resources as Array<{ uri: string; mimeType: string }>
        expect(resources.map((r) => [r.uri, r.mimeType])).toEqual([["ui://chart-dropzone/app.html", "text/html;profile=mcp-app"]])
        const read = resultOf((await send({ surface: "crc", method: "resources/read", params: { uri: "ui://chart-dropzone/app.html" } })).msgs)
        const c = (read.contents as Array<{ uri: string; mimeType: string; text: string; _meta: Record<string, unknown> }>)[0]
        expect(c.mimeType).toBe("text/html;profile=mcp-app")
        expect(c.text).toContain("<html")
        expect((c._meta.ui as { csp: unknown }).csp).toEqual({ connectDomains: ["https://storage.googleapis.com"] })
    })
})
