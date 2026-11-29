// @vitest-environment node
/**
 * The route-level auth argument, end to end through the REAL buildMcpHandler,
 * on SDK v2.
 *
 * build-handler.ts verifies the bearer itself (verifyBearer, through
 * withMcpAuth) and passes the verified AuthInfo explicitly, as `{ authInfo }`,
 * through the crl_read_ gate to the tenant dispatcher and on to the SDK's
 * handler. So:
 *   - the exported route handler takes the Request only: a caller-supplied
 *     second argument (or Next.js's own `{ params }`) changes nothing;
 *   - the tenant that answers is the VERIFIED bearer's;
 *   - the dispatcher refuses, never defaulting to crc, when the verified
 *     AuthInfo has no uid, with the same 401 challenge withMcpAuth gives.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => {
        throw new Error("no Firestore here: a tool body ran")
    }),
    getAuth: vi.fn(),
    getStorage: vi.fn(),
}))
const state = vi.hoisted(() => ({ orgId: "crc" as string | undefined, kind: null as string | null, uid: "u-route" as string | null }))
vi.mock("@/lib/mcp/auth", () => ({
    verifyBearer: vi.fn(async () => ({
        uid: state.uid,
        tokenId: "tok",
        parentTokenId: null,
        orgId: state.orgId,
        kind: state.kind,
        allowedTools: state.kind === "setlist_reader" ? ["list_setlists", "get_setlist", "get_congregation_context"] : null,
    })),
}))
vi.mock("@/lib/org/access", () => ({ listTenantMembers: vi.fn(async () => []) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

import { buildMcpHandler } from "@/lib/mcp/build-handler"
import { withTenantPin } from "@/lib/mcp/tenant-tools"

type RouteFn = (req: Request, ctx?: unknown) => Promise<Response>
const authoring = buildMcpHandler("authoring", "/api") as RouteFn

function rpc(body: unknown, token: string | null = "crl_live_x", host = "www.centralreform.live"): Request {
    return new Request("https://internal.vercel/api/mcp", {
        method: "POST",
        headers: {
            host,
            "x-forwarded-host": host,
            "x-forwarded-proto": "https",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify(body),
    })
}

async function result(res: Response): Promise<Record<string, unknown>> {
    const text = await res.text()
    const line = text.split("\n").find((l) => l.startsWith("data: "))
    const msg = JSON.parse(line ? line.slice(6) : text) as { result?: Record<string, unknown> }
    if (!msg.result) throw new Error(`no result (${res.status}): ${text.slice(0, 200)}`)
    return msg.result
}

async function toolNames(res: Response): Promise<string[]> {
    return ((await result(res)).tools as Array<{ name: string }>).map((t) => t.name)
}

const LIST = { jsonrpc: "2.0", id: 1, method: "tools/list" }
const v2 = (orgId: string | undefined, uid: string | null = "u-route") => ({
    authInfo: { token: "t", clientId: "c", scopes: [], extra: { uid, orgId } },
})

beforeEach(() => {
    state.orgId = "crc"
    state.kind = null
    state.uid = "u-route"
})

describe("a caller-supplied second argument is dropped at the exported handler", () => {
    it("the review's probe: a valid CRC bearer plus an injected BL { authInfo } gets CRC's own tools", async () => {
        const plain = await toolNames(await authoring(rpc(LIST)))
        expect(plain).toContain("get_mix")
        const probed = await toolNames(await authoring(rpc(LIST), v2("brotherslazaroff")))
        expect(probed).toEqual(plain)
    })

    it("a Next.js route context in the second slot changes nothing", async () => {
        state.orgId = "brotherslazaroff"
        const viaCtx = await toolNames(await authoring(rpc(LIST), { params: Promise.resolve({}) }))
        expect(viaCtx).not.toContain("get_mix") // the verifier's BL, not a crc default
    })

    it("a verified caller whose AuthInfo carries no orgId is served as crc (the legacy rule)", async () => {
        state.orgId = undefined
        expect(await toolNames(await authoring(rpc(LIST)))).toContain("get_mix")
    })
})

describe("the verified AuthInfo is the one carried through every wrapper", () => {
    it("a verified BL bearer is served by BL's server", async () => {
        const crcList = await toolNames(await authoring(rpc(LIST)))
        state.orgId = "brotherslazaroff"
        const blList = await toolNames(await authoring(rpc(LIST)))
        expect(blList).not.toContain("get_mix")
        expect(blList.length).toBeLessThan(crcList.length)
        // and an injected crc { authInfo } beside it changes nothing
        expect(await toolNames(await authoring(rpc(LIST), v2("crc")))).toEqual(blList)
    })

    it("also through the crl_read_ gate's scoped branch", async () => {
        state.kind = "setlist_reader"
        state.orgId = "brotherslazaroff"
        const names = await toolNames(await authoring(rpc(LIST, "crl_read_x")))
        expect(names.sort()).toEqual(["get_congregation_context", "get_setlist", "list_setlists"])
    })

    it("FAILS CLOSED: a verified AuthInfo with no uid is refused by the dispatcher with withMcpAuth's own challenge, on both tenants' addresses", async () => {
        for (const host of ["www.centralreform.live", "www.brotherslazaroff.live"]) {
            state.uid = "u-route"
            const theirs = await authoring(rpc(LIST, null, host)) // no bearer: withMcpAuth answers
            state.uid = null
            const ours = await authoring(rpc(LIST, "crl_live_x", host)) // an AuthInfo without a uid: the dispatcher answers
            expect(theirs.status).toBe(401)
            expect(ours.status).toBe(401)
            const www = theirs.headers.get("www-authenticate")
            expect(www).toContain("resource_metadata=")
            expect(www).toContain(host === "www.centralreform.live" ? "centralreform" : "brotherslazaroff")
            expect(ours.headers.get("www-authenticate")).toBe(www)
            expect(ours.headers.get("content-type")).toBe(theirs.headers.get("content-type"))
            expect(await ours.text()).toBe(await theirs.text())
        }
    })
})

describe("a tool context whose tenant differs from the route's tenant is refused (withTenantPin)", () => {
    it("through the real handler, a malformed call is answered with the validation envelope first", async () => {
        state.orgId = "brotherslazaroff"
        const r = await result(
            await authoring(rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "get_setlist", arguments: {} } })),
        )
        expect(JSON.parse((r.content as Array<{ text: string }>)[0].text).error.machine_code).toBe("validation_error")
    })

    it("unit: a v2 ctx (ctx.http.authInfo) of another tenant is refused; the same tenant and the legacy no-org caller pass", async () => {
        const handlers = new Map<string, (...a: unknown[]) => unknown>()
        const fake = { registerTool: (n: string, _c: unknown, h: (...a: unknown[]) => unknown) => void handlers.set(n, h) }
        const tool = vi.fn(async () => ({ content: [] }))
        const blServer = withTenantPin(fake as never, "brotherslazaroff") as unknown as typeof fake
        blServer.registerTool("list_setlists", {}, tool)
        const h = handlers.get("list_setlists")!
        const ctx = (orgId?: string) => ({ http: { authInfo: { extra: { uid: "u", orgId } } } })
        const refused = (await h({}, ctx("crc"))) as { isError: boolean; content: Array<{ text: string }> }
        expect(refused.isError).toBe(true)
        expect(JSON.parse(refused.content[0].text).error.machine_code).toBe("tenant_mismatch")
        expect(tool).not.toHaveBeenCalled()
        await h({}, ctx("brotherslazaroff"))
        expect(tool).toHaveBeenCalledTimes(1)
        // A no-org verified caller is crc: refused on BL's server, allowed on crc's.
        expect(((await h({}, ctx(undefined))) as { isError?: boolean }).isError).toBe(true)
        const crcServer = withTenantPin(fake as never, "crc") as unknown as typeof fake
        crcServer.registerTool("list_setlists", {}, tool)
        await handlers.get("list_setlists")!({}, ctx(undefined))
        expect(tool).toHaveBeenCalledTimes(2)
    })
})
