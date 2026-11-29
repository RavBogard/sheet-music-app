import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, Timestamp } from "firebase-admin/firestore"
import { randomBytes } from "crypto"

import { createAuthCode, consumeAuthCode } from "../oauth"
import { issueOAuthTokens, rotateRefreshToken, type IssuedTokens } from "../oauth-tokens"
import { verifyBearer } from "../auth"
import { hashToken } from "../tokens"

/**
 * MCP OAuth tokens against a real Firestore (emulator): code redemption and
 * refresh rotation under concurrency, rotation, reuse revocation, the
 * connection being removed in the app, expiry, and the tenant binding on both
 * tenants' addresses.
 *
 * Runs only via `npm run test:emulator` (firebase emulators:exec wrapper).
 */

const CRC = { orgId: "crc", host: "www.centralreform.live" }
const BL = { orgId: "brotherslazaroff", host: "www.brotherslazaroff.live" }

function at(t: { orgId: string; host: string }, token: string): Request {
    return new Request(`https://${t.host}/api/mcp`, {
        headers: { authorization: `Bearer ${token}`, "x-org-id": t.orgId, host: t.host },
    })
}

async function verifies(t: { orgId: string; host: string }, token: string): Promise<boolean> {
    return !((await verifyBearer(at(t, token))) instanceof Response)
}

function issue(t: { orgId: string; host: string }, clientId = "crl_client_a"): Promise<IssuedTokens> {
    return issueOAuthTokens({
        uid: "rabbi-daniel",
        orgId: t.orgId,
        clientId,
        resource: `https://${t.host}/api/mcp`,
        scope: null,
        label: "OAuth app \"Claude\" (self-reported name) via claude.ai",
    })
}

describe("MCP OAuth tokens (emulator)", () => {
    let app: App

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mcp-oauth-tokens" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        const db = getFirestore(app)
        for (const col of ["mcpOAuthCodes", "mcpTokens", "mcpOAuthRefreshTokens"]) {
            const snap = await db.collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
    })

    it("an auth code redeemed by 8 concurrent requests succeeds exactly once", async () => {
        const code = await createAuthCode({
            clientId: "crl_client_a",
            uid: "u1",
            codeChallenge: "c",
            redirectUri: "https://claude.ai/api/mcp/auth_callback",
            scope: null,
            orgId: "crc",
            resource: "https://www.centralreform.live/api/mcp",
        })
        const results = await Promise.all(Array.from({ length: 8 }, () => consumeAuthCode(code)))
        expect(results.filter((r) => r !== null)).toHaveLength(1)
        expect(results.find((r) => r !== null)).toMatchObject({ resource: "https://www.centralreform.live/api/mcp" })
    })

    it("tenant binding: a CRC token is refused at BL's address and a BL token at CRC's", async () => {
        const crc = await issue(CRC)
        const bl = await issue(BL)
        expect(await verifies(CRC, crc.accessToken)).toBe(true)
        expect(await verifies(BL, crc.accessToken)).toBe(false)
        expect(await verifies(BL, bl.accessToken)).toBe(true)
        expect(await verifies(CRC, bl.accessToken)).toBe(false)
    })

    it("an access token past its hour is refused", async () => {
        const t = await issue(CRC)
        await getFirestore(app).collection("mcpTokens").doc(t.tokenId).update({ oauthExpiresAt: Timestamp.fromMillis(Date.now() - 1000) })
        expect(await verifies(CRC, t.accessToken)).toBe(false)
    })

    it("refresh rotates both tokens; the old access token stops at once; the new pair works", async () => {
        const t = await issue(CRC)
        const r = await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })
        expect(r.ok).toBe(true)
        if (!r.ok) return
        expect(r.tokenId).toBe(t.tokenId)
        expect(r.refreshToken).not.toBe(t.refreshToken)
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        expect(await verifies(CRC, r.accessToken)).toBe(true)
        // Sliding 30 days: the new refresh token carries a fresh expiry.
        const next = await getFirestore(app).collection("mcpOAuthRefreshTokens").doc(hashToken(r.refreshToken)).get()
        const exp = (next.data()!.expiresAt as Timestamp).toMillis()
        expect(exp).toBeGreaterThan(Date.now() + 29 * 24 * 3600 * 1000)
        const r2 = await rotateRefreshToken({ refreshToken: r.refreshToken, clientId: "crl_client_a", resource: "https://www.centralreform.live/api/mcp" })
        expect(r2.ok).toBe(true)
    })

    it("reusing a spent refresh token revokes the whole family", async () => {
        const t = await issue(CRC)
        const r = await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })
        if (!r.ok) throw new Error("rotation failed")
        const reuse = await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })
        expect(reuse).toEqual({ ok: false, reason: "reused" })
        expect(await verifies(CRC, r.accessToken)).toBe(false)
        const after = await rotateRefreshToken({ refreshToken: r.refreshToken, clientId: "crl_client_a", resource: null })
        expect(after.ok).toBe(false)
        const access = await getFirestore(app).collection("mcpTokens").doc(t.tokenId).get()
        expect(access.data()!.revokedAt).toBeTruthy()
    })

    it("one refresh token presented by 5 concurrent requests: at most one rotation succeeds", async () => {
        const t = await issue(CRC)
        const results = await Promise.all(
            Array.from({ length: 5 }, () => rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })),
        )
        expect(results.filter((r) => r.ok).length).toBeLessThanOrEqual(1)
        // Every loser saw the token spent, so the family is revoked.
        expect(results.filter((r) => !r.ok && r.reason === "reused").length).toBeGreaterThanOrEqual(4)
        const access = await getFirestore(app).collection("mcpTokens").doc(t.tokenId).get()
        expect(access.data()!.revokedAt).toBeTruthy()
    })

    it("removing the connection in the app (revokedAt on the access row) ends refresh", async () => {
        const t = await issue(CRC)
        await getFirestore(app).collection("mcpTokens").doc(t.tokenId).update({ revokedAt: Timestamp.now() })
        const r = await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })
        expect(r).toEqual({ ok: false, reason: "connection_removed" })
    })

    it("refusals that leave the token usable: wrong client, wrong resource", async () => {
        const t = await issue(CRC)
        expect(await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_other", resource: null })).toEqual({
            ok: false,
            reason: "client_mismatch",
        })
        expect(
            await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: "https://www.brotherslazaroff.live/api/mcp" }),
        ).toEqual({ ok: false, reason: "resource_mismatch" })
        const ok = await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })
        expect(ok.ok).toBe(true)
    })

    it("an expired or unknown refresh token is refused", async () => {
        const t = await issue(CRC)
        await getFirestore(app)
            .collection("mcpOAuthRefreshTokens")
            .doc(hashToken(t.refreshToken))
            .update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) })
        expect(await rotateRefreshToken({ refreshToken: t.refreshToken, clientId: "crl_client_a", resource: null })).toEqual({
            ok: false,
            reason: "expired",
        })
        expect(
            await rotateRefreshToken({ refreshToken: "crl_rt_" + randomBytes(32).toString("hex"), clientId: "crl_client_a", resource: null }),
        ).toEqual({ ok: false, reason: "unknown" })
    })
})
