// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import {
    emailFrom,
    explicitAuthInfo,
    requestAuthInfo,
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
 * request-auth.ts is the one reader of the verified bearer. It must read the
 * SDK v1 shapes the server runs on today (`extra.authInfo`, `req.auth`) and the
 * v2 shapes it will run on (`ctx.http.authInfo`, an AuthInfo passed beside the
 * Request), and give the same answer for both.
 */

const BEARER = {
    uid: "u-1",
    tokenId: "tok-1",
    parentTokenId: "root-1",
    orgId: "brotherslazaroff",
    kind: null,
    allowedTools: null,
}
const v1 = (extra: Record<string, unknown>) => ({ authInfo: { token: "t", clientId: "c", scopes: [], extra } })
const v2 = (extra: Record<string, unknown>) => ({
    mcpReq: { id: 1, _meta: {} },
    http: { authInfo: { token: "t", clientId: "c", scopes: [], extra } },
})

describe("toolCaller: both handler shapes give the same caller", () => {
    it("v1 extra.authInfo and v2 ctx.http.authInfo normalise identically", () => {
        const a = toolCaller(v1(BEARER))
        const b = toolCaller(v2(BEARER))
        expect(a).toEqual(b)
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
        for (const src of [undefined, null, {}, { authInfo: {} }, { http: {} }, { http: { authInfo: {} } }]) {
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

    it("read-only is a view_as bearer or an explicit readOnly flag, on either shape", () => {
        expect(toolCaller(v1({ uid: "u", kind: "view_as" })).readOnly).toBe(true)
        expect(toolCaller(v2({ uid: "u", kind: "view_as" })).readOnly).toBe(true)
        expect(toolCaller(v2({ uid: "u", readOnly: true })).readOnly).toBe(true)
        expect(toolCaller(v2({ uid: "u", readOnly: "yes" })).readOnly).toBe(false)
        expect(isReadOnlyToken(v2({ uid: "u", kind: "view_as" }) as never)).toBe(true)
        expect(isReadOnlyToken(undefined)).toBe(false)
    })
})

describe("uidFrom / tokenIdentityFrom / emailFrom / orgFrom", () => {
    it("read the same values from v1 and v2", () => {
        for (const src of [v1(BEARER), v2(BEARER)]) {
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
        for (const src of [{}, v1({}), v2({}), v2({ orgId: "crc" })]) {
            expect(() => uidFrom(src)).toThrow("Unauthenticated MCP request")
            expect(() => tokenIdentityFrom(src)).toThrow("Unauthenticated MCP request")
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
        expect(emailFrom(v1({ uid: "u", email: "po@example.test" }))).toBe("po@example.test")
        expect(emailFrom(v2({ uid: "u", email: "po@example.test" }))).toBe("po@example.test")
        expect(emailFrom(v2({ uid: "u", email: "" }))).toBeNull()
        expect(emailFrom(v2({ uid: "u" }))).toBeNull()
        expect(emailFrom(undefined)).toBeNull()
    })
})

describe("routeCaller / tokenOrgOf: v1 req.auth and an AuthInfo passed beside the Request", () => {
    const withAuth = (extra: Record<string, unknown>) =>
        Object.assign(new Request("https://x.test/api/mcp", { method: "POST" }), { auth: { extra } })

    it("reads mcp-handler v1's req.auth", () => {
        expect(tokenOrgOf(withAuth({ uid: "u", orgId: "brotherslazaroff" }))).toBe("brotherslazaroff")
        expect(routeCaller(withAuth(BEARER)).tokenId).toBe("tok-1")
    })

    it("routeTenant reads an explicitly passed AuthInfo; the dispatcher's tokenOrgOf reads only req.auth", () => {
        const plain = new Request("https://x.test/api/mcp", { method: "POST" })
        const bl = { authInfo: { extra: { uid: "u", orgId: "brotherslazaroff" } } }
        expect(routeTenant(plain, bl)).toBe("brotherslazaroff")
        expect(explicitAuthInfo(bl)).toBe(bl.authInfo)
        expect(explicitAuthInfo({ params: {} })).toBeUndefined()
        expect(requestAuthInfo(withAuth({ uid: "u", orgId: "crc" }))).toEqual({ extra: { uid: "u", orgId: "crc" } })
        expect(tokenOrgOf(withAuth({ uid: "u", orgId: "crc" }))).toBe("crc")
    })

    it("missing auth FAILS CLOSED at the route: no AuthInfo, or no verified uid, is null — never crc", () => {
        const plain = new Request("https://x.test/api/mcp", { method: "POST" })
        expect(tokenOrgOf(plain)).toBeNull()
        expect(routeTenant(plain)).toBeNull()
        expect(routeCaller(plain).uid).toBeNull()
        expect(tokenOrgOf(withAuth({ orgId: "brotherslazaroff" }))).toBeNull()
        expect(routeTenant(plain, { authInfo: {} })).toBeNull()
    })

    it("a VERIFIED caller whose AuthInfo has no orgId is crc (the legacy rule verifyBearer also applies)", () => {
        expect(tokenOrgOf(withAuth({ uid: "u" }))).toBe("crc")
        expect(tokenOrgOf(withAuth({ uid: "u", orgId: "" }))).toBe("crc")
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
    function recorder(authSource?: "request" | "explicit") {
        const seen: Array<{ org: string; opts: unknown }> = []
        const dispatch = createTenantDispatcher(
            (p) => async (_req, opts) => {
                seen.push({ org: p.orgId, opts })
                return new Response(p.orgId)
            },
            { plan, authSource },
        )
        return { seen, dispatch }
    }
    const blInfo = { extra: { uid: "u", orgId: "brotherslazaroff" } }

    it("default ('request'): the tenant comes only from req.auth; a passed { authInfo } is ignored and not forwarded", async () => {
        const { seen, dispatch } = recorder()
        const res = await dispatch(withAuth({ uid: "u", orgId: "crc" }), { authInfo: blInfo })
        expect(await res.text()).toBe("crc")
        expect(seen[0]).toEqual({ org: "crc", opts: undefined })
        // No req.auth: refused, whatever was passed.
        const none = await dispatch(new Request("https://x.test/api/mcp", { method: "POST" }), { authInfo: blInfo })
        expect(none.status).toBe(401)
        expect(seen).toHaveLength(1)
    })

    it("'explicit': the tenant comes only from the passed { authInfo }, which is forwarded; req.auth is ignored", async () => {
        const { seen, dispatch } = recorder("explicit")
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
