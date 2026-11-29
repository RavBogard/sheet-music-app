// @vitest-environment node
/**
 * PARITY ORACLE — the full responses of the three MCP routes, through the REAL
 * exported route handlers, for a fixed request set (helpers/transport-parity.ts):
 * initialize, tools/list, ping, a read call, a validation error, an unknown
 * tool, prompts/resources listings, an unknown method, a stale session id,
 * no bearer, an unknown bearer, the other tenant's bearer, a crl_view_ bearer's
 * write, a crl_read_ bearer's filtered list, refused write and refused batch,
 * GET/DELETE on the address, and the addresses around it (sub-paths, /sse,
 * /message, the other surface's path), careless bodies and headers (text/plain,
 * invalid or empty JSON, a batch, a foreign Origin, Accept: application/json
 * only), for crc, Brothers Lazaroff, ops and platform; seven more validation
 * envelopes; a 4.3 MB body; and the two OAuth metadata routes on both tenants'
 * addresses.
 *
 * fixtures/transport-parity.json was captured on the SDK v1 + mcp-handler 1.x
 * stack (commit 6821314's packages). Every later stack replays it and must
 * match except for the differences ALLOWED below, each one justified there.
 *
 * Regenerate only on the v1 stack, never to make a later stack pass:
 *   TRANSPORT_PARITY_WRITE_FIXTURE=1 npx vitest run <this file>
 */
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

const fake = vi.hoisted(() => {
    // A Firestore that has no documents: every read answers empty, every
    // write is a no-op. Enough for the read tools the oracle calls, and
    // deterministic.
    const snapshot = {
        exists: false,
        empty: true,
        size: 0,
        docs: [] as unknown[],
        id: "none",
        data: () => undefined,
        forEach: () => undefined,
        get: () => undefined,
    }
    const node: unknown = new Proxy(function () {} as object, {
        get(_t, prop) {
            if (prop === "then") return undefined
            if (prop === "get") return async () => snapshot
            if (prop === "id") return "none"
            if (prop === "path") return "none"
            if (prop === "getAll") return async () => []
            if (prop === "listDocuments" || prop === "listCollections") return async () => []
            if (prop === "set" || prop === "update" || prop === "delete" || prop === "create" || prop === "commit")
                return async () => undefined
            if (prop === "runTransaction") return async (fn: (tx: unknown) => unknown) => fn(node)
            return () => node
        },
        apply() {
            return node
        },
    })
    return { node }
})

vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => fake.node),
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
import * as prmRoute from "@/app/.well-known/oauth-protected-resource/route"
import * as asRoute from "@/app/.well-known/oauth-authorization-server/route"
import { PARITY_CASES, buildRequest, recordResponse, type ParityCase, type ResponseRecord, type SurfaceKey } from "./helpers/transport-parity"

const FIXTURE = path.join(__dirname, "fixtures", "transport-parity.json")

type RouteModule = { GET: RouteFn; POST: RouteFn; DELETE: RouteFn }
type RouteFn = (req: Request, ctx?: unknown) => Promise<Response>

const ROUTE: Record<SurfaceKey, RouteModule> = {
    crc: authoringRoute as unknown as RouteModule,
    bl: authoringRoute as unknown as RouteModule,
    ops: opsRoute as unknown as RouteModule,
    platform: platformRoute as unknown as RouteModule,
}

/** Call the route the way Next.js does: the Request, then its own `{ params }` context. */
async function send(c: ParityCase): Promise<ResponseRecord> {
    const route = ROUTE[c.surface]
    const fn = route[c.method ?? "POST"]
    // The v1 stack never answered some requests (an unparseable JSON body threw
    // inside mcp-handler 1.x and the response never settled: on Vercel, a 60 s
    // timeout). Recorded as "no-response" rather than hanging the run.
    let timer: ReturnType<typeof setTimeout> | undefined
    const silent = new Promise<"no-response">((resolve) => {
        timer = setTimeout(() => resolve("no-response"), 5_000)
    })
    const res = await Promise.race([fn(buildRequest(c), { params: Promise.resolve({}) }), silent])
    clearTimeout(timer)
    if (res === "no-response") return { status: 0, headers: {}, framing: "no-response", body: null }
    return recordResponse(res)
}

/** The OAuth metadata routes (they use mcp-handler's helpers), on both tenants' addresses. */
async function captureWellKnown(out: Record<string, ResponseRecord>): Promise<void> {
    const routes = { "oauth-protected-resource": prmRoute, "oauth-authorization-server": asRoute } as unknown as Record<
        string,
        { GET: (req: Request) => Promise<Response> | Response; OPTIONS: (req: Request) => Promise<Response> | Response }
    >
    for (const [name, route] of Object.entries(routes)) {
        for (const [org, host] of [["crc", "www.centralreform.live"], ["brotherslazaroff", "www.brotherslazaroff.live"]]) {
            const req = new Request(`https://internal.vercel/.well-known/${name}`, {
                headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "https", "x-org-id": org },
            })
            out[`well-known:${name}:${org}:GET`] = await recordResponse(await route.GET(req))
        }
        out[`well-known:${name}:OPTIONS`] = await recordResponse(await route.OPTIONS(new Request(`https://internal.vercel/.well-known/${name}`, { method: "OPTIONS" })))
    }
}

async function captureAll(): Promise<Record<string, ResponseRecord>> {
    const out: Record<string, ResponseRecord> = {}
    for (const c of PARITY_CASES) out[c.id] = await send(c)
    await captureWellKnown(out)
    return out
}

describe("transport parity: the routes answer the fixed request set as the v1 stack did", () => {
    it("every recorded response matches the fixture", { timeout: 120_000 }, async () => {
        const now = await captureAll()
        if (process.env.TRANSPORT_PARITY_WRITE_FIXTURE === "1") {
            fs.writeFileSync(FIXTURE, JSON.stringify(now, null, 2) + "\n")
        }
        const was = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as Record<string, ResponseRecord>

        // Not vacuous: the set is the size it was captured at, and real tool lists came back.
        expect(Object.keys(now).sort()).toEqual(Object.keys(was).sort())
        expect(Object.keys(was).length).toBeGreaterThanOrEqual(130)
        const crcList = was["crc:tools/list"].body as { result: { tools: unknown[] } }
        expect(crcList.result.tools.length).toBeGreaterThan(100)

        const unexpected: Diff[] = []
        for (const id of Object.keys(was)) {
            for (const d of diff(was[id], now[id], `${id} | `)) if (!allowed(d)) unexpected.push(d)
        }
        expect(unexpected).toEqual([])
    })
})

type Diff = { at: string; from: unknown; to: unknown }

/** Every leaf that differs between two records, as `<case id> | <path>`. */
function diff(was: unknown, is: unknown, at: string, out: Diff[] = []): Diff[] {
    const obj = (v: unknown) => v !== null && typeof v === "object"
    if (!obj(was) || !obj(is) || Array.isArray(was) !== Array.isArray(is)) {
        if (JSON.stringify(was) !== JSON.stringify(is)) out.push({ at, from: was, to: is })
        return out
    }
    const a = was as Record<string, unknown>
    const b = is as Record<string, unknown>
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) diff(a[k], b[k], at.endsWith(" | ") ? `${at}${k}` : `${at}/${k}`, out)
    return out
}

/**
 * THE ALLOWED DIFFERENCES between the v1 stack's answers and today's, each
 * with its reason. Anything not matched here fails the test. Empty on the v1
 * stack the fixture was captured on.
 */
const ALLOWED: Array<{ why: string; match: (d: Diff, id: string, field: string) => boolean }> = []

function allowed(d: Diff): boolean {
    const i = d.at.indexOf(" | ")
    const id = d.at.slice(0, i)
    const field = d.at.slice(i + 3)
    return ALLOWED.some((a) => a.match(d, id, field))
}
