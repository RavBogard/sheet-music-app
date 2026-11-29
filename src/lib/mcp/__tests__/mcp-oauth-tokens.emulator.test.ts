import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, Timestamp } from "firebase-admin/firestore"
import { randomBytes } from "crypto"

import { createAuthCode, consumeAuthCode } from "../oauth"
import {
    issueOAuthTokens,
    rotateRefreshToken,
    REFRESH_FAMILY_MAX_MS,
    REFRESH_REUSE_GRACE_MS,
    type IssuedTokens,
} from "../oauth-tokens"
import { hasGrant, recordGrant } from "../oauth-grants"
import { verifyBearer } from "../auth"
import { generateRawToken, hashToken, listMcpTokens, revokeMcpToken, createMcpToken } from "../tokens"

/**
 * MCP OAuth tokens against a real Firestore (emulator): code redemption and
 * refresh rotation under concurrency, the reuse grace, rotation, reuse
 * revocation, the 180-day family cap, the previous access token's 60 s, the
 * connection being removed in the app (grants included), minted children, the
 * connections list, and the tenant binding on both tenants' addresses.
 *
 * Runs only via `npm run test:emulator` (firebase emulators:exec wrapper).
 */

const CRC = { orgId: "crc", host: "www.centralreform.live" }
const BL = { orgId: "brotherslazaroff", host: "www.brotherslazaroff.live" }
const CLIENT = "crl_client_a"
const DAY = 24 * 3600 * 1000

function at(t: { orgId: string; host: string }, token: string): Request {
    return new Request(`https://${t.host}/api/mcp`, {
        headers: { authorization: `Bearer ${token}`, "x-org-id": t.orgId, host: t.host },
    })
}

async function verifies(t: { orgId: string; host: string }, token: string): Promise<boolean> {
    return !((await verifyBearer(at(t, token))) instanceof Response)
}

function issue(t: { orgId: string; host: string }, now?: number): Promise<IssuedTokens> {
    return issueOAuthTokens({
        uid: "rabbi-daniel",
        orgId: t.orgId,
        clientId: CLIENT,
        resource: `https://${t.host}/api/mcp`,
        scope: null,
        label: 'OAuth app "Claude" (self-reported name) via claude.ai',
        now,
    })
}

const rotate = (refreshToken: string, extra: { now?: number; clientId?: string; resource?: string | null } = {}) =>
    rotateRefreshToken({ refreshToken, clientId: extra.clientId ?? CLIENT, resource: extra.resource ?? null, now: extra.now })

describe("MCP OAuth tokens (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)
    const accessRow = async (id: string) => (await db().collection("mcpTokens").doc(id).get()).data()!

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mcp-oauth-tokens" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const col of ["mcpOAuthCodes", "mcpTokens", "mcpOAuthRefreshTokens", "mcpOAuthGrants"]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
    })

    it("an auth code redeemed by 8 concurrent requests succeeds exactly once", async () => {
        const code = await createAuthCode({
            clientId: CLIENT,
            uid: "u1",
            codeChallenge: "c",
            redirectUri: "https://claude.ai/api/mcp/auth_callback",
            scope: null,
            orgId: "crc",
            resource: "https://www.centralreform.live/api/mcp",
        })
        const results = await Promise.all(Array.from({ length: 8 }, () => consumeAuthCode(code)))
        expect(results.filter((r) => r !== null)).toHaveLength(1)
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
        await db().collection("mcpTokens").doc(t.tokenId).update({ oauthExpiresAt: Timestamp.fromMillis(Date.now() - 1000) })
        expect(await verifies(CRC, t.accessToken)).toBe(false)
    })

    it("refresh rotates; the previous access token works for 60 s, then not; the new pair works", async () => {
        const t = await issue(CRC)
        const r = await rotate(t.refreshToken)
        if (!r.ok) throw new Error(`rotation failed: ${r.reason}`)
        expect(r.tokenId).toBe(t.tokenId)
        expect(await verifies(CRC, r.accessToken)).toBe(true)
        expect(await verifies(CRC, t.accessToken)).toBe(true)
        await db().collection("mcpTokens").doc(t.tokenId).update({ prevValidUntil: Timestamp.fromMillis(Date.now() - 1) })
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        expect(await verifies(CRC, r.accessToken)).toBe(true)
        // Only the immediate predecessor: two rotations later the first token is gone.
        const r2 = await rotate(r.refreshToken, { resource: "https://www.centralreform.live/api/mcp" })
        if (!r2.ok) throw new Error("second rotation failed")
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        expect(await verifies(CRC, r.accessToken)).toBe(true)
        // Sliding 30 days: the new refresh token carries a fresh expiry.
        const next = await db().collection("mcpOAuthRefreshTokens").doc(hashToken(r2.refreshToken)).get()
        expect((next.data()!.expiresAt as Timestamp).toMillis()).toBeGreaterThan(Date.now() + 29 * DAY)
    })

    it("grace: a spent token presented again within 60 s rotates again; whichever response is kept can continue", async () => {
        const t = await issue(CRC)
        const first = await rotate(t.refreshToken)
        const retry = await rotate(t.refreshToken)
        if (!first.ok || !retry.ok) throw new Error("grace rotation failed")
        expect(retry.refreshToken).not.toBe(first.refreshToken)
        expect((await accessRow(t.tokenId)).revokedAt).toBeFalsy()
        // The retry's access token is current; the first one's is its predecessor (60 s).
        expect(await verifies(CRC, retry.accessToken)).toBe(true)
        expect(await verifies(CRC, first.accessToken)).toBe(true)
        // A client that kept the FIRST response refreshes with it and stays connected.
        const cont = await rotate(first.refreshToken)
        if (!cont.ok) throw new Error("continue failed")
        expect((await accessRow(t.tokenId)).revokedAt).toBeFalsy()
        expect(await verifies(CRC, cont.accessToken)).toBe(true)
        // A sloppy client that later presents the OTHER response's token (now a
        // superseded sibling) looks like two holders: the family is revoked.
        expect(await rotate(retry.refreshToken)).toEqual({ ok: false, reason: "reused" })
        expect((await accessRow(t.tokenId)).revokedAt).toBeTruthy()
    })

    it("theft 1: a spent token graced after its child was already used revokes the family; neither chain refreshes", async () => {
        const base = Date.now()
        const t = await issue(CRC, base)
        const r1 = await rotate(t.refreshToken, { now: base + 1_000 })
        if (!r1.ok) throw new Error("r1")
        const r2 = await rotate(r1.refreshToken, { now: base + 11_000 })
        if (!r2.ok) throw new Error("r2")
        // R0 again, 20 s after its use, but its child R1 has been used.
        expect(await rotate(t.refreshToken, { now: base + 21_000 })).toEqual({ ok: false, reason: "reused" })
        expect((await accessRow(t.tokenId)).revokedAt).toBeTruthy()
        expect((await rotate(r2.refreshToken, { now: base + 31_000 })).ok).toBe(false)
        expect(await verifies(CRC, r2.accessToken)).toBe(false)
    })

    it("theft 2: a thief graces R0 and uses its copy first; the victim's superseded token then revokes the family", async () => {
        const base = Date.now()
        const t = await issue(CRC, base)
        const victim = await rotate(t.refreshToken, { now: base + 1_000 })
        const thief = await rotate(t.refreshToken, { now: base + 5_000 })
        if (!victim.ok || !thief.ok) throw new Error("setup")
        const thiefNext = await rotate(thief.refreshToken, { now: base + 10_000 })
        if (!thiefNext.ok) throw new Error("thief continue")
        // The victim's next refresh: its token was superseded → family revoked.
        expect(await rotate(victim.refreshToken, { now: base + 20_000 })).toEqual({ ok: false, reason: "reused" })
        expect((await accessRow(t.tokenId)).revokedAt).toBeTruthy()
        expect((await rotate(thiefNext.refreshToken, { now: base + 30_000 })).ok).toBe(false)
        expect(await verifies(CRC, thiefNext.accessToken)).toBe(false)
    })

    it("a refresh never revives an access token whose own hour had already ended", async () => {
        // Issued 70 minutes ago: the access token expired 10 minutes ago.
        const t = await issue(CRC, Date.now() - 70 * 60 * 1000)
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        const r = await rotate(t.refreshToken)
        if (!r.ok) throw new Error(`rotation failed: ${r.reason}`)
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        expect(await verifies(CRC, r.accessToken)).toBe(true)
    })

    it("in flight: the old token is accepted for at most 60 s and never past its own expiry", async () => {
        const now = Date.now()
        // 20 s left on the old token.
        const t = await issue(CRC, now - 3600 * 1000 + 20_000)
        const oldExpiry = ((await accessRow(t.tokenId)).oauthExpiresAt as Timestamp).toMillis()
        const r = await rotate(t.refreshToken, { now })
        if (!r.ok) throw new Error("rotation failed")
        const until = ((await accessRow(t.tokenId)).prevValidUntil as Timestamp).toMillis()
        expect(until).toBe(oldExpiry)
        expect(until).toBeLessThanOrEqual(now + 60_000)
        expect(await verifies(CRC, t.accessToken)).toBe(true)
        // A fresh token: capped at 60 s.
        const f = await issue(CRC, now)
        const fr = await rotate(f.refreshToken, { now })
        if (!fr.ok) throw new Error("rotation failed")
        expect(((await accessRow(f.tokenId)).prevValidUntil as Timestamp).toMillis()).toBe(now + 60_000)
        expect(await verifies(CRC, f.accessToken)).toBe(true)
    })

    it("grace: a client that kept the LAST response can continue too", async () => {
        const t = await issue(CRC)
        const first = await rotate(t.refreshToken)
        const retry = await rotate(t.refreshToken)
        if (!first.ok || !retry.ok) throw new Error("grace rotation failed")
        const cont = await rotate(retry.refreshToken)
        if (!cont.ok) throw new Error("continue failed")
        expect(await verifies(CRC, cont.accessToken)).toBe(true)
    })

    it("a replay of a spent token after the grace (61 s, injected clock) revokes the whole family", async () => {
        const t = await issue(CRC)
        const r = await rotate(t.refreshToken)
        if (!r.ok) throw new Error("rotation failed")
        const reuse = await rotate(t.refreshToken, { now: Date.now() + REFRESH_REUSE_GRACE_MS + 1000 })
        expect(reuse).toEqual({ ok: false, reason: "reused" })
        expect((await accessRow(t.tokenId)).revokedAt).toBeTruthy()
        expect(await verifies(CRC, r.accessToken)).toBe(false)
        // Re-presenting the access token of a revoked family: refused.
        expect(await verifies(CRC, t.accessToken)).toBe(false)
        expect(await rotate(r.refreshToken)).toEqual({ ok: false, reason: "revoked" })
    })

    it("five concurrent refreshes with one token: each succeeds or is refused as retryable; the connection stays; a returned pair works", async () => {
        const t = await issue(CRC)
        const results = await Promise.all(Array.from({ length: 5 }, () => rotate(t.refreshToken)))
        for (const r of results) {
            if (!r.ok) expect(r.reason).toBe("busy")
        }
        const oks = results.filter((r): r is Extract<typeof r, { ok: true }> => r.ok)
        expect(oks.length).toBeGreaterThanOrEqual(1)
        expect((await accessRow(t.tokenId)).revokedAt).toBeFalsy()
        let working = 0
        for (const r of oks) if (await verifies(CRC, r.accessToken)) working++
        expect(working).toBeGreaterThanOrEqual(1)
        // The client keeps exactly one response and continues with it: still connected.
        const cont = await rotate(oks[oks.length - 1].refreshToken)
        if (!cont.ok) throw new Error(`continue failed: ${cont.reason}`)
        expect((await accessRow(t.tokenId)).revokedAt).toBeFalsy()
        expect(await verifies(CRC, cont.accessToken)).toBe(true)
    })

    it("the family cannot be extended past 180 days from the authorization (injected clock)", async () => {
        const start = Date.now() - REFRESH_FAMILY_MAX_MS + 5 * DAY
        const t = await issue(CRC, start)
        // As if it had been refreshed all along: the current token is live.
        await db()
            .collection("mcpOAuthRefreshTokens")
            .doc(hashToken(t.refreshToken))
            .update({ expiresAt: Timestamp.fromMillis(Date.now() + 20 * DAY) })
        // Five days left: the next refresh token's expiry is capped at the family's end.
        const r = await rotate(t.refreshToken)
        if (!r.ok) throw new Error(`rotation failed: ${r.reason}`)
        const next = await db().collection("mcpOAuthRefreshTokens").doc(hashToken(r.refreshToken)).get()
        expect((next.data()!.expiresAt as Timestamp).toMillis()).toBe(start + REFRESH_FAMILY_MAX_MS)
        // Past the cap: refused, re-authorization required.
        expect(await rotate(r.refreshToken, { now: start + REFRESH_FAMILY_MAX_MS + 1 })).toEqual({ ok: false, reason: "expired" })
        const old = await issue(CRC, Date.now() - REFRESH_FAMILY_MAX_MS - DAY)
        await db()
            .collection("mcpOAuthRefreshTokens")
            .doc(hashToken(old.refreshToken))
            .update({ expiresAt: Timestamp.fromMillis(Date.now() + DAY) })
        expect(await rotate(old.refreshToken)).toEqual({ ok: false, reason: "family_expired" })
    })

    it("removing the connection in the app ends refresh and forgets the client's grants (only that client's)", async () => {
        const t = await issue(CRC)
        const crcGrant = { uid: "rabbi-daniel", orgId: "crc", clientId: CLIENT, redirectUri: "https://claude.ai/api/mcp/auth_callback" }
        const blGrant = { ...crcGrant, orgId: "brotherslazaroff" }
        const other = { ...crcGrant, clientId: "crl_client_other" }
        await recordGrant(crcGrant)
        await recordGrant(blGrant)
        await recordGrant(other)
        expect(await revokeMcpToken("rabbi-daniel", t.tokenId)).toBe(true)
        expect(await hasGrant(crcGrant)).toBe(false)
        expect(await hasGrant(blGrant)).toBe(false)
        expect(await hasGrant(other)).toBe(true)
        expect(await rotate(t.refreshToken)).toEqual({ ok: false, reason: "connection_removed" })
        expect(await verifies(CRC, t.accessToken)).toBe(false)
    })

    it("revoking a hand-minted token touches no grant", async () => {
        const { id } = await createMcpToken("rabbi-daniel", "Claude Desktop")
        const g = { uid: "rabbi-daniel", orgId: "crc", clientId: CLIENT, redirectUri: "https://claude.ai/api/mcp/auth_callback" }
        await recordGrant(g)
        expect(await revokeMcpToken("rabbi-daniel", id)).toBe(true)
        expect(await hasGrant(g)).toBe(true)
    })

    it("an access row that is not kind oauth cannot be refreshed", async () => {
        const t = await issue(CRC)
        await db().collection("mcpTokens").doc(t.tokenId).update({ kind: null })
        expect(await rotate(t.refreshToken)).toEqual({ ok: false, reason: "connection_removed" })
    })

    it("a minted child of a connection survives its parent's rotation and dies when the family is revoked", async () => {
        const t = await issue(CRC)
        const raw = generateRawToken()
        await db()
            .collection("mcpTokens")
            .add({
                tokenHash: hashToken(raw),
                uid: "rabbi-daniel",
                parentTokenId: t.tokenId,
                orgId: "crc",
                kind: "minted_admin",
                ttlExpiresAt: Timestamp.fromMillis(Date.now() + DAY),
                revokedAt: null,
                lastUsedAt: null,
            })
        expect(await verifies(CRC, raw)).toBe(true)
        const r = await rotate(t.refreshToken)
        if (!r.ok) throw new Error("rotation failed")
        expect(await verifies(CRC, raw)).toBe(true)
        await rotate(t.refreshToken, { now: Date.now() + REFRESH_REUSE_GRACE_MS + 1000 })
        expect(await verifies(CRC, raw)).toBe(false)
    })

    it("refusals that leave the token usable: wrong client, wrong resource", async () => {
        const t = await issue(CRC)
        expect(await rotate(t.refreshToken, { clientId: "crl_client_other" })).toEqual({ ok: false, reason: "client_mismatch" })
        expect(await rotate(t.refreshToken, { resource: "https://www.brotherslazaroff.live/api/mcp" })).toEqual({
            ok: false,
            reason: "resource_mismatch",
        })
        expect((await rotate(t.refreshToken)).ok).toBe(true)
    })

    it("an expired or unknown refresh token is refused", async () => {
        const t = await issue(CRC)
        await db()
            .collection("mcpOAuthRefreshTokens")
            .doc(hashToken(t.refreshToken))
            .update({ expiresAt: Timestamp.fromMillis(Date.now() - 1000) })
        expect(await rotate(t.refreshToken)).toEqual({ ok: false, reason: "expired" })
        expect(await rotate("crl_rt_" + randomBytes(32).toString("hex"))).toEqual({ ok: false, reason: "unknown" })
    })

    it("the connections list reports expired for OAuth rows only", async () => {
        const t = await issue(CRC)
        await createMcpToken("rabbi-daniel", "Claude Desktop")
        let rows = await listMcpTokens("rabbi-daniel")
        expect(rows.find((r) => r.id === t.tokenId)?.expired).toBe(false)
        expect(rows.find((r) => r.id !== t.tokenId)).not.toHaveProperty("expired")
        await db().collection("mcpTokens").doc(t.tokenId).update({ familyExpiresAt: Timestamp.fromMillis(Date.now() - 1) })
        rows = await listMcpTokens("rabbi-daniel")
        expect(rows.find((r) => r.id === t.tokenId)?.expired).toBe(true)
    })
})
