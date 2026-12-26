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
import { BAND_DROPPED_TOOLS, FEATURE_TOOLS } from "@/lib/mcp/tenant-tools"
import { PARITY_CASES, buildRequest, recordResponse, sha, type ParityCase, type ResponseRecord, type SurfaceKey } from "./helpers/transport-parity"

const FIXTURE = path.join(__dirname, "fixtures", "transport-parity.json")
/** The committed MCP App bundle the drop-zone resource serves. */
const DROPZONE_BUNDLE = path.join(__dirname, "..", "..", "..", "mcp-apps", "dist", "chart-dropzone.html")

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
            for (const d of diff(actsAsBand(id) ? withoutBandDropped(was[id]) : was[id], now[id], `${id} | `)) if (!allowed(d)) unexpected.push(d)
        }
        expect(unexpected).toEqual([])
    })
})

/** The requests answered as Brothers Lazaroff (its own, and its bearer at crc's address). */
function actsAsBand(id: string): boolean {
    return id.startsWith("crc:other-tenant-bearer") || (id.startsWith("bl:") && !id.startsWith("bl:other-tenant-bearer"))
}

/**
 * Since 2026-12-26 a band is not listed the congregation-only tools
 * (BAND_DROPPED_TOOLS), and its guide no longer tells it to ignore them. The
 * v1 record without those entries and that line is what a band must now get:
 * every other entry, in the same order.
 */
function withoutBandDropped<T>(record: T): T {
    if (Array.isArray(record)) {
        return record.filter((v) => !BAND_DROPPED_TOOLS.includes((v as { name?: string } | null)?.name ?? "")).map(withoutBandDropped) as T
    }
    if (typeof record === "string") {
        return record.replace("- Ignore the tools for books, page numbers and honors: they are not used here.\n", "") as T
    }
    if (record === null || typeof record !== "object") return record
    return Object.fromEntries(Object.entries(record).map(([k, v]) => [k, withoutBandDropped(v)])) as T
}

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
 * with its reason. Anything not matched here fails the test.
 */
const ALLOWED: Array<{ why: string; match: (d: Diff, id: string, field: string) => boolean }> = [
    {
        why:
            "Cache-Control: every MCP response and 401 now says no-store (SSE: no-store, no-transform). v1 sent " +
            "no-cache on SSE answers and nothing on the rest. Answers are per caller and must not be kept by any cache.",
        match: (d, _id, field) =>
            field === "headers/cache-control" &&
            (d.from === undefined || d.from === "no-cache") &&
            (d.to === "no-store" || d.to === "no-store, no-transform"),
    },
    {
        why:
            "initialize advertises listChanged:false (v1: true) for tools and resources. Nothing here ever sends the " +
            "notice; with it advertised a 2026 client holds subscriptions/listen open to the function limit and " +
            "reconnects forever (transport.ts).",
        match: (d, id, field) =>
            /:(reader-bearer:)?initialize$/.test(id) &&
            /^body\/result\/capabilities\/(tools|resources)\/listChanged$/.test(field) &&
            d.from === true &&
            d.to === false,
    },
    {
        why:
            "An unknown tool is a JSON-RPC -32602 error (\"Tool X not found\", the spec's answer) where v1 caught the " +
            "same error into an isError result reading \"MCP error -32602: Tool X not found\". SDK v2 throws it " +
            "before any tool runs; no tool's own result or validation envelope is involved.",
        match: (d, _id, field) => {
            if (field === "body/result") {
                const r = d.from as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
                return d.to === undefined && r?.isError === true && /^MCP error -32602: Tool \w+ not found$/.test(r.content?.[0]?.text ?? "")
            }
            if (field === "body/error") {
                const e = d.to as { code?: number; message?: string } | undefined
                return d.from === undefined && e?.code === -32602 && /^Tool \w+ not found$/.test(e.message ?? "")
            }
            return false
        },
    },
    {
        why:
            "A band has no prayer-book tools (2026-12-26, BAND_DROPPED_TOOLS), so its two calls to them (list_books, " +
            "lookup_book_page) answer as any unknown tool does: JSON-RPC -32602, \"Tool X not found\".",
        match: (d, id, field) => {
            if (!actsAsBand(id)) return false
            if (/^body(\/\d+)?\/result$/.test(field)) return d.from !== undefined && d.to === undefined
            if (!/^body(\/\d+)?\/error$/.test(field)) return false
            const e = d.to as { code?: number; message?: string } | undefined
            return d.from === undefined && e?.code === -32602 && /^Tool (list_books|lookup_book_page) not found$/.test(e.message ?? "")
        },
    },
    {
        why:
            "An unparseable or empty JSON body now gets HTTP 400 + JSON-RPC -32700 Parse error. On v1 mcp-handler " +
            "1.x threw inside its own handler and never answered (a 60 s function timeout on Vercel).",
        match: (d, id, field) => {
            if (!/:(invalid-json|empty-body)$/.test(id)) return false
            if (field === "status") return d.from === 0 && d.to === 400
            if (field === "framing") return d.from === "no-response" && d.to === "json"
            if (field === "headers/content-type") return d.from === undefined && d.to === "application/json"
            if (field === "body") {
                const e = d.to as { error?: { code?: number } } | undefined
                return d.from === null && e?.error?.code === -32700
            }
            return false
        },
    },
    {
        why:
            "GET and DELETE on the address (405, same JSON-RPC body as v1) now also carry Content-Type: " +
            "application/json and Allow: POST, which a 405 is meant to carry.",
        match: (d, id, field) =>
            /:(GET|DELETE)$/.test(id) &&
            d.from === undefined &&
            ((field === "headers/content-type" && d.to === "application/json") || (field === "headers/allow" && d.to === "POST")),
    },
    {
        why:
            "A tools/list entry's hash: the entry itself is compared field by field against the recorded entries in " +
            "tool-list-schemas.golden.test.ts (the v1 record, re-captured once since, when notify_band and the four " +
            "deletes became confirmed two-step calls). Here only the name at each position must be unchanged: a name " +
            "difference is not allowed by anything here.",
        match: (_d, _id, field) => /^body\/result\/tools\/\d+\/sha$/.test(field),
    },
    {
        why:
            "The agent guide gained its 'Actions that need a yes' section (and, in CRC's guide, one cheat-sheet line) " +
            "when notify_band and the four deletes became confirmed two-step calls. CRC's guide is pinned byte for " +
            "byte by src/__tests__/mt-p4-mcp-instructions.golden.test.ts, Brothers Lazaroff's by the tenant-mcp " +
            "snapshot; here the instructions must be exactly the v1 text once that section and that " +
            "line are taken out.",
        match: (d, id, field) =>
            /:(reader-bearer:)?initialize$/.test(id) &&
            field === "body/result/instructions" &&
            typeof d.from === "string" &&
            typeof d.to === "string" &&
            d.to !== d.from &&
            withoutConfirmGuidance(withoutStageMaps(withoutMonitorMap(d.to))) === d.from,
    },
    {
        why:
            "Stage maps (2026-12-06, feature stageMaps, on for crc and Brothers Lazaroff) added 15 tools (generate_stage_sheet with slice C), registered " +
            "last, so they appear only as new entries after every recorded one, in every answer that lists tools. " +
            "Each new entry must be one of the stage-map tools (FEATURE_TOOLS.stageMaps); the recorded entries " +
            "before them are unchanged.",
        match: (d, _id, field) =>
            /^body\/result\/tools\/\d+$/.test(field) &&
            d.from === undefined &&
            FEATURE_TOOLS.stageMaps.includes((d.to as { name?: string } | undefined)?.name ?? ""),
    },
    {
        why:
            "Monitors from the map (2026-12-06, mixer feature, crc only) added get_usual_mix, get_desk_sync and " +
            "undo_usual_mix, registered last (after the stage-map tools), so they appear only as new entries after " +
            "every recorded one in crc's tool lists.",
        match: (d, _id, field) =>
            /^body\/result\/tools\/\d+$/.test(field) &&
            d.from === undefined &&
            ["get_usual_mix", "get_desk_sync", "undo_usual_mix"].includes((d.to as { name?: string } | undefined)?.name ?? ""),
    },
    {
        why:
            "Chart sources (2026-12-24, both tenants) added set_chart_source, get_chart_source and " +
            "remove_chart_source, registered last, so they appear only as new entries after every recorded one.",
        match: (d, _id, field) =>
            /^body\/result\/tools\/\d+$/.test(field) &&
            d.from === undefined &&
            ["set_chart_source", "get_chart_source", "remove_chart_source"].includes((d.to as { name?: string } | undefined)?.name ?? ""),
    },
    {
        why:
            "Stage maps: the platform server's tenant list names each tenant's switched-on features, and the new " +
            "stageMaps feature is on for crc and Brothers Lazaroff, so it appears once, last, in each list.",
        match: (d, id, field) =>
            id.startsWith("platform:") && /\/featuresOn\/\d+$/.test(field) && d.from === undefined && d.to === "stageMaps",
    },
    {
        why:
            "Service recording slice A2a (2026-12-10, feature serviceRecordings) added the four recorder tools, registered " +
            "last (after the monitor-map tools). The flag is OFF in code for both tenants (production stays off until " +
            "hardware exists), so today no answer lists them and this allowance matches nothing; it stays, unchanged, " +
            "for the day the flag is on: they then appear only as new entries after every recorded one, and each " +
            "must be one of FEATURE_TOOLS.serviceRecordings.",
        match: (d, _id, field) =>
            /^body\/result\/tools\/\d+$/.test(field) &&
            d.from === undefined &&
            FEATURE_TOOLS.serviceRecordings.includes((d.to as { name?: string } | undefined)?.name ?? ""),
    },
    {
        why:
            "Service recording (2026-12-10): while the serviceRecordings feature is off in code for crc and Brothers Lazaroff " +
            "this matches nothing; once it is on it appears once, last (after stageMaps), in each tenant's featuresOn " +
            "list on the platform server.",
        match: (d, id, field) =>
            id.startsWith("platform:") && /\/featuresOn\/\d+$/.test(field) && d.from === undefined && d.to === "serviceRecordings",
    },
    {
        why:
            "The drop-zone resource's HTML is the committed MCP App bundle, rebuilt with ext-apps 2.x " +
            "(npm run build:mcp-apps; its sources are unchanged, so its src-hash banner is too). The served " +
            "text must be exactly the committed file; the resource's uri, mimeType and _meta (CSP) are unchanged.",
        match: (d, id, field) =>
            /:resources\/read:dropzone$/.test(id) &&
            field === "body/result/contents/0/text" &&
            d.to === `sha256:${sha(fs.readFileSync(DROPZONE_BUNDLE, "utf8"))}`,
    },
    {
        why:
            "A tools/call that leaves out `arguments` entirely: SDK v2 hands the tool `{}` (MCP makes `arguments` " +
            "optional) where v1 handed it `undefined`. The answer is still the validation_error envelope, same shape " +
            "and code; its diagnosis now names the missing required field (`id: … expected string, received " +
            "undefined`) instead of the root (`(root): … expected object, received undefined`). The tool sees the " +
            "same thing it would for `arguments: {}`, which is unchanged.",
        match: (d, id, field) =>
            id === "crc:validation:get_setlist (no arguments)" &&
            ((field === "body/result/content/0/text/__json/error/message" &&
                d.from === "Invalid arguments — get_setlist: (root): Invalid input: expected object, received undefined" &&
                d.to === "Invalid arguments — get_setlist: id: Invalid input: expected string, received undefined") ||
                (field === "body/result/content/0/text/__json/issues/0/path" && d.from === "" && d.to === "id") ||
                (field === "body/result/content/0/text/__json/issues/0/message" &&
                    d.from === "Invalid input: expected object, received undefined" &&
                    d.to === "Invalid input: expected string, received undefined")),
    },
]

/**
 * The agent guide as it was before stage maps: the "Stage maps" section, the
 * two confirmed stage tools on the cheat-sheet line and "stage maps" in a
 * generated guide's "Switched on" facts removed. The section is followed by
 * another section in CRC's guide and ends a generated guide.
 */
function withoutStageMaps(text: string): string {
    return text
        .replace(/\n## Stage maps\n[\s\S]*?(?=\n## )/, "")
        .replace(/\n\n## Stage maps\n[\s\S]*?\n$/, "\n")
        .replace(",\n  `finalize_stage_plan`, `enable_stage_emails`", "")
        .replace(/(- Switched on: [^\n]*?), stage maps\./, "$1.")
}

/** CRC's guide before monitors from the map: the wedge section's step 6 removed. */
function withoutMonitorMap(text: string): string {
    return text.replace(/\n6\. Wedges come from the stage plan\.[\s\S]*?on the console\.\n/, "\n")
}

/** The agent guide as it was before the confirmed tools: their section and cheat-sheet line removed. */
function withoutConfirmGuidance(text: string): string {
    return text
        .replace(/\n## Actions that need a yes\n[\s\S]*?(?=\n## )/, "")
        .replace(
            "- Needs a yes (preview first, then `confirmToken`): `notify_band`,\n  `delete_setlist`, `delete_chart`, `delete_template`, `delete_contact`\n",
            "",
        )
}

function allowed(d: Diff): boolean {
    const i = d.at.indexOf(" | ")
    const id = d.at.slice(0, i)
    const field = d.at.slice(i + 3)
    return ALLOWED.some((a) => a.match(d, id, field))
}
