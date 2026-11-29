import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore } from "firebase-admin/firestore"
import { createHash, randomBytes } from "crypto"

import {
    registerClient,
    getClient,
    createAuthCode,
    consumeAuthCode,
} from "../oauth"
import { verifyBearer } from "../auth"
import { createMcpToken } from "../tokens"
import { issueOAuthTokens, oauthTokenLabel } from "../oauth-tokens"

/**
 * MCP OAuth — full front-door flow against the Firebase emulator.
 *
 * Exercises oauth.ts (client store, code store) end-to-end against a real
 * Firestore, plus the register → authorize-code → token → verifyBearer
 * round-trip that proves an OAuth access_token IS an ordinary crl_live_ token.
 *
 * Runs only via `npm run test:emulator` (firebase emulators:exec wrapper).
 */
describe("MCP OAuth flow (emulator)", () => {
    let app: App

    function s256(verifier: string): string {
        return createHash("sha256").update(verifier).digest("base64url")
    }

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mcp-oauth-flow" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        const db = getFirestore(app)
        for (const col of ["mcpOAuthClients", "mcpOAuthCodes", "mcpTokens", "mcpOAuthRefreshTokens"]) {
            const snap = await db.collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
    })

    it("registerClient → getClient round-trips a public PKCE client", async () => {
        const client = await registerClient({
            redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
            clientName: "Claude",
        })
        expect(client.clientId).toMatch(/^crl_client_/)
        expect(client.redirectUris).toEqual(["https://claude.ai/api/mcp/auth_callback"])

        const fetched = await getClient(client.clientId)
        expect(fetched?.clientName).toBe("Claude")
        expect(fetched?.redirectUris).toEqual(["https://claude.ai/api/mcp/auth_callback"])
    })

    it("rejects registration with no redirect_uris", async () => {
        await expect(registerClient({ redirectUris: [] })).rejects.toThrow()
        await expect(registerClient({ redirectUris: undefined })).rejects.toThrow()
    })

    it("rejects a non-https, non-loopback redirect_uri", async () => {
        await expect(
            registerClient({ redirectUris: ["http://evil.example/cb"] }),
        ).rejects.toThrow()
    })

    it("allows a loopback http redirect_uri (native clients)", async () => {
        const client = await registerClient({
            redirectUris: ["http://127.0.0.1:33418/callback"],
        })
        expect(client.redirectUris).toEqual(["http://127.0.0.1:33418/callback"])
    })

    it("getClient returns null for an unknown client_id", async () => {
        expect(await getClient("crl_client_nope")).toBeNull()
    })

    it("createAuthCode → consumeAuthCode returns the stored grant, single-use", async () => {
        const verifier = randomBytes(32).toString("base64url")
        const code = await createAuthCode({
            clientId: "crl_client_x",
            uid: "user-1",
            codeChallenge: s256(verifier),
            redirectUri: "https://claude.ai/cb",
            scope: null,
        })

        const first = await consumeAuthCode(code)
        expect(first).toMatchObject({
            clientId: "crl_client_x",
            uid: "user-1",
            redirectUri: "https://claude.ai/cb",
        })

        // Single-use: a replay finds nothing.
        expect(await consumeAuthCode(code)).toBeNull()
    })

    it("phase 4: the code carries the address's tenant; a code without one reads null", async () => {
        const withOrg = await createAuthCode({
            clientId: "crl_client_x",
            uid: "user-1",
            codeChallenge: "c",
            redirectUri: "https://claude.ai/cb",
            scope: null,
            orgId: "brotherslazaroff",
        })
        expect((await consumeAuthCode(withOrg))?.orgId).toBe("brotherslazaroff")
        const legacy = await createAuthCode({
            clientId: "crl_client_x",
            uid: "user-1",
            codeChallenge: "c",
            redirectUri: "https://claude.ai/cb",
            scope: null,
        })
        expect((await consumeAuthCode(legacy))?.orgId).toBeNull()
    })

    it("consumeAuthCode returns null for an unknown code", async () => {
        expect(await consumeAuthCode(randomBytes(32).toString("hex"))).toBeNull()
    })

    it("full flow: register → code → token mints a working crl_live_ bearer of kind oauth", async () => {
        // 1. Client registers.
        const client = await registerClient({
            redirectUris: ["https://claude.ai/cb"],
            clientName: "Claude Desktop",
        })

        // 2. /authorize would mint a code bound to the PKCE challenge + uid.
        const verifier = randomBytes(32).toString("base64url")
        const code = await createAuthCode({
            clientId: client.clientId,
            uid: "rabbi-daniel",
            codeChallenge: s256(verifier),
            redirectUri: "https://claude.ai/cb",
            scope: null,
        })

        // 3. /token consumes the code, verifies PKCE, mints an hour-long
        //    crl_live_ access token (kind "oauth") and a refresh token.
        const grant = await consumeAuthCode(code)
        expect(grant).not.toBeNull()
        const issued = await issueOAuthTokens({
            uid: grant!.uid,
            orgId: "crc",
            clientId: client.clientId,
            resource: "https://www.centralreform.live/api/mcp",
            scope: null,
            label: oauthTokenLabel(client.clientName, "https://claude.ai/cb"),
        })
        expect(issued.accessToken).toMatch(/^crl_live_/)
        expect(issued.refreshToken).toMatch(/^crl_rt_/)
        expect(issued.expiresIn).toBe(3600)

        // 4. The access token is an MCP bearer on this tenant's address.
        const req = new Request("https://www.centralreform.live/api/mcp", {
            headers: { authorization: `Bearer ${issued.accessToken}`, "x-org-id": "crc", host: "www.centralreform.live" },
        })
        expect(await verifyBearer(req)).toEqual({
            uid: "rabbi-daniel",
            tokenId: issued.tokenId,
            parentTokenId: null,
            orgId: "crc",
            kind: "oauth",
            allowedTools: null,
        })
    })

    it("a hand-minted crl_live_ bearer still verifies exactly as before (no tenant header needed)", async () => {
        const { rawToken } = await createMcpToken("rabbi-daniel", "Claude Desktop")
        const req = new Request("http://localhost/api/mcp", {
            headers: { authorization: `Bearer ${rawToken}` },
        })
        expect(await verifyBearer(req)).toEqual({
            uid: "rabbi-daniel",
            tokenId: expect.any(String),
            parentTokenId: null,
            orgId: "crc",
            kind: null,
            allowedTools: null,
        })
    })
})
