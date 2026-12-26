// @vitest-environment node
/**
 * A band's MCP tool list: the congregation-only tools are gone, and no
 * description, parameter or choice it is shown is about a congregation's
 * services. CRC's list is pinned byte for byte by tool-list-schemas.golden.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({ initAdmin: vi.fn(() => false), getFirestore: vi.fn(() => ({})), getAuth: vi.fn(), getStorage: vi.fn() }))
const state = vi.hoisted(() => ({ orgId: "crc" as string }))
vi.mock("@/lib/mcp/auth", () => ({
    verifyBearer: vi.fn(async () => ({ uid: "u", tokenId: "t", parentTokenId: null, orgId: state.orgId, kind: null, allowedTools: null })),
}))
vi.mock("@/lib/org/access", () => ({ listTenantMembers: vi.fn(async () => []) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

import { BAND_PARAM_TEXT, BAND_TOOL_TEXT } from "@/lib/mcp/band-tool-text"
import { buildMcpHandler } from "@/lib/mcp/build-handler"
import { BAND_DROPPED_TOOLS, droppedToolsFor } from "@/lib/mcp/tenant-tools"
import { codeOrgConfig } from "@/lib/org/config-code"
import { callToolMessage, listTools } from "./helpers/mcp-rpc"

const handler = buildMcpHandler("authoring", "/api")
async function toolsOf(orgId: string) {
    state.orgId = orgId
    return listTools(handler, { orgHeader: orgId })
}

/** Every string under a JSON value, with its path. */
function strings(node: unknown, path = ""): Array<[string, string]> {
    if (typeof node === "string") return [[path, node]]
    if (!node || typeof node !== "object") return []
    return Object.entries(node).flatMap(([k, v]) => strings(v, `${path}/${k}`))
}

const CONGREGATION_WORDS =
    /shabbat|liturg|prayer|rabbi|hebrew|jewish|\bCRC\b|synagogue|parsha|holiday|torah|mitzvah|siddur|daniel|randy|shireinu|\bnava\b|cantor|pastoral|congregant|\bhonors\b|\bservices?\b(?! account)/i

describe("a band's tool list", () => {
    it("drops the congregation-only tools for the band, with or without a loaded config, and none for crc", () => {
        const bl = codeOrgConfig("brotherslazaroff")
        for (const config of [bl, null]) {
            const dropped = droppedToolsFor("brotherslazaroff", config)
            for (const t of BAND_DROPPED_TOOLS) expect(dropped.has(t), t).toBe(true)
            for (const t of ["draft_service", "create_setlist_from_draft", "set_standing_choice", "generate_gig_packet"]) expect(dropped.has(t), t).toBe(false)
        }
        const crc = droppedToolsFor("crc", codeOrgConfig("crc"))
        for (const t of BAND_DROPPED_TOOLS) expect(crc.has(t), t).toBe(false)
    })

    it("shows no congregation wording, and names no dropped tool", async () => {
        const tools = await toolsOf("brotherslazaroff")
        const found: string[] = []
        for (const { name, ...rest } of tools as Array<{ name: string; description?: string; inputSchema?: unknown }>) {
            expect(BAND_DROPPED_TOOLS).not.toContain(name)
            for (const [path, text] of strings({ description: rest.description, inputSchema: rest.inputSchema })) {
                if (CONGREGATION_WORDS.test(text) || BAND_DROPPED_TOOLS.some((t) => text.includes(t))) found.push(`${name}${path}: ${text.slice(0, 120)}`)
            }
        }
        expect(found).toEqual([])
    })

    it("every replacement still matches a registration (read from crc's untouched list)", async () => {
        const crc = await toolsOf("crc")
        const byName = new Map(crc.map((t) => [t.name, t as { description?: string }]))
        for (const [name, rule] of Object.entries(BAND_TOOL_TEXT)) {
            expect(byName.has(name), name).toBe(true)
            if (typeof rule === "string") continue
            for (const [find] of rule) expect(byName.get(name)!.description, `${name}: ${find}`).toContain(find)
        }
        const params = crc.flatMap((t) => strings((t as { inputSchema?: unknown }).inputSchema)).map(([, text]) => text)
        for (const [start] of BAND_PARAM_TEXT) expect(params.some((p) => p.startsWith(start)), start).toBe(true)
    })

    it("changes only what is advertised: a call is still checked against the tool's own schema", async () => {
        state.orgId = "brotherslazaroff"
        const bad = await callToolMessage(handler, "draft_service", { date: 5 }, { orgHeader: "brotherslazaroff" })
        expect(JSON.stringify(bad)).toContain("validation_error")
        // A row type the list no longer offers is still a valid value for an existing row.
        const ok = await callToolMessage(handler, "update_track", { setlistId: "s", trackId: "t", patch: { type: "prayer" } }, { orgHeader: "brotherslazaroff" })
        expect(JSON.stringify(ok)).not.toContain("validation_error")
    })
})
