// @vitest-environment node
/**
 * MCP OAuth /authorize: Claude's hosted callback is approved without asking;
 * every other redirect_uri (loopback included) gets a consent page, and a code
 * is minted only by that page's POST carrying a one-time token bound to the
 * signed-in uid and the exact parameters approved.
 *
 * The consent-token store (oauth-consent.ts) runs for real over a small
 * in-memory Firestore; the client store, code minting, session and membership
 * are mocked.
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
    const clients: Record<string, { clientName: string | null; redirectUris: string[] }> = {
        claude: { clientName: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] },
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

// ── Session and membership ──────────────────────────────────────────────────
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

import { GET, POST } from "@/app/api/mcp/oauth/authorize/route"

const CRC = "https://www.centralreform.live"
const BL = "https://www.brotherslazaroff.live"

interface Params {
    client_id: string
    redirect_uri: string
    response_type?: string
    code_challenge?: string
    code_challenge_method?: string
    state?: string
    scope?: string
}

function params(over: Partial<Params> = {}): Record<string, string> {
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

function getReq(p: Record<string, string>, orgId = "crc", origin = CRC): NextRequest {
    return new NextRequest(`${origin}/api/mcp/oauth/authorize?${new URLSearchParams(p)}`, {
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

async function consent(p: Record<string, string> = params(), orgId = "crc"): Promise<string> {
    const res = await GET(getReq(p, orgId))
    expect(res.status).toBe(200)
    return tokenFrom(await res.text())
}

function loc(res: Response): URL {
    return new URL(res.headers.get("location")!)
}

beforeEach(() => {
    store.docs.clear()
    oauth.created = []
    session.uid = "alice"
    delete process.env.MCP_OAUTH_TRUSTED_REDIRECTS
})

afterEach(() => {
    vi.restoreAllMocks()
})

describe("GET /authorize", () => {
    it("trusted Claude callback: auto-approves with code, state and iss; no consent token", async () => {
        const res = await GET(getReq(params({ client_id: "claude", redirect_uri: TRUSTED })))
        expect(res.status).toBe(302)
        const u = loc(res)
        expect(u.origin + u.pathname).toBe(TRUSTED)
        expect(u.searchParams.get("code")).toBe("code-1")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        expect(oauth.created).toHaveLength(1)
        expect([...store.docs.keys()].some((k) => k.startsWith("mcpOAuthConsents/"))).toBe(false)
    })

    it("untrusted https callback: consent page, no code minted, framing and caching refused", async () => {
        const res = await GET(getReq(params()))
        expect(res.status).toBe(200)
        expect(res.headers.get("location")).toBeNull()
        const html = await res.text()
        expect(html).toContain('data-testid="oauth-consent"')
        expect(html).toContain('data-testid="oauth-consent-allow"')
        expect(html).toContain('data-testid="oauth-consent-cancel"')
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

    it("an env-trusted extra URI is approved without asking", async () => {
        process.env.MCP_OAUTH_TRUSTED_REDIRECTS = EVIL
        const res = await GET(getReq(params()))
        expect(res.status).toBe(302)
        expect(loc(res).searchParams.get("code")).toBe("code-1")
    })

    it("both tenants' issuers: crc and Brothers Lazaroff", async () => {
        const crc = await GET(getReq(params({ client_id: "claude", redirect_uri: TRUSTED }), "crc"))
        expect(loc(crc).searchParams.get("iss")).toBe(CRC)
        const bl = await GET(getReq(params({ client_id: "claude", redirect_uri: TRUSTED }), "brotherslazaroff", BL))
        expect(loc(bl).searchParams.get("iss")).toBe(BL)
        expect(oauth.created[1]).toMatchObject({ orgId: "brotherslazaroff" })
    })

    it("error redirects carry iss too", async () => {
        const res = await GET(getReq(params({ client_id: "claude", redirect_uri: TRUSTED, response_type: "token" })))
        const u = loc(res)
        expect(u.searchParams.get("error")).toBe("unsupported_response_type")
        expect(u.searchParams.get("iss")).toBe(CRC)
        session.uid = "outsider"
        const denied = loc(await GET(getReq(params({ client_id: "claude", redirect_uri: TRUSTED }))))
        expect(denied.searchParams.get("error")).toBe("access_denied")
        expect(denied.searchParams.get("iss")).toBe(CRC)
    })

    it("unknown client or unregistered redirect_uri: error page, no redirect", async () => {
        const a = await GET(getReq(params({ client_id: "nope" })))
        expect(a.status).toBe(400)
        expect(a.headers.get("location")).toBeNull()
        const b = await GET(getReq(params({ redirect_uri: "https://elsewhere.example/cb" })))
        expect(b.status).toBe(400)
        expect(b.headers.get("location")).toBeNull()
    })
})

describe("POST /authorize (the consent form)", () => {
    it("Allow with a valid bound token mints a code and redirects with code, state and iss", async () => {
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
        })
    })

    it("loopback: Allow mints a code for the loopback callback", async () => {
        const p = params({ client_id: "native", redirect_uri: LOOPBACK })
        const token = await consent(p)
        const res = await POST(postReq({ ...p, consent_token: token, decision: "allow" }))
        expect(loc(res).origin).toBe("http://127.0.0.1:33418")
        expect(loc(res).searchParams.get("code")).toBe("code-1")
    })

    it("Cancel redirects with access_denied, state and iss, and mints nothing", async () => {
        const token = await consent()
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "cancel" }))
        const u = loc(res)
        expect(u.searchParams.get("error")).toBe("access_denied")
        expect(u.searchParams.get("state")).toBe("st-1")
        expect(u.searchParams.get("iss")).toBe(CRC)
        expect(u.searchParams.get("code")).toBeNull()
        expect(oauth.created).toHaveLength(0)
    })

    it("refuses a missing token", async () => {
        await consent()
        const res = await POST(postReq({ ...params(), decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
    })

    it("refuses a token bound to a different uid", async () => {
        const token = await consent()
        session.uid = "bob"
        const res = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(res.status).toBe(403)
        expect(oauth.created).toHaveLength(0)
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

    it("refuses a token bound to a different state, scope or tenant", async () => {
        const t1 = await consent()
        expect((await POST(postReq({ ...params({ state: "other" }), consent_token: t1, decision: "allow" }))).status).toBe(403)
        const t2 = await consent()
        expect((await POST(postReq({ ...params({ scope: "admin" }), consent_token: t2, decision: "allow" }))).status).toBe(403)
        const t3 = await consent()
        expect(
            (await POST(postReq({ ...params(), consent_token: t3, decision: "allow" }, { orgId: "brotherslazaroff" }))).status,
        ).toBe(403)
        expect(oauth.created).toHaveLength(0)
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

    it("re-checks session and membership on POST", async () => {
        const token = await consent()
        session.uid = null
        const signedOut = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(signedOut.status).toBe(401)
        session.uid = "outsider"
        const denied = await POST(postReq({ ...params(), consent_token: token, decision: "allow" }))
        expect(loc(denied).searchParams.get("error")).toBe("access_denied")
        expect(oauth.created).toHaveLength(0)
    })

    it("re-checks the client and PKCE parameters on POST", async () => {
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
        expect(loc(badMethod).searchParams.get("error")).toBe("invalid_request")
        expect(oauth.created).toHaveLength(0)
    })
})
