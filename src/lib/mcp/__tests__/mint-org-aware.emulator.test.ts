import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore } from "firebase-admin/firestore"
import { getAuth } from "firebase-admin/auth"

import { createMcpToken } from "../tokens"
import { verifyBearer } from "../auth"
import { getPrimaryOrgForMinting, resolveMintOrg } from "@/lib/org/membership-server"

/**
 * v11-02b — org-aware self-service token minting, end-to-end against the Auth +
 * Firestore emulators.
 *
 * Proves the chain the two mint routes (/api/mcp/tokens + /api/mcp/oauth/token)
 * now use: a user's `orgIds` custom claim → getPrimaryOrgForMinting → the org
 * stamped on the minted mcpTokens doc → the tenant verifyBearer resolves. A
 * claimless (CRC) user stays crc (behavior-neutral). HFG discipline — real
 * Auth + Firestore, no mocking.
 *
 * Runs only via `npm run test:emulator` (firebase emulators:exec --only
 * firestore,auth sets FIRESTORE_EMULATOR_HOST + FIREBASE_AUTH_EMULATOR_HOST).
 */
describe("MCP org-aware minting (emulator)", () => {
    let app: App
    const BL_UID = "david-bl"
    const CRC_UID = "rabbi-crc"
    // v11.1-02-01: a multi-org leader (Daniel) belongs to BOTH tenants. orgIds
    // order = primary first (crc). The host he connects through decides the org.
    const MULTI_UID = "daniel-multi"

    function bearerReq(token: string): Request {
        return new Request("http://localhost/api/mcp", {
            headers: { authorization: `Bearer ${token}` },
        })
    }

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        expect(process.env.FIREBASE_AUTH_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mint-org-aware" })

        // A BL member carries an explicit orgIds claim; a CRC user carries none
        // (the backward-compat default-crc population).
        const auth = getAuth(app)
        await auth.createUser({ uid: BL_UID })
        await auth.setCustomUserClaims(BL_UID, {
            role: "band_leader",
            orgIds: ["brotherslazaroff"],
        })
        await auth.createUser({ uid: CRC_UID })
        await auth.setCustomUserClaims(CRC_UID, { role: "band_leader" })
        // Multi-org leader: member of crc (primary) AND brotherslazaroff.
        await auth.createUser({ uid: MULTI_UID })
        await auth.setCustomUserClaims(MULTI_UID, {
            role: "band_leader",
            orgIds: ["crc", "brotherslazaroff"],
        })
    })

    afterAll(async () => {
        const auth = getAuth(app)
        await auth.deleteUser(BL_UID).catch(() => {})
        await auth.deleteUser(CRC_UID).catch(() => {})
        await auth.deleteUser(MULTI_UID).catch(() => {})
        await deleteApp(app)
    })

    beforeEach(async () => {
        const db = getFirestore(app)
        const snap = await db.collection("mcpTokens").get()
        await Promise.all(snap.docs.map((d) => d.ref.delete()))
    })

    it("AC-1: getPrimaryOrgForMinting resolves the claim's org / defaults crc", async () => {
        expect(await getPrimaryOrgForMinting(BL_UID)).toBe("brotherslazaroff")
        expect(await getPrimaryOrgForMinting(CRC_UID)).toBe("crc")
        // missing user → crc, never throws
        expect(await getPrimaryOrgForMinting("nonexistent-uid")).toBe("crc")
    })

    it("AC-2: a BL member's self-mint stamps orgId=brotherslazaroff", async () => {
        const org = await getPrimaryOrgForMinting(BL_UID)
        const { id, rawToken } = await createMcpToken(BL_UID, "Claude Desktop", org)

        const doc = await getFirestore(app).collection("mcpTokens").doc(id).get()
        expect(doc.data()?.orgId).toBe("brotherslazaroff")

        // The minted bearer resolves the BL tenant through the real verifier.
        const verified = await verifyBearer(bearerReq(rawToken))
        expect(verified).toMatchObject({ uid: BL_UID, orgId: "brotherslazaroff" })
    })

    it("AC-2/AC-3: a CRC (claimless) member's self-mint stays orgId=crc", async () => {
        const org = await getPrimaryOrgForMinting(CRC_UID)
        const { id, rawToken } = await createMcpToken(CRC_UID, "Claude Desktop", org)

        const doc = await getFirestore(app).collection("mcpTokens").doc(id).get()
        expect(doc.data()?.orgId).toBe("crc")

        const verified = await verifyBearer(bearerReq(rawToken))
        expect(verified).toMatchObject({ uid: CRC_UID, orgId: "crc" })
    })

    // ── v11.1-02-01 + multi-tenant phase 4: the token is for the ADDRESS's
    // tenant only; no approved membership there → refused (no fall-back). ──

    it("multi-org leader on the broslaz host mints brotherslazaroff", async () => {
        expect(await resolveMintOrg(MULTI_UID, "brotherslazaroff")).toEqual({ ok: true, orgId: "brotherslazaroff" })
    })

    it("multi-org leader on the crc host mints crc", async () => {
        expect(await resolveMintOrg(MULTI_UID, "crc")).toEqual({ ok: true, orgId: "crc" })
    })

    it("phase 4: a crc-only user on the broslaz host is REFUSED (not handed a crc token)", async () => {
        expect(await resolveMintOrg(CRC_UID, "brotherslazaroff")).toEqual({
            ok: false,
            orgId: "brotherslazaroff",
            message: "This account isn't a member of Brothers Lazaroff. Ask its admin for access.",
        })
    })

    it("phase 4: a broslaz-only user on the crc host is REFUSED", async () => {
        expect(await resolveMintOrg(BL_UID, "crc")).toEqual({
            ok: false,
            orgId: "crc",
            message: "This account isn't a member of Central Reform Congregation. Ask its admin for access.",
        })
    })

    it("phase 4: the platform owner mints for any address's tenant", async () => {
        const db = getFirestore(app)
        await db.collection("platform").doc("owners").set({ uids: [CRC_UID] })
        const { __resetPlatformOwnerMemo } = await import("@/lib/org/access")
        __resetPlatformOwnerMemo()
        try {
            expect(await resolveMintOrg(CRC_UID, "brotherslazaroff")).toEqual({ ok: true, orgId: "brotherslazaroff" })
            expect(await resolveMintOrg(CRC_UID, "testshul")).toEqual({ ok: true, orgId: "testshul" })
        } finally {
            await db.collection("platform").doc("owners").delete()
            __resetPlatformOwnerMemo()
        }
    })

    it("end-to-end: broslaz-host mint → token doc orgId=brotherslazaroff → verifyBearer", async () => {
        const d = await resolveMintOrg(MULTI_UID, "brotherslazaroff")
        if (!d.ok) throw new Error("refused")
        // Not the legacy OAuth label: those rows are refused after 2026-12-31.
        const { id, rawToken } = await createMcpToken(MULTI_UID, "Claude Desktop — broslaz", d.orgId)

        const doc = await getFirestore(app).collection("mcpTokens").doc(id).get()
        expect(doc.data()?.orgId).toBe("brotherslazaroff")

        const verified = await verifyBearer(bearerReq(rawToken))
        expect(verified).toMatchObject({ uid: MULTI_UID, orgId: "brotherslazaroff" })
    })

    it("end-to-end: crc-host mint for the same leader → token doc orgId=crc", async () => {
        const d = await resolveMintOrg(MULTI_UID, "crc")
        if (!d.ok) throw new Error("refused")
        const { id, rawToken } = await createMcpToken(MULTI_UID, "Claude Desktop — crc", d.orgId)

        const doc = await getFirestore(app).collection("mcpTokens").doc(id).get()
        expect(doc.data()?.orgId).toBe("crc")

        const verified = await verifyBearer(bearerReq(rawToken))
        expect(verified).toMatchObject({ uid: MULTI_UID, orgId: "crc" })
    })
})
