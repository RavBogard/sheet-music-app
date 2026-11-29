// @vitest-environment node
/**
 * MCP revision 2026-07-28 through the REAL exported routes with the REAL
 * bearer verifier (verifyBearer against token rows in the emulator), the real
 * platform gate (platform/owners) and real tools on real rows, one per
 * surface. transport-2026.test.ts covers the wire in depth with the verifier
 * mocked; this proves the same wire end to end.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore, FieldValue } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import { createMcpToken, createPlatformToken, hashToken } from "../tokens"
import * as authoringRoute from "@/app/api/mcp/route"
import * as opsRoute from "@/app/api/ops/mcp/route"
import * as platformRoute from "@/app/api/platform/mcp/route"

type RouteFn = (req: Request, ctx?: unknown) => Promise<Response>
const V = "2026-07-28"
const META = {
    "io.modelcontextprotocol/protocolVersion": V,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "emulator-2026", version: "1.0.0" },
}

function post(path: string, token: string | null, method: string, params: Record<string, unknown> = {}, host = "www.centralreform.live", extraHeaders: Record<string, string> = {}): Request {
    const name = typeof params.name === "string" ? params.name : undefined
    return new Request(`https://internal.vercel${path}`, {
        method: "POST",
        headers: {
            host,
            "x-forwarded-host": host,
            "x-forwarded-proto": "https",
            "x-org-id": host === "www.brotherslazaroff.live" ? "brotherslazaroff" : "crc",
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "mcp-protocol-version": V,
            "mcp-method": method,
            ...(name ? { "mcp-name": name } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...extraHeaders,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: META } }),
    })
}

async function message(res: Response): Promise<{ result?: Record<string, unknown>; error?: { code: number } }> {
    const text = await res.text()
    const line = text.split("\n").find((l) => l.startsWith("data: "))
    return JSON.parse(line ? line.slice(6) : text)
}

function body(result: Record<string, unknown> | undefined): unknown {
    return JSON.parse((result?.content as Array<{ text: string }>)[0].text)
}

describe("2026-07-28 wire with the real verifier (emulator)", () => {
    let app: App
    const authoring = authoringRoute.POST as unknown as RouteFn
    const ops = opsRoute.POST as unknown as RouteFn
    const platform = platformRoute.POST as unknown as RouteFn
    const db = () => getFirestore(app)

    beforeAll(() => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-transport-2026" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const coll of ["mcpTokens", "setlists"]) {
            const snap = await db().collection(coll).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        await db().collection("setlists").doc("s-crc").set({ name: "CRC Shabbat", orgId: "crc", date: "2026-06-05T00:00:00.000Z", trackCount: 0 })
        await db().collection("setlists").doc("s-bl").set({ name: "BL Gig", orgId: "brotherslazaroff", date: "2026-06-06T00:00:00.000Z", trackCount: 0 })
        await db().collection("platform").doc("owners").set({ uids: ["plat-owner"] })
    })

    for (const [label, org, host] of [
        ["crc", "crc", "www.centralreform.live"],
        ["brotherslazaroff", "brotherslazaroff", "www.brotherslazaroff.live"],
    ] as const) {
        it(`authoring (${label}): discover, tools/list with the cache hint, and list_setlists sees only its own tenant`, async () => {
            const { rawToken } = await createMcpToken(`${label}-user`, "emulator 2026", org)
            const d = await message(await authoring(post("/api/mcp", rawToken, "server/discover", {}, host)))
            expect(d.result?.supportedVersions).toEqual([V])
            const list = await message(await authoring(post("/api/mcp", rawToken, "tools/list", {}, host)))
            expect(list.result?.ttlMs).toBe(300_000)
            expect(list.result?.cacheScope).toBe("private")
            const call = await message(await authoring(post("/api/mcp", rawToken, "tools/call", { name: "list_setlists", arguments: {} }, host)))
            expect(call.result?.resultType).toBe("complete")
            const names = (body(call.result) as Array<{ name: string }>).map((s) => s.name)
            expect(names).toEqual([org === "crc" ? "CRC Shabbat" : "BL Gig"])
            // a header/body mismatch is refused before anything runs
            const bad = await authoring(post("/api/mcp", rawToken, "tools/call", { name: "list_setlists", arguments: {} }, host, { "mcp-name": "create_setlist" }))
            expect(bad.status).toBe(400)
            expect((await message(bad)).error?.code).toBe(-32020)
        })
    }

    it("authoring: no bearer, and an unknown bearer, are 401 with the challenge", async () => {
        for (const token of [null, "crl_live_not_a_real_token"]) {
            const res = await authoring(post("/api/mcp", token, "server/discover"))
            expect(res.status).toBe(401)
            expect(res.headers.get("www-authenticate")).toContain("resource_metadata=")
        }
    })

    it("authoring: a real crl_read_ row gets three tools and its write is refused; nothing is written", async () => {
        const raw = "crl_read_transport_2026_probe_0001"
        await db().collection("mcpTokens").doc("reader-2026").set({
            tokenHash: hashToken(raw),
            uid: "reader-owner",
            orgId: "crc",
            kind: "setlist_reader",
            allowedTools: ["list_setlists", "get_setlist", "get_congregation_context"],
            label: "emulator 2026",
            createdAt: FieldValue.serverTimestamp(),
        })
        const list = await message(await authoring(post("/api/mcp", raw, "tools/list")))
        expect((list.result?.tools as Array<{ name: string }>).map((t) => t.name).sort()).toEqual(["get_congregation_context", "get_setlist", "list_setlists"])
        const write = await message(await authoring(post("/api/mcp", raw, "tools/call", { name: "create_setlist", arguments: { name: "Sneaky", date: "2026-12-04" } })))
        expect(write.result?.resultType).toBe("complete")
        expect((body(write.result) as { error: { machine_code: string } }).error.machine_code).toBe("forbidden_scope")
        expect((await db().collection("setlists").get()).size).toBe(2)
    })

    it("ops: a real CRC bearer is served the ops list on the 2026 wire", async () => {
        const { rawToken } = await createMcpToken("crc-user", "emulator 2026", "crc")
        const d = await message(await ops(post("/api/ops/mcp", rawToken, "server/discover")))
        expect(d.result?.supportedVersions).toEqual([V])
        const list = await message(await ops(post("/api/ops/mcp", rawToken, "tools/list")))
        const names = (list.result?.tools as Array<{ name: string }>).map((t) => t.name)
        expect(names).toContain("mint_admin_bearer")
        expect(names).not.toContain("list_setlists")
        expect((await ops(post("/api/ops/mcp", null, "tools/list"))).status).toBe(401)
    })

    it("platform: a real platform token of the owner is served; a tenant token is 403; a non-owner's platform token is 403", async () => {
        const { rawToken } = await createPlatformToken("plat-owner", "emulator 2026")
        const d = await message(await platform(post("/api/platform/mcp", rawToken, "server/discover")))
        expect(d.result?.supportedVersions).toEqual([V])
        const call = await message(await platform(post("/api/platform/mcp", rawToken, "tools/call", { name: "list_tenants", arguments: {} })))
        expect(call.result?.resultType).toBe("complete")
        expect(call.result?.isError).not.toBe(true)
        const tenant = await createMcpToken("crc-user", "emulator 2026", "crc")
        expect((await platform(post("/api/platform/mcp", tenant.rawToken, "server/discover"))).status).toBe(403)
        const stranger = await createPlatformToken("not-the-owner", "emulator 2026")
        expect((await platform(post("/api/platform/mcp", stranger.rawToken, "server/discover"))).status).toBe(403)
    })
})
