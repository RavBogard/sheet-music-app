// @vitest-environment node
/**
 * POST /api/mcp/oauth/register: rate limit, caps on redirect_uris and
 * client_name, and the advertised grant types. registerClient runs for real
 * over a stub Firestore.
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

vi.mock("@/lib/logger", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
const db = vi.hoisted(() => ({ writes: [] as Array<Record<string, unknown>> }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => ({
        collection: () => ({
            doc: () => ({
                set: async (v: Record<string, unknown>) => {
                    db.writes.push(v)
                },
            }),
        }),
    })),
}))
const rl = vi.hoisted(() => ({ limited: null as Response | null }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => rl.limited) }))

import { POST } from "@/app/api/mcp/oauth/register/route"

function reg(body: unknown): NextRequest {
    return new NextRequest("https://www.centralreform.live/api/mcp/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json", "x-org-id": "crc" },
        body: JSON.stringify(body),
    })
}

beforeEach(() => {
    db.writes = []
    rl.limited = null
})

describe("POST /register", () => {
    it("registers a public client and advertises authorization_code and refresh_token", async () => {
        const res = await POST(reg({ redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], client_name: "Claude" }))
        expect(res.status).toBe(201)
        const body = await res.json()
        expect(body.client_id).toMatch(/^crl_client_/)
        expect(body.grant_types).toEqual(["authorization_code", "refresh_token"])
        expect(body.token_endpoint_auth_method).toBe("none")
    })

    it("accepts 5 redirect_uris and refuses 6", async () => {
        const uris = (n: number) => Array.from({ length: n }, (_, i) => `https://app.example/cb${i}`)
        expect((await POST(reg({ redirect_uris: uris(5) }))).status).toBe(201)
        const res = await POST(reg({ redirect_uris: uris(6) }))
        expect(res.status).toBe(400)
        expect((await res.json()).error).toBe("invalid_client_metadata")
        expect(db.writes).toHaveLength(1)
    })

    it("refuses an over-long redirect_uri", async () => {
        const res = await POST(reg({ redirect_uris: [`https://app.example/${"a".repeat(2100)}`] }))
        expect(res.status).toBe(400)
        expect(db.writes).toHaveLength(0)
    })

    it("caps client_name at 100 characters and drops control characters", async () => {
        const res = await POST(reg({ redirect_uris: ["https://app.example/cb"], client_name: `Cl\u0000au\u001bde${"x".repeat(200)}` }))
        const name = (await res.json()).client_name as string
        expect(name.length).toBe(100)
        expect(name.startsWith("Claude")).toBe(true)
        expect(db.writes[0].clientName).toBe(name)
    })

    it("is rate-limited", async () => {
        rl.limited = new Response("slow", { status: 429 })
        const res = await POST(reg({ redirect_uris: ["https://app.example/cb"] }))
        expect(res.status).toBe(429)
        expect(db.writes).toHaveLength(0)
    })
})
