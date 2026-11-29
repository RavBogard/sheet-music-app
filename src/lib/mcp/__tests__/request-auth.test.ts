// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import {
    emailFrom,
    explicitAuthInfo,
    routeAuthOpts,
    routeCaller,
    routeTenant,
    tokenIdentityFrom,
    toolAuthInfo,
    toolCaller,
    uidFrom,
} from "../request-auth"
import { isReadOnlyToken, orgFrom } from "../org-context"
import { forSurface } from "../surfaces"
import { withFeatureGates } from "../tenant-tools"
import { createTenantDispatcher, tokenOrgOf, type TenantMcpPlan } from "../tenant-dispatch"

/**
 * request-auth.ts is the one reader of the verified bearer. Tool handlers: the
 * SDK v2 shape the server runs on (`ctx.http.authInfo`) and the v1 shape unit
 * fixtures still use (`extra.authInfo`) give the same answer. Routes: ONLY an
 * AuthInfo passed explicitly beside the Request; `req.auth` (which
 * mcp-handler's withMcpAuth still sets) is never read.
 */

const BEARER = {
    uid: "u-1",
    tokenId: "tok-1",
    parentTokenId: "root-1",
    orgId: "brotherslazaroff",
    kind: null,
    allowedTools: null,
}
/** SDK v1's handler shape: no longer read anywhere, kept only to prove that. */
const v1 = (extra: Record<string, unknown>) => ({ authInfo: { token: "t", clientId: "c", scopes: [], extra } })
const v2 = (extra: Record<string, unknown>) => ({
    mcpReq: { id: 1, _meta: {} },
    http: { authInfo: { token: "t", clientId: "c", scopes: [], extra } },
})

describe("toolCaller: only ctx.http.authInfo is read", () => {
    it("SDK v2's ctx.http.authInfo is the caller; a v1-shaped top-level authInfo is NOT read", () => {
        const a = toolCaller(v2(BEARER))
        expect(toolCaller(v1(BEARER) as never)).toEqual(toolCaller(undefined))
        expect(toolAuthInfo(v1(BEARER) as never)).toBeUndefined()
        // and a v1 field beside a real ctx changes nothing
        expect(toolCaller({ ...v1({ uid: "evil", orgId: "crc" }), ...v2(BEARER) } as never)).toEqual(a)
        expect(a).toEqual({
            uid: "u-1",
            tokenId: "tok-1",
            parentTokenId: "root-1",
            orgId: "brotherslazaroff",
            kind: null,
            readOnly: false,
            email: null,
        })
    })

    it("missing auth: no uid, tenant defaults to crc, not read-only, and nothing throws", () => {
        for (const src of [undefined, null, {}, { authInfo: {} }, { http: {} }, { http: { authInfo: {} } }, { http: "x" }, { http: { authInfo: "x" } }]) {
            const c = toolCaller(src as never)
            expect(c.uid).toBeNull()
            expect(c.tokenId).toBeNull()
            expect(c.orgId).toBe("crc")
            expect(c.readOnly).toBe(false)
            expect(c.email).toBeNull()
        }
        expect(toolAuthInfo(undefined)).toBeUndefined()
    })

    it("empty strings count as absent for uid, token and tenant", () => {
        const c = toolCaller(v2({ uid: "", tokenId: "", orgId: "", parentTokenId: "" }))
        expect(c).toMatchObject({ uid: null, tokenId: null, parentTokenId: null, orgId: "crc" })
    })

    it("read-only is a view_as bearer or an explicit readOnly flag", () => {
        expect(toolCaller(v2({ uid: "u", kind: "view_as" })).readOnly).toBe(true)
        expect(toolCaller(v2({ uid: "u", readOnly: true })).readOnly).toBe(true)
        expect(toolCaller(v2({ uid: "u", readOnly: "yes" })).readOnly).toBe(false)
        expect(isReadOnlyToken(v2({ uid: "u", kind: "view_as" }) as never)).toBe(true)
        expect(isReadOnlyToken(undefined)).toBe(false)
    })
})

describe("uidFrom / tokenIdentityFrom / emailFrom / orgFrom", () => {
    it("read the values from ctx.http.authInfo", () => {
        for (const src of [v2(BEARER)]) {
            expect(uidFrom(src)).toBe("u-1")
            expect(tokenIdentityFrom(src)).toEqual({
                uid: "u-1",
                tokenId: "tok-1",
                parentTokenId: "root-1",
                orgId: "brotherslazaroff",
            })
            expect(orgFrom(src as never)).toBe("brotherslazaroff")
        }
    })

    it("throw Unauthenticated MCP request when the uid is missing, on either shape", () => {
        for (const src of [{}, v1(BEARER), v2({}), v2({ orgId: "crc" })]) {
            expect(() => uidFrom(src as never)).toThrow("Unauthenticated MCP request")
            expect(() => tokenIdentityFrom(src as never)).toThrow("Unauthenticated MCP request")
            expect(() => orgFrom(src as never)).toThrow("Unauthenticated MCP request")
        }
    })

    it("tokenIdentityFrom also needs the caller's own tokenId", () => {
        expect(() => tokenIdentityFrom(v2({ uid: "u" }))).toThrow("Unauthenticated MCP request")
        expect(tokenIdentityFrom(v2({ uid: "u", tokenId: "t" }))).toEqual({
            uid: "u",
            tokenId: "t",
            parentTokenId: null,
            orgId: "crc",
        })
    })

    it("emailFrom: the platform bearer's email, null when absent or empty", () => {
        expect(emailFrom(v1({ uid: "u", email: "po@example.test" }) as never)).toBeNull()
        expect(emailFrom(v2({ uid: "u", email: "po@example.test" }))).toBe("po@example.test")
        expect(emailFrom(v2({ uid: "u", email: "" }))).toBeNull()
        expect(emailFrom(v2({ uid: "u" }))).toBeNull()
        expect(emailFrom(undefined)).toBeNull()
    })
})

describe("routeCaller / tokenOrgOf: only an AuthInfo passed beside the Request", () => {
    const withAuth = (extra: Record<string, unknown>) =>
        Object.assign(new Request("https://x.test/api/mcp", { method: "POST" }), { auth: { extra } })
    const passed = (extra: Record<string, unknown>) => ({ authInfo: { extra } })

    it("reads the passed AuthInfo", () => {
        expect(tokenOrgOf(passed({ uid: "u", orgId: "brotherslazaroff" }))).toBe("brotherslazaroff")
        expect(routeCaller(new Request("https://x.test/api/mcp"), passed(BEARER)).tokenId).toBe("tok-1")
        const bl = { authInfo: { extra: { uid: "u", orgId: "brotherslazaroff" } } }
        expect(routeTenant(new Request("https://x.test/api/mcp"), bl)).toBe("brotherslazaroff")
        expect(explicitAuthInfo(bl)).toBe(bl.authInfo)
        expect(explicitAuthInfo({ params: {} })).toBeUndefined()
    })

    it("never reads req.auth: a Request carrying one, with nothing passed, has no caller", () => {
        const req = withAuth({ uid: "u", orgId: "crc" })
        expect(routeTenant(req)).toBeNull()
        expect(routeCaller(req).uid).toBeNull()
        expect(tokenOrgOf(undefined)).toBeNull()
        // and a passed AuthInfo wins over whatever the Request carries
        expect(routeTenant(req, passed({ uid: "u", orgId: "brotherslazaroff" }))).toBe("brotherslazaroff")
    })

    it("missing auth FAILS CLOSED at the route: no AuthInfo, or no verified uid, is null — never crc", () => {
        const plain = new Request("https://x.test/api/mcp", { method: "POST" })
        expect(tokenOrgOf({})).toBeNull()
        expect(routeTenant(plain)).toBeNull()
        expect(routeCaller(plain).uid).toBeNull()
        expect(tokenOrgOf(passed({ orgId: "brotherslazaroff" }))).toBeNull()
        expect(routeTenant(plain, { authInfo: {} })).toBeNull()
    })

    it("a VERIFIED caller whose AuthInfo has no orgId is crc (the legacy rule verifyBearer also applies)", () => {
        expect(tokenOrgOf(passed({ uid: "u" }))).toBe("crc")
        expect(tokenOrgOf(passed({ uid: "u", orgId: "" }))).toBe("crc")
    })

    it("routeAuthOpts keeps only a real { authInfo } (a Next.js route context is dropped)", () => {
        const authInfo = { extra: { uid: "u" } }
        expect(routeAuthOpts({ authInfo })).toEqual({ authInfo })
        expect(routeAuthOpts({ authInfo, params: Promise.resolve({}) })).toEqual({ authInfo })
        expect(routeAuthOpts({ params: Promise.resolve({}) })).toBeUndefined()
        expect(routeAuthOpts({ authInfo: "x" })).toBeUndefined()
        expect(routeAuthOpts(undefined)).toBeUndefined()
    })

    const plan = async (orgId: string): Promise<TenantMcpPlan> => ({
        orgId,
        instructions: undefined,
        dropTools: new Set(),
        key: orgId,
    })
    function recorder() {
        const seen: Array<{ org: string; opts: unknown }> = []
        const dispatch = createTenantDispatcher(
            (p) => async (_req, opts) => {
                seen.push({ org: p.orgId, opts })
                return new Response(p.orgId)
            },
            { plan },
        )
        return { seen, dispatch }
    }
    const blInfo = { extra: { uid: "u", orgId: "brotherslazaroff" } }

    it("the dispatcher: the tenant comes only from the passed { authInfo }, which is forwarded; req.auth is ignored", async () => {
        const { seen, dispatch } = recorder()
        const res = await dispatch(withAuth({ uid: "u", orgId: "crc" }), { authInfo: blInfo })
        expect(await res.text()).toBe("brotherslazaroff")
        expect(seen[0]).toEqual({ org: "brotherslazaroff", opts: { authInfo: blInfo } })
        // req.auth alone is not enough, and a Next.js context is not auth.
        expect((await dispatch(withAuth({ uid: "u", orgId: "crc" }))).status).toBe(401)
        expect((await dispatch(withAuth({ uid: "u", orgId: "crc" }), { params: Promise.resolve({}) } as never)).status).toBe(401)
        expect(seen).toHaveLength(1)
    })
})

describe("the registration wrappers read the caller through the accessor, on either shape", () => {
    function capture(wrap: (s: never) => unknown) {
        const handlers = new Map<string, (...a: unknown[]) => unknown>()
        const server = {
            registerTool(name: string, _c: unknown, h: (...a: unknown[]) => unknown) {
                handlers.set(name, h)
            },
        }
        return { handlers, server: wrap(server as never) as { registerTool: (...a: unknown[]) => unknown } }
    }

    it("forSurface refuses a write tool for a v2 view_as context, without calling it", async () => {
        const { handlers, server } = capture((s) => forSurface(s, "authoring"))
        const write = vi.fn(async () => ({ content: [] }))
        server.registerTool("create_setlist", {}, write)
        const r = (await handlers.get("create_setlist")!({ name: "x" }, v2({ uid: "po", kind: "view_as" }))) as {
            isError?: boolean
            content: Array<{ text: string }>
        }
        expect(r.isError).toBe(true)
        expect(JSON.parse(r.content[0].text).error.machine_code).toBe("read_only_token")
        expect(write).not.toHaveBeenCalled()
    })

    it("withFeatureGates takes the tenant from a v2 context", async () => {
        const isOn = vi.fn(async () => false)
        const { handlers, server } = capture((s) => withFeatureGates(s, isOn))
        server.registerTool("get_mix", {}, vi.fn(async () => ({ content: [] })))
        const r = (await handlers.get("get_mix")!({}, v2({ uid: "u", orgId: "brotherslazaroff" }))) as {
            isError?: boolean
        }
        expect(isOn).toHaveBeenCalledWith("brotherslazaroff", "mixer")
        expect(r.isError).toBe(true)
    })
})
