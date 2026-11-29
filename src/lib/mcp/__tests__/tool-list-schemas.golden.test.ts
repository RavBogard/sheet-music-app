// @vitest-environment node
/**
 * GOLDEN — every tool entry `tools/list` advertises, byte for byte, on each
 * server: authoring as crc, authoring as brotherslazaroff, ops, platform.
 *
 * p6-tool-lists.golden.test.ts pins only the NAMES. This pins the whole entry
 * (title, description, inputSchema, annotations, _meta) as one sha256 per
 * tool, plus a hash of the whole list in wire order, so a change to how tools
 * are registered (input validation moving into the registration wrapper, an
 * SDK swap) cannot alter what a client is told without this failing and
 * naming the tool.
 *
 * The fixture was captured on 91be10a, before input validation moved into the
 * registration wrapper (input-validation.ts), and that change passes it
 * unchanged.
 *
 * Regenerate (only when a tool's advertised shape is MEANT to change):
 *   TOOL_SCHEMAS_WRITE_GOLDEN=1 npx vitest run <this file>
 */
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => ({})),
    getAuth: vi.fn(() => ({ getUser: vi.fn(async () => ({ email: "golden@example.test" })) })),
    getStorage: vi.fn(),
}))
const state = vi.hoisted(() => ({ orgId: "crc" as string, kind: null as string | null }))
vi.mock("@/lib/mcp/auth", () => ({
    verifyBearer: vi.fn(async () => ({
        uid: "golden-user",
        tokenId: "tok",
        parentTokenId: null,
        orgId: state.orgId,
        kind: state.kind,
        allowedTools: null,
    })),
}))
vi.mock("@/lib/org/claims", () => ({ readOwners: vi.fn(async () => ["golden-user"]) }))
vi.mock("@/lib/org/access", () => ({ listTenantMembers: vi.fn(async () => []) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

import { buildMcpHandler } from "@/lib/mcp/build-handler"
import { buildPlatformMcpHandler } from "@/lib/mcp/platform/handler"
import { listTools } from "./helpers/mcp-rpc"

const GOLDEN = path.join(__dirname, "fixtures", "tool-list-schemas.json")

type Surface = { list: string; tools: Record<string, string> }

function sha(s: string): string {
    return createHash("sha256").update(s).digest("hex")
}

function summarise(tools: unknown[]): Surface {
    const per: Record<string, string> = {}
    for (const t of tools) per[(t as { name: string }).name] = sha(JSON.stringify(t))
    return { list: sha(JSON.stringify(tools)), tools: per }
}

async function capture(): Promise<Record<string, Surface>> {
    const authoring = buildMcpHandler("authoring", "/api")
    const ops = buildMcpHandler("ops", "/api/ops")
    const platform = buildPlatformMcpHandler("/api/platform")

    state.kind = null
    state.orgId = "crc"
    const crc = await listTools(authoring, { orgHeader: "crc" })
    state.orgId = "brotherslazaroff"
    const bl = await listTools(authoring, { host: "www.brotherslazaroff.live", orgHeader: "brotherslazaroff" })
    state.orgId = "crc"
    const opsList = await listTools(ops, { orgHeader: "crc", path: "/api/ops/mcp" })
    state.kind = "platform"
    const plat = await listTools(platform, { path: "/api/platform/mcp", token: "crl_plat_golden" })
    state.kind = null
    return {
        "authoring:crc": summarise(crc),
        "authoring:brotherslazaroff": summarise(bl),
        ops: summarise(opsList),
        platform: summarise(plat),
    }
}

describe("golden: tools/list entries, byte for byte", () => {
    it("every advertised tool entry on every server matches the captured hash", async () => {
        const now = await capture()
        if (process.env.TOOL_SCHEMAS_WRITE_GOLDEN === "1") {
            fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + "\n")
        }
        const golden = JSON.parse(fs.readFileSync(GOLDEN, "utf8")) as Record<string, Surface>

        // Not vacuous: every surface listed a real number of tools.
        expect(Object.keys(now["authoring:crc"].tools).length).toBeGreaterThan(100)
        expect(Object.keys(now.ops.tools).length).toBeGreaterThan(40)
        expect(Object.keys(now.platform.tools).length).toBe(17)

        for (const surface of Object.keys(golden)) {
            const was = golden[surface]
            const is = now[surface]
            expect(Object.keys(is.tools).sort(), `${surface} tool names`).toEqual(Object.keys(was.tools).sort())
            const changed = Object.keys(was.tools).filter((n) => was.tools[n] !== is.tools[n])
            expect(changed, `${surface}: tools whose advertised entry changed`).toEqual([])
            expect(is.list, `${surface}: whole list in wire order`).toBe(was.list)
        }
    })
})
