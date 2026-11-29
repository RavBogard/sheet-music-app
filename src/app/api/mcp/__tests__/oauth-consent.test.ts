// @vitest-environment node
/**
 * MCP OAuth /authorize.
 *
 *  - Silent approval ONLY for a remembered grant: this uid pressed Allow
 *    before for this exact (tenant, client_id, redirect_uri). Everything else,
 *    Claude's own callback included, gets the consent page; a code is minted
 *    only by that page's POST carrying a one-time token bound to the signed-in
 *    uid and the exact parameters approved. Allow records the grant.
 *  - A malformed request redirects back to the client only once a grant
 *    exists; otherwise (and always when signed out) it shows the error page.
 *  - RFC 8707 `resource`, when sent, must be this tenant's MCP resource; the
 *    code is bound to it (or to that resource when none is sent).
 *
 * The consent-token and grant stores (oauth-consent.ts, oauth-grants.ts) run
 * for real over a small in-memory Firestore; the client store, code minting,
 * session, membership and rate limiter are mocked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/logger", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))

// ── In-memory Firestore (doc get/set/delete + runTransaction) ───────────────
const store = vi.hoisted(() => {
    const docs = new Map<string, Record<string, unknown>>()
    const ref = (path: string) => ({
        path,
        async get() {
            const d = docs.get(path)
            return { exists: d !== undefined, data: () => d }
        },
        async set(v: Record<string, unknown>) {
            docs.set(path, v)
        },
        async delete() {
            docs.delete(path)
        },
    })
    const firestore = {
        collection(name: string) {
            return { doc: (id: string) => ref(`${name}/${id}`) }
        },
        async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
            const tx = {
                get: (r: ReturnType<typeof ref>) => r.get(),
                delete: (r: ReturnType<typeof ref>) => {
                    docs.delete(r.path)
                },
            }
            return fn(tx)
        },
    }
    return { docs, firestore }
})
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => store.firestore),
    getAuth: vi.fn(),
    getStorage: vi.fn(),
}))

// ── Clients and codes ───────────────────────────────────────────────────────
const TRUSTED = "https://claude.ai/api/mcp/auth_callback"
const EVIL = "https://evil.example/cb"
const EVIL2 = "https://evil.example/other"
const LOOPBACK = "http://127.0.0.1:33418/callback"

const oauth = vi.hoisted(() => ({ created: [] as Array<Record<string, unknown>> }))
vi.mock("@/lib/mcp/oauth", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/lib/mcp/oauth")>()
    const claudeCb = ["https://claude.ai/api/mcp/auth_callback"]
    const clients: Record<string, { clientName: string | null; redirectUris: string[] }> = {
        // Two Claude connectors: the victim's own and one the attacker started.
        claude: { clientName: "Claude", redirectUris: claudeCb },
        attackerClaude: { clientName: "Claude", redirectUris: claudeCb },
        evil: { clientName: "<script>alert(1)</script>Claude", redirectUris: ["https://evil.example/cb", "https://evil.example/other"] },
        native: { clientName: null, redirectUris: ["http://127.0.0.1:33418/callback"] },
    }
    return {
        ...actual,
        getClient: vi.fn(async (id: string) => (clients[id] ? { clientId: id, createdAt: null, ...clients[id] } : null)),
        createAuthCode: vi.fn(async (data: Record<string, unknown>) => {
            oauth.created.push(data)
            return `code-${oauth.created.length}`
        }),
    }
})

// ── Session, membership, rate limit ─────────────────────────────────────────
const session = vi.hoisted(() => ({ uid: "alice" as string | null }))
vi.mock("@/lib/server-auth", () => ({
    getServerUser: vi.fn(async () =>
        session.uid ? { uid: session.uid, displayName: session.uid === "alice" ? "Alice Example" : "Bob Example", email: null } : null,
    ),
}))
vi.mock("@/lib/org/membership-server", () => ({
    resolveMintOrg: vi.fn(async (uid: string, orgId: string) =>
        uid === "outsider" ? { ok: false, orgId, message: "not a member" } : { ok: true, orgId },
    ),
}))
const rl = vi.hoisted(() => ({ limited: null as Response | null, calls: 0 }))
vi.mock("@/lib/rate-limit", () => ({
    checkRateLimit: vi.fn(async () => {
        rl.calls++
        return rl.limited
    }),
}))

import { GET, POST } from "@/app/api/mcp/oauth/authorize/route"
import { recordGrant, grantDocId } from "@/lib/mcp/oauth-grants"

const CRC = "https://www.centralreform.live"
const BL = "https://www.brotherslazaroff.live"

function params(over: Record<string, string> = {}): Record<string, string> {
    return {
        response_type: "code",
        client_id: "evil",
        redirect_uri: EVIL,
        code_challenge: "challenge-abc",
        code_challenge_method: "S256",
        state: "st-1",
        scope: "mcp",
        ...over,
    }
}

const claudeParams = (over: Record<string, string> = {}) => params({ client_id: "claude", redirect_uri: TRUSTED, ...over })

function getReq(p: Record<string, string> | URLSearchParams, orgId = "crc", origin = CRC): NextRequest {
    const qs = p instanceof URLSearchParams ? p : new URLSearchParams(p)
    return new NextRequest(`${origin}/api/mcp/oauth/authorize?${qs}`, {
        headers: { "x-org-id": orgId },
    })
}

function postReq(
    form: Record<string, string>,
    opts: { orgId?: string; origin?: string | null; base?: string } = {},
): NextRequest {
    const base = opts.base ?? CRC
    const headers: Record<string, string> = {
        "content-type": "application/x-www-form-urlencoded",
        "x-org-id": opts.orgId ?? "crc",
    }
    const origin = opts.origin === undefined ? base : opts.origin
    if (origin !== null) headers.origin = origin
    return new NextRequest(`${base}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers,
        body: new URLSearchParams(form).toString(),
    })
}

function tokenFrom(html: string): string {
    const m = html.match(/name="consent_token" value="([^"]+)"/)
    if (!m) throw new Error("no consent_token on the page")
    return m[1]
}

async function consent(p: Record<string, string> = params(), orgId = "crc", origin = CRC): Promise<string> {
    const res = await GET(getReq(p, orgId, origin))
    expect(res.status).toBe(200)
    return tokenFrom(await res.text())
}

function loc(res: Response): URL {
    return new URL(res.headers.get("location")!)
}

async function errorCode(res: Response): Promise<string | null> {
    const html = await res.text()
    const m = html.match(/data-testid="oauth-error" data-error="([^"]+)"/)
    return m ? m[1] : null
}

function grantOf(uid: string, clientId: string, redirectUri: string, orgId = "crc") {
    return recordGrant({ uid, orgId, clientId, redirectUri })
}

const grantCount = () => [...store.docs.keys()].filter((k) => k.startsWith("mcpOAuthGrants/")).length

beforeEach(() => {
    store.docs.clear()
    oauth.created = []
    session.uid = "alice"
    rl.limited = null
    rl.calls = 0
    delete process.env.MCP_OAUTH_TRUSTED_REDIRECTS
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("GET /authorize: silent approval only for a remembered grant", () => {
    it("Claude's callback with NO grant: consent page labelled as through Claude, nothing minted", async () => {
        const res = await GET(getReq(claudeParams()))
        expect(res.status).toBe(200)
        expect(res.headers.get("location")).toBeNull()
        const html = await res.text()
        expect(html).toContain('data-testid="oauth-consent"')
        expect(html).toContain('data-testid="oauth-consent-via-claude"')
        expect(html).not.toContain('data-testid="oauth-consent-unchecked"')
        expect(html).toMatch(/data-testid="oauth-consent-destination">claude\.ai</)
        expect(oauth.created).toHaveLength(0)
    })

    it("Claude's callback WITH a grant for this uid, tenant, client and callback: approves with code, state and iss", async () => {
        await grantOf("alice", "claude", TRUSTED)
        const res = await GET(getReq(claudeParams()))
        expect(res.status).toBe(302)
        const u = loc(res)
        expect(u.origin + u.pathname).toBe(TRUSTED)
        expect(u.searchParams.get("code")).toBe("code-1")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        expect(oauth.created).toHaveLength(1)
        expect([...store.docs.keys()].some((k) => k.startsWith("mcpOAuthConsents/"))).toBe(false)
    })

    it("the attack: a fresh client_id with Claude's callback reaches the consent page despite the victim's own grant", async () => {
        await grantOf("alice", "claude", TRUSTED)
        const res = await GET(getReq(claudeParams({ client_id: "attackerClaude" })))
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('data-testid="oauth-consent-allow"')
        expect(oauth.created).toHaveLength(0)
    })

    it("a grant older than 30 days no longer approves: the consent page shows again", async () => {
        await recordGrant({ uid: "alice", orgId: "crc", clientId: "claude", redirectUri: TRUSTED }, Date.now() - 30 * 24 * 3600 * 1000 - 1000)
        const res = await GET(getReq(claudeParams()))
        expect(res.status).toBe(200)
        expect(oauth.created).toHaveLength(0)
        await recordGrant({ uid: "alice", orgId: "crc", clientId: "claude", redirectUri: TRUSTED }, Date.now() - 29 * 24 * 3600 * 1000)
        expect((await GET(getReq(claudeParams()))).status).toBe(302)
    })

    it("a grant belongs to one uid, one tenant and one callback", async () => {
        await grantOf("bob", "claude", TRUSTED)
        expect((await GET(getReq(claudeParams()))).status).toBe(200)
        await grantOf("alice", "claude", TRUSTED, "brotherslazaroff")
        expect((await GET(getReq(claudeParams()))).status).toBe(200)
        await grantOf("alice", "evil", EVIL2)
        expect((await GET(getReq(params()))).status).toBe(200)
        expect(oauth.created).toHaveLength(0)
    })

    it("untrusted https callback: consent page with the unchecked label; framing and caching refused", async () => {
        const res = await GET(getReq(params()))
        expect(res.status).toBe(200)
        const html = await res.text()
        expect(html).toContain('data-testid="oauth-consent-unchecked"')
        expect(html).not.toContain('data-testid="oauth-consent-via-claude"')
        expect(html).toMatch(/data-testid="oauth-consent-destination">evil\.example</)
        expect(html).toMatch(/data-testid="oauth-consent-account">Alice Example</)
        expect(html).toMatch(/data-testid="oauth-consent-tenant">Central Reform Congregation</)
        expect(oauth.created).toHaveLength(0)
        const csp = res.headers.get("content-security-policy") ?? ""
        expect(csp).toContain("frame-ancestors 'none'")
        expect(csp).toMatch(/form-action 'self' https:\/\/evil\.example$/)
        expect(res.headers.get("x-frame-options")).toBe("DENY")
        expect(res.headers.get("cache-control")).toBe("no-store")
    })

    it("the self-reported client name is HTML-escaped", async () => {
        const html = await (await GET(getReq(params()))).text()
        expect(html).not.toContain("<script>alert(1)</script>")
        expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;Claude")
    })

    it("loopback callback: consent page with host and port, no code", async () => {
        const res = await GET(getReq(params({ client_id: "native", redirect_uri: LOOPBACK })))
        expect(res.status).toBe(200)
        const html = await res.text()
        expect(html).toMatch(/data-testid="oauth-consent-destination">127\.0\.0\.1:33418</)
        expect(html).toContain('data-testid="oauth-consent-loopback"')
        expect(oauth.created).toHaveLength(0)
    })

    it("an env-trusted extra URI changes only the label: still a consent page", async () => {
        process.env.MCP_OAUTH_TRUSTED_REDIRECTS = EVIL
        const res = await GET(getReq(params()))
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('data-testid="oauth-consent-via-claude"')
        expect(oauth.created).toHaveLength(0)
    })

    it("both tenants: issuer and code tenant follow the address", async () => {
        await grantOf("alice", "claude", TRUSTED, "crc")
        await grantOf("alice", "claude", TRUSTED, "brotherslazaroff")
        const crc = await GET(getReq(claudeParams(), "crc"))
        expect(loc(crc).searchParams.get("iss")).toBe(CRC)
        const bl = await GET(getReq(claudeParams(), "brotherslazaroff", BL))
        expect(loc(bl).searchParams.get("iss")).toBe(BL)
        expect(oauth.created[0]).toMatchObject({ orgId: "crc", resource: `${CRC}/api/mcp` })
        expect(oauth.created[1]).toMatchObject({ orgId: "brotherslazaroff", resource: `${BL}/api/mcp` })
    })

    it("unknown client or unregistered redirect_uri: error page, no redirect", async () => {
        const a = await GET(getReq(params({ client_id: "nope" })))
        expect(a.status).toBe(400)
        expect(a.headers.get("location")).toBeNull()
        const b = await GET(getReq(params({ redirect_uri: "https://elsewhere.example/cb" })))
        expect(b.status).toBe(400)
        expect(b.headers.get("location")).toBeNull()
    })

    it("is rate-limited: the limiter's answer is returned and nothing is minted", async () => {
        await grantOf("alice", "claude", TRUSTED)
        rl.limited = new Response("slow down", { status: 429 })
        const res = await GET(getReq(claudeParams()))
        expect(res.status).toBe(429)
        expect(oauth.created).toHaveLength(0)
    })
})

describe("GET /authorize: malformed requests never redirect to an unapproved site", () => {
    it.each([
        ["bad response_type", { response_type: "token" }, "unsupported_response_type"],
        ["missing code_challenge", { code_challenge: "" }, "invalid_request"],
        ["plain method", { code_challenge_method: "plain" }, "invalid_request"],
        ["foreign resource", { resource: "https://evil.example/api/mcp" }, "invalid_target"],
    ])("%s, no grant: error page here, no Location", async (_label, over, code) => {
        const res = await GET(getReq(params(over as Record<string, string>)))
        expect(res.status).toBe(400)
        expect(res.headers.get("location")).toBeNull()
        expect(await errorCode(res)).toBe(code)
        expect(oauth.created).toHaveLength(0)
    })

    it("signed out with a malformed request: error page, not a redirect anywhere", async () => {
        session.uid = null
        const res = await GET(getReq(claudeParams({ response_type: "token" })))
        expect(res.status).toBe(400)
        expect(res.headers.get("location")).toBeNull()
    })

    it("signed out with a well-formed request: bounced to this site's /login", async () => {
        session.uid = null
        const res = await GET(getReq(claudeParams()))
        expect(res.status).toBe(302)
        expect(loc(res).origin + loc(res).pathname).toBe(`${CRC}/login`)
    })

    it("with a grant: errors go back to the client, with state and iss", async () => {
        await grantOf("alice", "claude", TRUSTED)
        const res = await GET(getReq(claudeParams({ response_type: "token" })))
        const u = loc(res)
        expect(u.origin + u.pathname).toBe(TRUSTED)
        expect(u.searchParams.get("error")).toBe("unsupported_response_type")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        const bad = loc(await GET(getReq(claudeParams({ resource: "https://evil.example/api/mcp" }))))
        expect(bad.searchParams.get("error")).toBe("invalid_target")
    })

    it("not a member: error page without a grant, access_denied redirect with one", async () => {
        session.uid = "outsider"
        const page = await GET(getReq(claudeParams()))
        expect(page.status).toBe(403)
        expect(page.headers.get("location")).toBeNull()
        expect(await errorCode(page)).toBe("access_denied")
        await grantOf("outsider", "claude", TRUSTED)
        const denied = loc(await GET(getReq(claudeParams())))
        expect(denied.searchParams.get("error")).toBe("access_denied")
        expect(denied.searchParams.get("iss")).toBe(CRC)
        expect(oauth.created).toHaveLength(0)
    })
})

describe("GET /authorize: RFC 8707 resource", () => {
    it("this tenant's resource is accepted and bound to the code; absent binds to the same", async () => {
        await grantOf("alice", "claude", TRUSTED)
        await GET(getReq(claudeParams({ resource: `${CRC}/api/mcp` })))
        await GET(getReq(claudeParams()))
        expect(oauth.created[0]).toMatchObject({ resource: `${CRC}/api/mcp` })
        expect(oauth.created[1]).toMatchObject({ resource: `${CRC}/api/mcp` })
    })

    it("the other tenant's resource is refused on this address", async () => {
        await grantOf("alice", "claude", TRUSTED)
        const res = await GET(getReq(claudeParams({ resource: `${BL}/api/mcp` })))
        expect(loc(res).searchParams.get("error")).toBe("invalid_target")
        expect(oauth.created).toHaveLength(0)
    })

    it("two resource values are refused", async () => {
        const qs = new URLSearchParams(params())
        qs.append("resource", `${CRC}/api/mcp`)
        qs.append("resource", `${CRC}/api/mcp`)
        const res = await GET(getReq(qs))
        expect(await errorCode(res)).toBe("invalid_target")
    })
})

describe("POST /authorize (the consent form)", () => {
    it("Allow mints a code, redirects with code, state and iss, and records the grant", async () => {
        const token = await consent()
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(302)
        const u = loc(res)
        expect(u.origin + u.pathname).toBe(EVIL)
        expect(u.searchParams.get("code")).toBe("code-1")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        expect(oauth.created[0]).toMatchObject({
            clientId: "evil",
            uid: "alice",
            redirectUri: EVIL,
            codeChallenge: "challenge-abc",
            orgId: "crc",
            resource: `${CRC}/api/mcp`,
        })
        expect(store.docs.get(`mcpOAuthGrants/${grantDocId({ uid: "alice", orgId: "crc", clientId: "evil", redirectUri: EVIL })}`)).toMatchObject({
            uid: "alice",
            orgId: "crc",
            clientId: "evil",
            redirectUri: EVIL,
        })
    })

    it("after Allow on Claude's callback, the next authorize for that connection is silent", async () => {
        const token = await consent(claudeParams())
        await POST(postReq({ ...claudeParams(), consent_token: token, decision: "allow" }))
        const again = await GET(getReq(claudeParams({ state: "st-2", code_challenge: "c2" })))
        expect(again.status).toBe(302)
        expect(loc(again).searchParams.get("code")).toBe("code-2")
    })

    it("Allow on Brothers Lazaroff records a BL grant only", async () => {
        const token = await consent(claudeParams(), "brotherslazaroff", BL)
        const res = await POST(postReq({ ...claudeParams(), consent_token: token, decision: "allow" }, { orgId: "brotherslazaroff", base: BL }))
        expect(loc(res).searchParams.get("iss")).toBe(BL)
        expect(oauth.created[0]).toMatchObject({ orgId: "brotherslazaroff", resource: `${BL}/api/mcp` })
        expect((await GET(getReq(claudeParams(), "crc"))).status).toBe(200)
    })

    it("loopback: Allow mints a code for the loopback callback", async () => {
        const p = params({ client_id: "native", redirect_uri: LOOPBACK })
        const token = await consent(p)
        const res = await POST(postReq({ ...p, consent_token: token, decision: "allow" }))
        expect(loc(res).origin).toBe("http://127.0.0.1:33418")
        expect(loc(res).searchParams.get("code")).toBe("code-1")
    })

    it("Cancel redirects with access_denied, state and iss, mints nothing and records no grant", async () => {
        const token = await consent()
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "cancel" }))
        const u = loc(res)
        expect(u.searchParams.get("error")).toBe("access_denied")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        expect(u.searchParams.get("code")).toBeNull()
        expect(oauth.created).toHaveLength(0)
        expect(grantCount()).toBe(0)
    })

    it("refuses a missing token", async () => {
        await consent()
        const res = await POST(postReq({ ...params(), decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
        expect(grantCount()).toBe(0)
    })

    it("refuses a token bound to a different uid", async () => {
        const token = await consent()
        session.uid = "bob"
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
        expect(grantCount()).toBe(0)
    })

    it("refuses a token bound to a different (also registered) redirect_uri", async () => {
        const token = await consent()
        const res = await POST(postReq({ ...params({ redirect_uri: EVIL2 }), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
    })

    it("refuses a token bound to a different code_challenge", async () => {
        const token = await consent()
        const res = await POST(
            postReq({ ...params({ code_challenge: "attacker-challenge" }), consent_token: token, decision: "allow" }),
        )
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
    })

    it("refuses a token bound to a different state, scope, resource or tenant", async () => {
        const t1 = await consent()
        expect((await POST(postReq({ ...params({ state: "other" }), consent_token: t1, decision: "allow" }))).status).toBe(403)
        const t2 = await consent()
        expect((await POST(postReq({ ...params({ scope: "admin" }), consent_token: t2, decision: "allow" }))).status).toBe(403)
        const t3 = await consent()
        expect(
            (await POST(postReq({ ...params({ resource: `${CRC}/api/mcp` }), consent_token: t3, decision: "allow" }))).status,
        ).toBe(403)
        const t4 = await consent()
        expect(
            (await POST(postReq({ ...params(), consent_token: t4, decision: "allow" }, { orgId: "brotherslazaroff" }))).status,
        ).toBe(403)
        expect(oauth.created).toHaveLength(0)
        expect(grantCount()).toBe(0)
    })

    it("refuses an expired token", async () => {
        const token = await consent()
        const now = Date.now()
        vi.spyOn(Date, "now").mockReturnValue(now + 10 * 60 * 1000 + 1000)
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
    })

    it("refuses a reused token", async () => {
        const token = await consent()
        const first = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(first.status).toBe(302)
        const second = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(second.status).toBe(403)
        expect(oauth.created).toHaveLength(1)
    })

    it("a mismatched attempt burns the token", async () => {
        const token = await consent()
        await POST(postReq({ ...params({ code_challenge: "x" }), consent_token: token, decision: "allow" }))
        const retry = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(retry.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
    })

    it.each([
        ["a foreign Origin", "https://evil.example"],
        ["a look-alike Origin", "https://www.centralreform.live.evil.example"],
        ["Origin null", "null"],
        ["no Origin", null],
    ])("refuses %s, before touching the token", async (_label, origin) => {
        const token = await consent()
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }, { origin }))
        expect(res.status).toBe(403)
        expect(res.headers.get("location")).toBeNull()
        expect(oauth.created).toHaveLength(0)
        // The genuine POST still works: the refused one did not spend the token.
        const ok = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(ok.status).toBe(302)
    })

    it("re-checks session and membership on POST; a non-member without a grant gets the error page", async () => {
        const token = await consent()
        session.uid = null
        const signedOut = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(signedOut.status).toBe(401)
        session.uid = "outsider"
        const denied = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(denied.status).toBe(403)
        expect(denied.headers.get("location")).toBeNull()
        expect(oauth.created).toHaveLength(0)
        expect(grantCount()).toBe(0)
    })

    it("re-checks the client and PKCE parameters on POST; no redirect without a grant", async () => {
        const token = await consent()
        const badClient = await POST(postReq({ ...params({ client_id: "nope" }), consent_token: token, decision: "allow" }))
        expect(badClient.status).toBe(400)
        const badRedirect = await POST(
            postReq({ ...params({ redirect_uri: "https://elsewhere.example/cb" }), consent_token: token, decision: "allow" }),
        )
        expect(badRedirect.status).toBe(400)
        const badMethod = await POST(
            postReq({ ...params({ code_challenge_method: "plain" }), consent_token: token, decision: "allow" }),
        )
        expect(badMethod.status).toBe(400)
        expect(badMethod.headers.get("location")).toBeNull()
        expect(oauth.created).toHaveLength(0)
    })

    it("is rate-limited", async () => {
        const token = await consent()
        rl.limited = new Response("slow down", { status: 429 })
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(429)
        expect(oauth.created).toHaveLength(0)
    })
})
