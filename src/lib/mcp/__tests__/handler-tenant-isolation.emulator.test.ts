// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, FieldValue } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { createMcpToken, hashToken } from "../tokens"
import { buildMcpHandler } from "../build-handler"

/**
 * Tenant isolation through the REAL authoring handler: real bearer
 * verification against token rows in the emulator, the real dispatcher, the
 * real tools on real rows. (org-scope-reads.emulator.test.ts proves the same
 * for the tool functions called directly; this proves the wire.)
 *
 *   - a Brothers Lazaroff bearer listing setlists sees only BL's, and cannot
 *     open CRC's by id; a CRC bearer the reverse;
 *   - a legacy token row with NO orgId acts as crc (the documented rule in
 *     verifyBearer, which real rows rely on until backfill_token_orgid stamps
 *     them);
 *   - a crl_read_ reader bearer sending a JSON-RPC batch that contains a write
 *     is refused as a whole, every member answered, nothing written.
 */
describe("tenant isolation through the real MCP handler (emulator)", () => {
    let app: App
    const handler = buildMcpHandler("authoring", "/api")

    function db() {
        return getFirestore(app)
    }

    function post(token: string, body: unknown, host = "www.centralreform.live"): Request {
        return new Request("https://internal.vercel/api/mcp", {
            method: "POST",
            headers: {
                host,
                "x-forwarded-host": host,
                "x-forwarded-proto": "https",
                "content-type": "application/json",
                accept: "application/json, text/event-stream",
                authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(body),
        })
    }

    async function messages(res: Response): Promise<unknown> {
        const text = await res.text()
        const line = text.split("\n").find((l) => l.startsWith("data: "))
        return JSON.parse(line ? line.slice(6) : text)
    }

    async function callJson(token: string, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
        const msg = (await messages(
            await handler(post(token, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })),
        )) as { result: { content: Array<{ text: string }>; isError?: boolean } }
        return { isError: msg.result.isError === true, body: JSON.parse(msg.result.content[0].text) }
    }

    async function names(token: string): Promise<string[]> {
        const r = await callJson(token, "list_setlists", {})
        expect(r.isError).toBe(false)
        return (r.body as Array<{ name: string }>).map((s) => s.name).sort()
    }

    async function liveToken(uid: string, org: string | null): Promise<string> {
        const { id, rawToken } = await createMcpToken(uid, "isolation probe", org ?? "crc")
        if (org === null) await db().collection("mcpTokens").doc(id).update({ orgId: FieldValue.delete() })
        return rawToken
    }

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-handler-isolation" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const coll of ["mcpTokens", "setlists", "tracks"]) {
            const snap = await db().collection(coll).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        await db().collection("setlists").doc("s-crc").set({
            name: "CRC Shabbat",
            orgId: "crc",
            date: "2026-06-05T00:00:00.000Z",
            trackCount: 0,
        })
        await db().collection("setlists").doc("s-bl").set({
            name: "BL Gig",
            orgId: "brotherslazaroff",
            date: "2026-06-06T00:00:00.000Z",
            trackCount: 0,
        })
    })

    it("a Brothers Lazaroff bearer sees only BL's setlists and cannot open CRC's by id", async () => {
        const bl = await liveToken("bl-user", "brotherslazaroff")
        expect(await names(bl)).toEqual(["BL Gig"])
        const cross = await callJson(bl, "get_setlist", { id: "s-crc" })
        expect(cross.isError).toBe(true)
        expect(JSON.stringify(cross.body)).not.toContain("CRC Shabbat")
        const own = await callJson(bl, "get_setlist", { id: "s-bl" })
        expect((own.body as { name: string }).name).toBe("BL Gig")
    })

    it("a CRC bearer sees only CRC's and cannot open BL's by id", async () => {
        const crc = await liveToken("crc-user", "crc")
        expect(await names(crc)).toEqual(["CRC Shabbat"])
        const cross = await callJson(crc, "get_setlist", { id: "s-bl" })
        expect(cross.isError).toBe(true)
        expect(JSON.stringify(cross.body)).not.toContain("BL Gig")
    })

    it("a legacy token row with no orgId acts as crc (the documented rule)", async () => {
        const legacy = await liveToken("legacy-user", null)
        expect(await names(legacy)).toEqual(["CRC Shabbat"])
    })

    it("a crl_read_ bearer's batch containing a write is refused as a whole; nothing is written", async () => {
        const raw = "crl_read_isolation_probe_0001"
        await db().collection("mcpTokens").doc("reader-1").set({
            tokenHash: hashToken(raw),
            uid: "reader-owner",
            orgId: "crc",
            kind: "setlist_reader",
            allowedTools: ["list_setlists", "get_setlist", "get_congregation_context"],
            label: "isolation probe",
            createdAt: FieldValue.serverTimestamp(),
        })
        const res = await handler(
            post(raw, [
                { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_setlists", arguments: {} } },
                { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "create_setlist", arguments: { name: "Sneaky" } } },
            ]),
        )
        expect(res.status).toBe(200)
        const arr = (await messages(res)) as Array<{ id: number; result: { isError: boolean; content: Array<{ text: string }> } }>
        expect(arr.map((m) => m.id)).toEqual([1, 2])
        for (const m of arr) {
            expect(m.result.isError).toBe(true)
            expect(JSON.parse(m.result.content[0].text).error.machine_code).toBe("forbidden_scope")
        }
        const after = await db().collection("setlists").get()
        expect(after.docs.map((d) => d.id).sort()).toEqual(["s-bl", "s-crc"])
    })
})
