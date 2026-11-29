// @vitest-environment node
/**
 * The real token route driving the real refresh rotation against a real
 * Firestore (emulator). Only the membership check, the rate limiter and the
 * logger are stubbed.
 *
 * Runs only via `npm run test:emulator`.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, Timestamp } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }))
vi.mock("@/lib/org/membership-server", () => ({ resolveMintOrg: vi.fn(async (_uid: string, orgId: string) => ({ ok: true, orgId })) }))

import { POST } from "@/app/api/mcp/oauth/token/route"
import { issueOAuthTokens } from "@/lib/mcp/oauth-tokens"
import { hashToken } from "@/lib/mcp/tokens"
import { verifyBearer } from "@/lib/mcp/auth"

const CLIENT = "crl_client_route"

function refreshReq(refreshToken: string, clientId = CLIENT): NextRequest {
    return new NextRequest("https://www.centralreform.live/api/mcp/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "x-org-id": "crc", host: "www.centralreform.live" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }).toString(),
    })
}

describe("token route + real rotation (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mcp-oauth-route" })
    })
    afterAll(async () => {
        await deleteApp(app)
    })
    beforeEach(async () => {
        for (const col of ["mcpTokens", "mcpOAuthRefreshTokens"]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
    })

    const issue = () =>
        issueOAuthTokens({
            uid: "u1",
            orgId: "crc",
            clientId: CLIENT,
            resource: "https://www.centralreform.live/api/mcp",
            scope: null,
            label: "x",
        })

    it("refresh through the route returns a working pair", async () => {
        const t = await issue()
        const res = await POST(refreshReq(t.refreshToken))
        expect(res.status).toBe(200)
        const body = await res.json()
        expect(body).toMatchObject({ token_type: "Bearer", expires_in: 3600 })
        expect(body.refresh_token).toMatch(/^crl_rt_/)
        const req = new Request("https://www.centralreform.live/api/mcp", {
            headers: { authorization: `Bearer ${body.access_token}`, "x-org-id": "crc", host: "www.centralreform.live" },
        })
        expect(await verifyBearer(req)).toMatchObject({ uid: "u1", kind: "oauth" })
    })

    it("a revoked refresh token → invalid_grant", async () => {
        const t = await issue()
        await db().collection("mcpOAuthRefreshTokens").doc(hashToken(t.refreshToken)).update({ revokedAt: Timestamp.now() })
        const res = await POST(refreshReq(t.refreshToken))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe("invalid_grant")
    })

    it("a spent token replayed after the grace → invalid_grant and the connection is revoked", async () => {
        const t = await issue()
        expect((await POST(refreshReq(t.refreshToken))).status).toBe(200)
        await db()
            .collection("mcpOAuthRefreshTokens")
            .doc(hashToken(t.refreshToken))
            .update({ usedAt: Timestamp.fromMillis(Date.now() - 120_000) })
        const res = await POST(refreshReq(t.refreshToken))
        expect((await res.json()).error).toBe("invalid_grant")
        expect((await db().collection("mcpTokens").doc(t.tokenId).get()).data()!.revokedAt).toBeTruthy()
    })

    it("the wrong client → invalid_grant, token still usable by its own client", async () => {
        const t = await issue()
        expect((await (await POST(refreshReq(t.refreshToken, "crl_client_other"))).json()).error).toBe("invalid_grant")
        expect((await POST(refreshReq(t.refreshToken))).status).toBe(200)
    })
})
