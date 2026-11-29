import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { Timestamp } from "firebase-admin/firestore"

/**
 * verifyBearer and OAuth tokens.
 *
 *  - kind "oauth" (minted by /token since access tokens expire): refused past
 *    its hour, without a tenant header, on another tenant's address, or when
 *    the request's origin is not the bound resource's.
 *  - legacy OAuth tokens (kind-less crl_live_, label "Claude OAuth — …", no
 *    parent, no TTL): unchanged until LEGACY_OAUTH_TOKEN_CUTOFF_MS, refused
 *    from it.
 *  - EVERY OTHER credential kind verifies exactly as before, after the cutoff,
 *    with no tenant header or a foreign one, and never reaches the OAuth
 *    checks (mcpPublicOrigin is never called for them).
 */

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))
vi.mock("@/lib/org/org-exists", () => ({ primeTenantConfig: vi.fn(async () => {}) }))

const origin = vi.hoisted(() => ({ value: "https://www.centralreform.live", calls: 0 }))
vi.mock("@/lib/mcp/public-origin", () => ({
    mcpPublicOrigin: vi.fn(async () => {
        origin.calls++
        return origin.value
    }),
}))

const mockGet = vi.fn()
const mockPrevGet = vi.fn()
const mockParentGet = vi.fn()
const mockUpdate = vi.fn().mockResolvedValue(undefined)
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => ({
        collection: () => ({
            // tokenHash → the ordinary lookup; prevTokenHash → the OAuth predecessor lookup.
            where: (field: string) => ({ limit: () => ({ get: field === "prevTokenHash" ? mockPrevGet : mockGet }) }),
            doc: () => ({ get: mockParentGet }),
        }),
    })),
}))

import { verifyBearer } from "../auth"
import { LEGACY_OAUTH_TOKEN_CUTOFF_MS } from "../oauth-tokens"

const AFTER_CUTOFF = LEGACY_OAUTH_TOKEN_CUTOFF_MS + 180 * 24 * 3600 * 1000
const FAR = Timestamp.fromMillis(AFTER_CUTOFF + 3600 * 1000)

function req(token: string, headers: Record<string, string> = {}) {
    return new Request("https://www.centralreform.live/api/mcp", { headers: { authorization: `Bearer ${token}`, ...headers } })
}
const docWith = (data: Record<string, unknown>) => ({ empty: false, docs: [{ id: "tok1", data: () => data, ref: { update: mockUpdate } }] })
const isOk = (r: unknown) => !(r instanceof Response)

beforeEach(() => {
    vi.clearAllMocks()
    origin.value = "https://www.centralreform.live"
    origin.calls = 0
    mockUpdate.mockResolvedValue(undefined)
    mockPrevGet.mockResolvedValue({ empty: true, docs: [] })
    mockParentGet.mockResolvedValue({ exists: true, data: () => ({ revokedAt: null }) })
})
afterEach(() => {
    vi.restoreAllMocks()
})

describe("every non-OAuth credential kind is untouched", () => {
    const kinds: Array<[label: string, raw: string, doc: Record<string, unknown>, opts?: { surface: "platform" }]> = [
        ["hand-minted root crl_live_ (/api/mcp/tokens)", "crl_live_a", { uid: "u1", orgId: "crc", label: "Claude Desktop" }],
        ["hand-minted root, no orgId (pre-tenant)", "crl_live_a", { uid: "u1", label: "laptop" }],
        ["test account (kind test)", "crl_live_a", { uid: "t1", orgId: "crc", kind: "test", label: "Test musician", ttlExpiresAt: FAR }],
        ["admin test session (kind admin_test)", "crl_live_a", { uid: "t2", orgId: "crc", kind: "admin_test", ttlExpiresAt: FAR }],
        ["minted admin child (kind minted_admin)", "crl_live_a", { uid: "u1", orgId: "crc", kind: "minted_admin", parentTokenId: "root1", ttlExpiresAt: FAR }],
        ["setlist reader (crl_read_)", "crl_read_a", { uid: "svc", orgId: "crc", kind: "setlist_reader", allowedTools: ["get_setlist"] }],
        ["view as (crl_view_)", "crl_view_a", { uid: "po", orgId: "brotherslazaroff", kind: "view_as", readOnly: true, viewAs: true, ttlExpiresAt: FAR }],
        ["platform (crl_plat_)", "crl_plat_a", { uid: "po", orgId: null, kind: "platform" }, { surface: "platform" }],
        // Look-alikes of a legacy OAuth row that are NOT one: a kind, a TTL or a parent excludes them.
        ["'Claude OAuth — ' label on a test token", "crl_live_a", { uid: "t1", kind: "test", label: "Claude OAuth — x", ttlExpiresAt: FAR }],
        ["'Claude OAuth — ' label with a TTL", "crl_live_a", { uid: "u1", label: "Claude OAuth — x", ttlExpiresAt: FAR }],
        ["'Claude OAuth — ' label on a minted child", "crl_live_a", { uid: "u1", label: "Claude OAuth — x", parentTokenId: "root1", kind: "minted_admin", ttlExpiresAt: FAR }],
    ]

    it.each(kinds)("%s: verifies after the cutoff, with no tenant header or a foreign one, and skips the OAuth checks", async (_l, raw, doc, opts) => {
        vi.spyOn(Date, "now").mockReturnValue(AFTER_CUTOFF)
        mockGet.mockResolvedValue(docWith(doc))
        const plain = await verifyBearer(req(raw), opts)
        expect(isOk(plain)).toBe(true)
        const foreign = await verifyBearer(req(raw, { "x-org-id": "someothertenant" }), opts)
        expect(foreign).toEqual(plain)
        expect(origin.calls).toBe(0)
    })
})

describe("legacy OAuth tokens (minted before access tokens expired)", () => {
    const legacy = { uid: "u1", orgId: "crc", label: "Claude OAuth — Claude", lastUsedAt: null, revokedAt: null }

    it("verify unchanged before the cutoff, on any address, with no tenant check", async () => {
        vi.spyOn(Date, "now").mockReturnValue(LEGACY_OAUTH_TOKEN_CUTOFF_MS - 1)
        mockGet.mockResolvedValue(docWith(legacy))
        expect(await verifyBearer(req("crl_live_a"))).toMatchObject({ uid: "u1", orgId: "crc", kind: null })
        expect(isOk(await verifyBearer(req("crl_live_a", { "x-org-id": "brotherslazaroff" })))).toBe(true)
        expect(origin.calls).toBe(0)
    })

    it("are refused from the cutoff on", async () => {
        vi.spyOn(Date, "now").mockReturnValue(LEGACY_OAUTH_TOKEN_CUTOFF_MS)
        mockGet.mockResolvedValue(docWith(legacy))
        expect(((await verifyBearer(req("crl_live_a"))) as Response).status).toBe(401)
    })

    it("the cutoff is 2026-12-31T00:00:00Z", () => {
        expect(new Date(LEGACY_OAUTH_TOKEN_CUTOFF_MS).toISOString()).toBe("2026-12-31T00:00:00.000Z")
    })
})

describe("kind oauth: expiry, tenant and resource", () => {
    const now = Date.UTC(2026, 11, 1)
    const oauthDoc = (over: Record<string, unknown> = {}) => ({
        uid: "u1",
        orgId: "crc",
        kind: "oauth",
        label: 'OAuth app "Claude" (self-reported name) via claude.ai',
        resource: "https://www.centralreform.live/api/mcp",
        oauthExpiresAt: Timestamp.fromMillis(now + 60_000),
        ...over,
    })
    const crcReq = (raw = "crl_live_a") => req(raw, { "x-org-id": "crc" })

    beforeEach(() => {
        vi.spyOn(Date, "now").mockReturnValue(now)
    })

    it("verifies within its hour on its own tenant's address", async () => {
        mockGet.mockResolvedValue(docWith(oauthDoc()))
        expect(await verifyBearer(crcReq())).toMatchObject({ uid: "u1", orgId: "crc", kind: "oauth" })
    })

    it("is refused past its hour, or with no expiry recorded", async () => {
        mockGet.mockResolvedValue(docWith(oauthDoc({ oauthExpiresAt: Timestamp.fromMillis(now) })))
        expect(((await verifyBearer(crcReq())) as Response).status).toBe(401)
        mockGet.mockResolvedValue(docWith(oauthDoc({ oauthExpiresAt: undefined })))
        expect(((await verifyBearer(crcReq())) as Response).status).toBe(401)
    })

    it("is refused on the other tenant's address (both directions)", async () => {
        mockGet.mockResolvedValue(docWith(oauthDoc()))
        expect(((await verifyBearer(req("crl_live_a", { "x-org-id": "brotherslazaroff" }))) as Response).status).toBe(401)
        mockGet.mockResolvedValue(
            docWith(oauthDoc({ orgId: "brotherslazaroff", resource: "https://www.brotherslazaroff.live/api/mcp" })),
        )
        expect(((await verifyBearer(crcReq())) as Response).status).toBe(401)
        origin.value = "https://www.brotherslazaroff.live"
        expect(isOk(await verifyBearer(req("crl_live_a", { "x-org-id": "brotherslazaroff" })))).toBe(true)
    })

    it("is refused without a tenant header, without a resource, or when the origin is not the resource's", async () => {
        mockGet.mockResolvedValue(docWith(oauthDoc()))
        expect(((await verifyBearer(req("crl_live_a"))) as Response).status).toBe(401)
        mockGet.mockResolvedValue(docWith(oauthDoc({ resource: undefined })))
        expect(((await verifyBearer(crcReq())) as Response).status).toBe(401)
        mockGet.mockResolvedValue(docWith(oauthDoc()))
        origin.value = "https://centralreform-preview.vercel.app"
        expect(((await verifyBearer(crcReq())) as Response).status).toBe(401)
    })

    it("stays off the platform surface like every tenant token", async () => {
        mockGet.mockResolvedValue(docWith(oauthDoc()))
        expect(((await verifyBearer(crcReq(), { surface: "platform" })) as Response).status).toBe(403)
    })
})

describe("an OAuth connection's previous access token (60 s after a refresh)", () => {
    const now = Date.UTC(2026, 11, 1)
    const row = (over: Record<string, unknown> = {}) => ({
        uid: "u1",
        orgId: "crc",
        kind: "oauth",
        resource: "https://www.centralreform.live/api/mcp",
        oauthExpiresAt: Timestamp.fromMillis(now + 3_600_000),
        prevTokenHash: "h",
        prevValidUntil: Timestamp.fromMillis(now + 30_000),
        ...over,
    })
    const miss = { empty: true, docs: [] }

    beforeEach(() => {
        vi.spyOn(Date, "now").mockReturnValue(now)
        mockGet.mockResolvedValue(miss)
    })

    it("verifies while prevValidUntil is in the future", async () => {
        mockPrevGet.mockResolvedValue(docWith(row()))
        expect(await verifyBearer(req("crl_live_old", { "x-org-id": "crc" }))).toMatchObject({ uid: "u1", kind: "oauth" })
    })

    it("is refused once prevValidUntil has passed", async () => {
        mockPrevGet.mockResolvedValue(docWith(row({ prevValidUntil: Timestamp.fromMillis(now) })))
        expect(((await verifyBearer(req("crl_live_old", { "x-org-id": "crc" }))) as Response).status).toBe(401)
    })

    it("still gets every OAuth check (wrong tenant refused), and a revoked row refuses it", async () => {
        mockPrevGet.mockResolvedValue(docWith(row()))
        expect(((await verifyBearer(req("crl_live_old", { "x-org-id": "brotherslazaroff" }))) as Response).status).toBe(401)
        mockPrevGet.mockResolvedValue(docWith(row({ revokedAt: Timestamp.fromMillis(now - 1) })))
        expect(((await verifyBearer(req("crl_live_old", { "x-org-id": "crc" }))) as Response).status).toBe(401)
    })

    it("a non-oauth row carrying a prevTokenHash is never accepted through it", async () => {
        mockPrevGet.mockResolvedValue(docWith(row({ kind: null })))
        expect(((await verifyBearer(req("crl_live_old", { "x-org-id": "crc" }))) as Response).status).toBe(401)
    })

    it("only crl_live_ misses look for a predecessor", async () => {
        for (const raw of ["crl_read_x", "crl_view_x", "crl_plat_x"]) {
            expect(((await verifyBearer(req(raw))) as Response).status).toBe(401)
        }
        expect(mockPrevGet).not.toHaveBeenCalled()
    })
})

describe("reserved token labels", () => {
    it.each(["Claude OAuth — x", "claude oauth", "CLAUDE-OAUTH", "Claude_OAuth x", "  Claude OAuth – y", "Claude—OAuth"])(
        "%s is reserved",
        async (l) => {
            const { isReservedOAuthLabel } = await import("../oauth-legacy")
            expect(isReservedOAuthLabel(l)).toBe(true)
        },
    )
    it.each(["Claude Desktop", "OAuth app", "My Claude oauth laptop", "Claudette OAuth"])("%s is allowed", async (l) => {
        const { isReservedOAuthLabel } = await import("../oauth-legacy")
        expect(isReservedOAuthLabel(l)).toBe(false)
    })
})
