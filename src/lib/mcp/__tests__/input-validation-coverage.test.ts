// @vitest-environment node
/**
 * Every tool on every MCP server validates its own input (input-validation.ts).
 *
 * Since the SDK v2 swap there is no response rewrite behind it any more
 * (zod-envelope-remap.ts is retired), so a tool registered some other way,
 * on the raw server, with a schema the wrapper cannot read, or through a
 * registerTool overload it does not take, would answer a bad call with the
 * SDK's own prose instead of the validation_error envelope. This builds each
 * surface through its REAL handler and checks, for every registered tool, that
 * the wrapper took it over.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => ({})),
    getAuth: vi.fn(() => ({ getUser: vi.fn(async () => ({ email: "owner@example.test" })) })),
    getStorage: vi.fn(),
}))
vi.mock("@/lib/mcp/auth", async () => {
    const { fakeVerify } = await import("./helpers/transport-parity")
    return { verifyBearer: vi.fn(async (req: Request, opts?: { surface?: "platform" }) => fakeVerify(req, opts)) }
})
vi.mock("@/lib/org/claims", () => ({ readOwners: vi.fn(async () => ["u-plat"]) }))
vi.mock("@/lib/org/access", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/org/access")>()),
    listTenantMembers: vi.fn(async () => []),
}))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})
// Record every raw server the wrapper is applied to.
const raws = vi.hoisted(() => ({ list: [] as object[] }))
vi.mock("@/lib/mcp/input-validation", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/mcp/input-validation")>()
    return {
        ...real,
        withInputValidation: (server: Parameters<typeof real.withInputValidation>[0]) => {
            raws.list.push(server)
            return real.withInputValidation(server)
        },
    }
})

import * as authoringRoute from "@/app/api/mcp/route"
import * as opsRoute from "@/app/api/ops/mcp/route"
import * as platformRoute from "@/app/api/platform/mcp/route"
import { validatesHere } from "@/lib/mcp/input-validation"
import { buildRequest, type SurfaceKey } from "./helpers/transport-parity"

type RouteFn = (req: Request) => Promise<Response>
const ROUTE: Record<SurfaceKey, RouteFn> = {
    crc: authoringRoute.POST as unknown as RouteFn,
    bl: authoringRoute.POST as unknown as RouteFn,
    ops: opsRoute.POST as unknown as RouteFn,
    platform: platformRoute.POST as unknown as RouteFn,
}
const SETUP: Record<SurfaceKey, { host: string; token: string; path: string }> = {
    crc: { host: "www.centralreform.live", token: "crl_live_crc", path: "/api/mcp" },
    bl: { host: "www.brotherslazaroff.live", token: "crl_live_bl", path: "/api/mcp" },
    ops: { host: "www.centralreform.live", token: "crl_live_crc", path: "/api/ops/mcp" },
    platform: { host: "www.centralreform.live", token: "crl_plat_owner", path: "/api/platform/mcp" },
}

describe("input validation covers every registered tool", () => {
    for (const s of Object.keys(SETUP) as SurfaceKey[]) {
        it(`${s}: every tool the server registers is validated by the wrapper`, async () => {
            raws.list = []
            const res = await ROUTE[s](buildRequest({ id: "x", surface: s, ...SETUP[s], body: { jsonrpc: "2.0", id: 1, method: "tools/list" } }))
            expect(res.status).toBe(200)
            expect(raws.list).toHaveLength(1)
            const raw = raws.list[0]
            const names = Object.keys((raw as { _registeredTools: Record<string, unknown> })._registeredTools)
            expect(names.length).toBeGreaterThan(s === "platform" ? 10 : 40)
            expect(names.filter((n) => !validatesHere(raw, n))).toEqual([])
        })
    }
})
