// @vitest-environment node
/**
 * POST /api/mcp/oauth/token: what the route returns and refuses, per grant.
 * The stores are mocked here (oauth-tokens.ts is exercised against a real
 * Firestore in mcp-oauth-tokens.emulator.test.ts).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/logger", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
vi.mock("@/lib/firebase-admin", () => ({ initAdmin: vi.fn(() => true), getFirestore: vi.fn() }))

const CRC = "https://www.centralreform.live"
const BL = "https://www.brotherslazaroff.live"
const CB = "https://claude.ai/api/mcp/auth_callback"

const state = vi.hoisted(() => ({
    code: null as Record<string, unknown> | null,
    issued: [] as Array<Record<string, unknown>>,
    owner: null as { uid: string; orgId: string } | null,
    rotate: null as unknown,
    rotateCalls: [] as Array<Record<string, unknown>>,
    members: new Set<string>(),
    limited: null as Response | null,
}))
vi.mock("@/lib/mcp/oauth", () => ({
    consumeAuthCode: vi.fn(async () => state.code),
    getClient: vi.fn(async () => ({ clientId: "c1", clientName: "Claude", redirectUris: [CB], createdAt: null })),
    verifyPkceS256: vi.fn((v: string) => v === "good-verifier"),
}))
vi.mock("@/lib/mcp/oauth-tokens", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/lib/mcp/oauth-tokens")>()
    return {
        mcpResourceFor: actual.mcpResourceFor,
        oauthTokenLabel: actual.oauthTokenLabel,
        issueOAuthTokens: vi.fn(async (input: Record<string, unknown>) => {
            state.issued.push(input)
            return { accessToken: "crl_live_new", refreshToken: "crl_rt_new", expiresIn: 3600, tokenId: "tok-1" }
        }),
        peekRefreshToken: vi.fn(async () => state.owner),
        rotateRefreshToken: vi.fn(async (input: Record<string, unknown>) => {
            state.rotateCalls.push(input)
            return state.rotate
        }),
    }
})
vi.mock("@/lib/org/membership-server", () => ({
    resolveMintOrg: vi.fn(async (uid: string, orgId: string) =>
        state.members.has(`${uid}@${orgId}`) ? { ok: true, orgId } : { ok: false, orgId, message: "not a member" },
    ),
}))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => state.limited) }))

import { POST } from "@/app/api/mcp/oauth/token/route"

function tokenReq(body: Record<string, string | string[]>, opts: { orgId?: string; base?: string } = {}): NextRequest {
    const base = opts.base ?? CRC
    const form = new URLSearchParams()
    for (const [k, v] of Object.entries(body)) for (const x of Array.isArray(v) ? v : [v]) form.append(k, x)
    return new NextRequest(`${base}/api/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-org-id": opts.orgId ?? "crc" },
        body: form.toString(),
    })
}

const codeBody = (over: Record<string, string | string[]> = {}) => ({
    grant_type: "authorization_code",
    code: "the-code",
    redirect_uri: CB,
    client_id: "c1",
    code_verifier: "good-verifier",
    ...over,
})

const refreshBody = (over: Record<string, string | string[]> = {}) => ({
    grant_type: "refresh_token",
    refresh_token: "crl_rt_old",
    client_id: "c1",
    ...over,
})

function storedCode(over: Record<string, unknown> = {}) {
    return { clientId: "c1", uid: "alice", codeChallenge: "x", redirectUri: CB, scope: null, orgId: "crc", resource: `${CRC}/api/mcp`, ...over }
}

beforeEach(() => {
    state.code = storedCode()
    state.issued = []
    state.owner = { uid: "alice", orgId: "crc" }
    state.rotate = { ok: true, accessToken: "crl_live_r", refreshToken: "crl_rt_r", expiresIn: 3600, scope: null, tokenId: "tok-1" }
    state.rotateCalls = []
    state.members = new Set(["alice@crc", "alice@brotherslazaroff"])
    state.limited = null
})

describe("authorization_code grant", () => {
    it("returns an hour-long bearer and a refresh token, bound to the code's tenant and resource", async () => {
        const res = await POST(tokenReq(codeBody()))
        expect(res.status).toBe(200)
        expect(res.headers.get("cache-control")).toBe("no-store")
        const body = await res.json()
        expect(body).toMatchObject({ access_token: "crl_live_new", token_type: "Bearer", expires_in: 3600, refresh_token: "crl_rt_new" })
        expect(state.issued[0]).toMatchObject({ uid: "alice", orgId: "crc", clientId: "c1", resource: `${CRC}/api/mcp` })
    })

    it("labels the connection with the self-reported name, never as plain 'Claude'", async () => {
        await POST(tokenReq(codeBody()))
        const label = state.issued[0].label as string
        expect(label).toContain('"Claude"')
        expect(label).toContain("self-reported")
        expect(label).toContain("claude.ai")
        expect(label.startsWith("Claude")).toBe(false)
    })

    it("Brothers Lazaroff: a BL code mints for BL and its resource", async () => {
        state.code = storedCode({ orgId: "brotherslazaroff", resource: `${BL}/api/mcp` })
        const res = await POST(tokenReq(codeBody({ resource: `${BL}/api/mcp` }), { orgId: "brotherslazaroff", base: BL }))
        expect(res.status).toBe(200)
        expect(state.issued[0]).toMatchObject({ orgId: "brotherslazaroff", resource: `${BL}/api/mcp` })
    })

    it("a resource matching the code is accepted; another tenant's is invalid_target", async () => {
        expect((await POST(tokenReq(codeBody({ resource: `${CRC}/api/mcp` })))).status).toBe(200)
        const res = await POST(tokenReq(codeBody({ resource: `${BL}/api/mcp` })))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe("invalid_target")
        expect(state.issued).toHaveLength(1)
    })

    it("two resource values are invalid_target", async () => {
        const res = await POST(tokenReq(codeBody({ resource: [`${CRC}/api/mcp`, `${CRC}/api/mcp`] })))
        expect((await res.json()).error).toBe("invalid_target")
        expect(state.issued).toHaveLength(0)
    })

    it("a code from before resource binding binds to this address's resource", async () => {
        state.code = storedCode({ resource: null })
        await POST(tokenReq(codeBody()))
        expect(state.issued[0]).toMatchObject({ resource: `${CRC}/api/mcp` })
    })

    it.each([
        ["unknown or spent code", () => (state.code = null), "invalid_grant"],
        ["client mismatch", () => (state.code = storedCode({ clientId: "other" })), "invalid_grant"],
        ["redirect mismatch", () => (state.code = storedCode({ redirectUri: "https://claude.com/api/mcp/auth_callback" })), "invalid_grant"],
    ])("%s → %s, nothing minted", async (_l, arrange, error) => {
        arrange()
        const res = await POST(tokenReq(codeBody()))
        expect((await res.json()).error).toBe(error)
        expect(state.issued).toHaveLength(0)
    })

    it("a bad PKCE verifier → invalid_grant", async () => {
        const res = await POST(tokenReq(codeBody({ code_verifier: "wrong" })))
        expect((await res.json()).error).toBe("invalid_grant")
        expect(state.issued).toHaveLength(0)
    })

    it("membership lost since authorize → access_denied", async () => {
        state.members = new Set()
        const res = await POST(tokenReq(codeBody()))
        expect(res.status).toBe(403)
        expect((await res.json()).error).toBe("access_denied")
        expect(state.issued).toHaveLength(0)
    })
})

describe("refresh_token grant", () => {
    it("rotates: returns the new pair with expires_in", async () => {
        const res = await POST(tokenReq(refreshBody()))
        expect(res.status).toBe(200)
        expect(await res.json()).toMatchObject({ access_token: "crl_live_r", refresh_token: "crl_rt_r", expires_in: 3600, token_type: "Bearer" })
        expect(state.rotateCalls[0]).toEqual({ refreshToken: "crl_rt_old", clientId: "c1", resource: null })
    })

    it("passes a sent resource through for the binding check", async () => {
        await POST(tokenReq(refreshBody({ resource: `${CRC}/api/mcp` })))
        expect(state.rotateCalls[0]).toMatchObject({ resource: `${CRC}/api/mcp` })
    })

    it("missing refresh_token or client_id → invalid_request", async () => {
        expect((await (await POST(tokenReq(refreshBody({ refresh_token: "" })))).json()).error).toBe("invalid_request")
        expect((await (await POST(tokenReq(refreshBody({ client_id: "" })))).json()).error).toBe("invalid_request")
        expect(state.rotateCalls).toHaveLength(0)
    })

    it("an unknown refresh token → invalid_grant without rotating", async () => {
        state.owner = null
        const res = await POST(tokenReq(refreshBody()))
        expect((await res.json()).error).toBe("invalid_grant")
        expect(state.rotateCalls).toHaveLength(0)
    })

    it("a person no longer in the connection's tenant → invalid_grant without rotating (both tenants)", async () => {
        state.members = new Set(["alice@crc"])
        state.owner = { uid: "alice", orgId: "brotherslazaroff" }
        const res = await POST(tokenReq(refreshBody(), { orgId: "brotherslazaroff", base: BL }))
        expect((await res.json()).error).toBe("invalid_grant")
        expect(state.rotateCalls).toHaveLength(0)
        state.owner = { uid: "alice", orgId: "crc" }
        expect((await POST(tokenReq(refreshBody()))).status).toBe(200)
    })

    it.each([
        ["reused", "invalid_grant"],
        ["revoked", "invalid_grant"],
        ["expired", "invalid_grant"],
        ["client_mismatch", "invalid_grant"],
        ["connection_removed", "invalid_grant"],
        ["unknown", "invalid_grant"],
        ["family_expired", "invalid_grant"],
        ["resource_mismatch", "invalid_target"],
    ])("rotation refused (%s) → %s", async (reason, error) => {
        state.rotate = { ok: false, reason }
        const res = await POST(tokenReq(refreshBody()))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe(error)
    })

    it("transaction contention (busy) → 503 temporarily_unavailable, retryable", async () => {
        state.rotate = { ok: false, reason: "busy" }
        const res = await POST(tokenReq(refreshBody()))
        expect(res.status).toBe(503)
        expect(res.headers.get("retry-after")).toBe("1")
        expect((await res.json()).error).toBe("temporarily_unavailable")
    })
})

describe("the endpoint", () => {
    it("refuses other grant types", async () => {
        const res = await POST(tokenReq({ grant_type: "client_credentials" }))
        expect((await res.json()).error).toBe("unsupported_grant_type")
    })

    it("is rate-limited", async () => {
        state.limited = new Response("slow", { status: 429 })
        expect((await POST(tokenReq(codeBody()))).status).toBe(429)
        expect(state.issued).toHaveLength(0)
    })
})
