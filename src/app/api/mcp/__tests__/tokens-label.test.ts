// @vitest-environment node
/**
 * POST /api/mcp/tokens refuses a label starting "Claude OAuth" (any case, any
 * separator): that label is how pre-expiry OAuth tokens are recognised, and
 * those are refused after their cutoff. The handler's own schema is applied by
 * a wrapper stand-in that validates exactly as createApiHandler does (400 on a
 * failed safeParse).
 */
import { beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import type { ZodTypeAny } from "zod"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
const minted = vi.hoisted(() => ({ labels: [] as string[] }))
vi.mock("@/lib/mcp/tokens", () => ({
    createMcpToken: vi.fn(async (_uid: string, label: string) => {
        minted.labels.push(label)
        return { id: "t", rawToken: "crl_live_x" }
    }),
    listMcpTokens: vi.fn(async () => []),
}))
vi.mock("@/lib/org/membership-server", () => ({ resolveMintOrg: vi.fn(async (_u: string, orgId: string) => ({ ok: true, orgId })) }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }))
vi.mock("@/lib/api-wrapper", () => ({
    createApiHandler:
        (fn: (ctx: unknown) => Promise<Response>, opts?: { schema?: ZodTypeAny }) =>
        async (req: NextRequest) => {
            const raw = await req.json()
            const v = opts?.schema ? opts.schema.safeParse(raw) : { success: true as const, data: raw }
            if (!v.success) return Response.json({ error: "validation" }, { status: 400 })
            return fn({ req, auth: { uid: "u1" }, body: v.data, params: {} })
        },
}))

import { POST } from "@/app/api/mcp/tokens/route"

function create(label: string): Promise<Response> {
    const req = new NextRequest("https://www.centralreform.live/api/mcp/tokens", {
        method: "POST",
        headers: { "content-type": "application/json", "x-org-id": "crc" },
        body: JSON.stringify({ label }),
    })
    return (POST as unknown as (r: NextRequest) => Promise<Response>)(req)
}

beforeEach(() => {
    minted.labels = []
})

describe("POST /api/mcp/tokens label", () => {
    it.each(["Claude OAuth — Claude", "claude oauth", "  CLAUDE-OAuth laptop", "Claude_OAuth"])("refuses %s", async (label) => {
        expect((await create(label)).status).toBe(400)
        expect(minted.labels).toHaveLength(0)
    })

    it("accepts an ordinary label", async () => {
        expect((await create("Claude Desktop")).status).toBe(200)
        expect(minted.labels).toEqual(["Claude Desktop"])
    })
})
