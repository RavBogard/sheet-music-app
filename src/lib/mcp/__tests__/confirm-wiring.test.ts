// @vitest-environment node
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"

/**
 * The five confirmed tools are wired to the confirmation gate: each MCP
 * handler hands (verified uid, its arguments, verified tenant) to its
 * confirmed* function and to nothing else, and each advertises an optional
 * confirmToken. The gate itself is exercised against Firestore in
 * confirm-actions.emulator.test.ts.
 */

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/firebase-admin", () => ({
    initAdmin: vi.fn(() => true),
    getFirestore: vi.fn(() => {
        throw new Error("a confirmed tool must not reach Firestore past the gate in this test")
    }),
    getAuth: vi.fn(),
    getStorage: vi.fn(),
}))

const gate = vi.hoisted(() => ({
    confirmedNotifyBand: vi.fn(async () => ({ ok: true, which: "notify_band" })),
    confirmedDeleteSetlist: vi.fn(async () => ({ ok: true, which: "delete_setlist" })),
    confirmedDeleteChart: vi.fn(async () => ({ ok: true, which: "delete_chart" })),
    confirmedDeleteTemplate: vi.fn(async () => ({ ok: true, which: "delete_template" })),
    confirmedDeleteContact: vi.fn(async () => ({ ok: true, which: "delete_contact" })),
}))
vi.mock("@/lib/mcp/tools/confirm-actions", () => gate)

import { registerWriteTools, registerChartUploadTools } from "@/lib/mcp/tools"
import type { McpServer } from "@/lib/mcp/sdk"

type Registered = { config: { inputSchema?: Record<string, z.ZodTypeAny>; description?: string }; handler: (args: unknown, ctx: unknown) => Promise<{ content: Array<{ text: string }> }> }

function captureServer(): { server: McpServer; tools: Map<string, Registered> } {
    const tools = new Map<string, Registered>()
    const server = new Proxy({} as Record<string, unknown>, {
        get(_t, prop) {
            if (prop === "registerTool") {
                return (name: string, config: Registered["config"], handler: Registered["handler"]) => {
                    tools.set(name, { config, handler })
                }
            }
            return () => undefined
        },
    }) as unknown as McpServer
    return { server, tools }
}

const CASES = [
    { tool: "notify_band", fn: "confirmedNotifyBand", args: { setlistId: "s-1", recipients: [{ uid: "m-1" }] } },
    { tool: "delete_setlist", fn: "confirmedDeleteSetlist", args: { id: "s-1", lastSeenVersion: 3 } },
    { tool: "delete_chart", fn: "confirmedDeleteChart", args: { fileId: "upload-1" } },
    { tool: "delete_template", fn: "confirmedDeleteTemplate", args: { templateId: "t-1" } },
    { tool: "delete_contact", fn: "confirmedDeleteContact", args: { id: "c-1" } },
] as const

describe("confirmed tools are wired to the gate", () => {
    const { server, tools } = captureServer()
    registerWriteTools(server)
    registerChartUploadTools(server)

    it.each(CASES)("$tool: the handler calls $fn with the verified uid, the arguments and the verified tenant", async (c) => {
        const t = tools.get(c.tool)
        expect(t, `${c.tool} registered`).toBeDefined()
        const args = { ...c.args, confirmToken: "c1.example" }
        const ctx = { http: { authInfo: { extra: { uid: "u-bl-leader", orgId: "brotherslazaroff" } } } }
        const out = await t!.handler(args, ctx)
        const spy = gate[c.fn]
        expect(spy).toHaveBeenCalledTimes(1)
        expect(spy).toHaveBeenCalledWith("u-bl-leader", args, "brotherslazaroff")
        expect(JSON.parse(out.content[0].text)).toEqual({ ok: true, which: c.tool })
        for (const other of CASES) if (other.fn !== c.fn) expect(gate[other.fn]).not.toHaveBeenCalled()
        spy.mockClear()
    })

    it.each(CASES)("$tool: advertises an optional confirmToken and says the first call only previews", (c) => {
        const t = tools.get(c.tool)!
        const schema = t.config.inputSchema?.confirmToken
        expect(schema, "confirmToken in inputSchema").toBeDefined()
        expect(schema!.safeParse(undefined).success).toBe(true)
        expect(schema!.safeParse("").success).toBe(false)
        expect(t.config.description).toContain("TWO STEPS, enforced by the server")
        expect(t.config.description).toContain("confirmToken")
    })

    it("an unauthenticated call never reaches the gate", async () => {
        await expect(tools.get("delete_setlist")!.handler({ id: "s-1" }, { http: {} })).rejects.toThrow(
            "Unauthenticated MCP request",
        )
        expect(gate.confirmedDeleteSetlist).not.toHaveBeenCalled()
    })
})
