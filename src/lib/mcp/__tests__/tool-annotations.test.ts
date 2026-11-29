// @vitest-environment node
/**
 * Every registered MCP tool carries annotations from the one table in
 * tool-annotations.ts, and they reach the client in tools/list.
 *
 *   - a registered tool with no row fails; a row naming no tool fails;
 *   - readOnlyHint agrees with tool-access.ts: a tool on the hand-kept WRITE
 *     list is never marked read-only, and a READ tool always is;
 *   - every row has a non-empty title and states readOnlyHint, and every
 *     writer states destructiveHint;
 *   - end to end: tools/list on the authoring server (CRC and Brothers
 *     Lazaroff) and on ops returns the annotations, with BL's titles in BL's
 *     own word for a setlist.
 */
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => false),
    getFirestore: vi.fn(() => {
        throw new Error("no Firestore here")
    }),
    getAuth: vi.fn(),
    getStorage: vi.fn(),
}))
const state = vi.hoisted(() => ({ orgId: "crc" as string }))
vi.mock("@/lib/mcp/auth", () => ({
    verifyBearer: vi.fn(async () => ({ uid: "ann-user", tokenId: "tok", parentTokenId: null, orgId: state.orgId, kind: null, allowedTools: null })),
}))
vi.mock("@/lib/org/access", () => ({ listTenantMembers: vi.fn(async () => []) }))
vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    return { getOrgConfig: vi.fn(async (orgId: string) => codeOrgConfig(orgId)) }
})

import * as Tools from "../tools"
import { registerPlatformTools } from "../platform/tools"
import { READ_TOOLS, WRITE_TOOLS } from "../tool-access"
import { TOOL_ANNOTATIONS, titleWordsFor, withAnnotations } from "../tool-annotations"
import { buildMcpHandler } from "../build-handler"
import { listTools, type ListedTool } from "./helpers/mcp-rpc"

type Registered = { name: string; config: Record<string, unknown> }

/** Every registration on all three surfaces, through withAnnotations. */
function captureAll(): Registered[] {
    const out: Registered[] = []
    const raw = {
        registerTool(name: string, config: Record<string, unknown>) {
            out.push({ name, config })
        },
        registerResource() {},
        registerPrompt() {},
    }
    const server = withAnnotations(raw as never) as never
    for (const [k, fn] of Object.entries(Tools)) {
        if (k.startsWith("register") && typeof fn === "function") (fn as (s: unknown) => void)(server)
    }
    registerPlatformTools(server)
    return out
}

describe("tool annotations table", () => {
    const all = captureAll()
    const names = new Set(all.map((t) => t.name))

    it("captures the whole registry (guards against a vacuous pass)", () => {
        expect(names.size).toBeGreaterThan(180)
    })

    it("every registered tool has a row", () => {
        expect([...names].filter((n) => !TOOL_ANNOTATIONS[n])).toEqual([])
    })

    it("every row names a registered tool", () => {
        expect(Object.keys(TOOL_ANNOTATIONS).filter((n) => !names.has(n))).toEqual([])
    })

    it("no known writer is marked read-only, and every READ tool is", () => {
        for (const [name, hints] of Object.entries(TOOL_ANNOTATIONS)) {
            if (WRITE_TOOLS.has(name)) expect(hints.readOnlyHint, name).toBe(false)
            if (READ_TOOLS.has(name)) expect(hints.readOnlyHint, name).toBe(true)
        }
    })

    it("every row has a title and states its hints explicitly", () => {
        for (const [name, hints] of Object.entries(TOOL_ANNOTATIONS)) {
            expect(hints.title.trim().length, name).toBeGreaterThan(0)
            expect(hints.title, name).not.toMatch(/!/)
            expect(typeof hints.readOnlyHint, name).toBe("boolean")
            expect(typeof hints.openWorldHint, name).toBe("boolean")
            if (!hints.readOnlyHint) expect(typeof hints.destructiveHint, name).toBe("boolean")
            // A reader is never destructive or idempotent-flagged (the hints mean nothing there).
            if (hints.readOnlyHint) {
                expect(hints.destructiveHint, name).toBeUndefined()
                expect(hints.idempotentHint, name).toBeUndefined()
            }
        }
    })

    it("the sends, deletes and live mixer writes are destructive", () => {
        for (const t of [
            "notify_band",
            "assign_musician",
            "unassign_musician",
            "delete_setlist",
            "delete_chart",
            "delete_template",
            "delete_contact",
            "set_send_level",
            "set_matrix_mute",
            "recall_mix",
            "bridge_restart",
            "revoke_setlist_reader_bearer",
        ])
            expect(TOOL_ANNOTATIONS[t].destructiveHint, t).toBe(true)
    })

    it("every registration reaches the server with annotations and a title", () => {
        for (const { name, config } of all) {
            const ann = config.annotations as Record<string, unknown> | undefined
            expect(ann, name).toBeDefined()
            expect(typeof config.title === "string" && config.title.length > 0, name).toBe(true)
            expect(ann!.title, name).toBe(config.title)
            expect(ann!.readOnlyHint, name).toBe(TOOL_ANNOTATIONS[name].readOnlyHint)
        }
    })

    it("titles carry no tenant's setlist word, only the token", () => {
        for (const [name, hints] of Object.entries(TOOL_ANNOTATIONS)) expect(hints.title.replace(/\{[a-z]+\}/g, ""), name).not.toMatch(/\bsetlists?\b/i)
    })
})

describe("tools/list carries the annotations", () => {
    const authoring = buildMcpHandler("authoring", "/api")
    const ops = buildMcpHandler("ops", "/api/ops")

    function byName(tools: ListedTool[]): Map<string, ListedTool> {
        return new Map(tools.map((t) => [t.name, t]))
    }

    it("on the authoring server for CRC, every tool, with CRC's words", async () => {
        state.orgId = "crc"
        const tools = byName(await listTools(authoring, { orgHeader: "crc" }))
        expect(tools.size).toBeGreaterThan(100)
        for (const [name, t] of tools) {
            expect(t.annotations, name).toBeDefined()
            expect(t.annotations!.readOnlyHint, name).toBe(TOOL_ANNOTATIONS[name].readOnlyHint)
            expect(typeof t.title === "string" && t.title.length > 0, name).toBe(true)
        }
        expect(tools.get("delete_setlist")!.annotations).toMatchObject({ destructiveHint: true, readOnlyHint: false })
        expect(tools.get("get_setlist")!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false })
        expect(tools.get("get_setlist")!.title).toBe("Get a setlist")
    })

    it("on the authoring server for Brothers Lazaroff, titles use BL's word", async () => {
        expect(titleWordsFor("brotherslazaroff").setlist).toBe("set")
        state.orgId = "brotherslazaroff"
        const tools = byName(await listTools(authoring, { host: "www.brotherslazaroff.live", orgHeader: "brotherslazaroff" }))
        state.orgId = "crc"
        expect(tools.get("get_setlist")!.title).toBe("Get a set")
        expect(tools.get("list_setlists")!.annotations!.title).toBe("List sets")
        expect(tools.get("draft_service")!.title).toBe("Draft a show")
    })

    it("on the ops server", async () => {
        state.orgId = "crc"
        const tools = byName(await listTools(ops, { orgHeader: "crc", path: "/api/ops/mcp" }))
        expect(tools.size).toBeGreaterThan(40)
        for (const [name, t] of tools) expect(t.annotations?.readOnlyHint, name).toBe(TOOL_ANNOTATIONS[name].readOnlyHint)
        expect(tools.get("cleanup_all_test_data")!.annotations).toMatchObject({ destructiveHint: true })
    })
})
