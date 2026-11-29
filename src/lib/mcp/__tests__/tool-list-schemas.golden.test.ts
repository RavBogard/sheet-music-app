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
 * The hash fixture (tool-list-schemas.json) was first captured on 91be10a,
 * before input validation moved into the registration wrapper
 * (input-validation.ts), which passed it unchanged. It was re-captured once,
 * on the SDK v2 transport swap (2026-11), whose ONLY changes to any entry are
 * the two in ALLOWED_ENTRY_DIFFS below, shown leaf by leaf against the v1
 * record by the second test.
 *
 * fixtures/tool-list-entries.json records the same entries field by field
 * (every leaf as a path, short values verbatim, long strings hashed; entries
 * shared between surfaces stored once), as they were on the SDK v1 stack
 * (commit 6821314), so a change can be stated exactly: which tools, which
 * fields, from what to what. The comparison allows only the per-field
 * differences listed in ALLOWED_ENTRY_DIFFS, each justified there.
 *
 * Re-captured (both files, with TOOL_SCHEMAS_WRITE_GOLDEN=entries) when
 * notify_band, delete_setlist, delete_chart, delete_template and delete_contact
 * became confirmed two-step calls: on both authoring surfaces those five tools
 * gained the optional `confirmToken` property and a new description, and
 * preview_notify_band a new description; nothing else changed on any surface.
 * The entries record is therefore the SDK v2 stack from that commit on, and the
 * two ALLOWED_ENTRY_DIFFS below are kept as the record of the v1 -> v2 swap.
 *
 * Regenerate the hashes (only when a tool's advertised shape is MEANT to change):
 *   TOOL_SCHEMAS_WRITE_GOLDEN=1 npx vitest run <this file>
 * and the field-by-field record too (it then becomes the new baseline):
 *   TOOL_SCHEMAS_WRITE_GOLDEN=entries npx vitest run <this file>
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
import { leaves } from "./helpers/transport-parity"

const GOLDEN = path.join(__dirname, "fixtures", "tool-list-schemas.json")
const ENTRIES = path.join(__dirname, "fixtures", "tool-list-entries.json")

/** Per-field record: `entries` keyed by entry sha (stored once), and each surface's list in wire order. */
type EntryRecord = { entries: Record<string, Record<string, unknown>>; surfaces: Record<string, Array<{ name: string; sha: string }>> }

/**
 * A leaf difference from the v1 record that the current stack is allowed to
 * have, for every tool on every surface. `path` is the leaf path; `from`/`to`
 * are the values (undefined = absent). Nothing else may differ.
 */
const ALLOWED_ENTRY_DIFFS: Array<{ path: string; from: unknown; to: unknown; why: string }> = [
    {
        path: "inputSchema/$schema",
        from: "http://json-schema.org/draft-07/schema#",
        to: "https://json-schema.org/draft/2020-12/schema",
        why:
            "SDK v2 converts every input schema with target draft-2020-12 (the dialect MCP 2026-07-28 defaults to); " +
            "v1 used draft-07. The same zod schema, the same properties, required list and constraints: only the " +
            "declared dialect URI changes, and every keyword our schemas use means the same in both drafts.",
    },
    {
        path: "execution/taskSupport",
        from: "forbidden",
        to: undefined,
        why:
            "SDK v1 stamped `execution: { taskSupport: \"forbidden\" }` on every tool for the 2025-11-25 experimental " +
            "tasks layer, which SDK v2 removed. Absent means the same thing to a client: the tool does not run as a task.",
    },
]

type LeafDiff = { tool: string; path: string; from: unknown; to: unknown }

function diffLeaves(tool: string, was: Record<string, unknown>, is: Record<string, unknown>): LeafDiff[] {
    const out: LeafDiff[] = []
    for (const p of new Set([...Object.keys(was), ...Object.keys(is)])) {
        if (JSON.stringify(was[p]) !== JSON.stringify(is[p])) out.push({ tool, path: p, from: was[p], to: is[p] })
    }
    return out
}

function isAllowed(d: LeafDiff): boolean {
    return ALLOWED_ENTRY_DIFFS.some(
        (a) => a.path === d.path && JSON.stringify(a.from) === JSON.stringify(d.from) && JSON.stringify(a.to) === JSON.stringify(d.to),
    )
}

const lists: Record<string, unknown[]> = {}

function entryRecord(): EntryRecord {
    const rec: EntryRecord = { entries: {}, surfaces: {} }
    for (const [surface, tools] of Object.entries(lists)) {
        rec.surfaces[surface] = tools.map((t) => {
            const h = sha(JSON.stringify(t))
            rec.entries[h] ??= leaves(t)
            return { name: (t as { name: string }).name, sha: h }
        })
    }
    return rec
}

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
    Object.assign(lists, { "authoring:crc": crc, "authoring:brotherslazaroff": bl, ops: opsList, platform: plat })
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
        const write = process.env.TOOL_SCHEMAS_WRITE_GOLDEN
        if (write === "1" || write === "entries") fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 2) + "\n")
        if (write === "entries") fs.writeFileSync(ENTRIES, JSON.stringify(entryRecord(), null, 1) + "\n")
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

describe("golden: tools/list entries, field by field", () => {
    it("every leaf of every advertised entry matches, except the allowed per-field differences", async () => {
        await capture()
        const was = JSON.parse(fs.readFileSync(ENTRIES, "utf8")) as EntryRecord
        const is = entryRecord()
        expect(Object.keys(is.surfaces).sort()).toEqual(Object.keys(was.surfaces).sort())
        const unexpected: LeafDiff[] = []
        for (const surface of Object.keys(was.surfaces)) {
            expect(
                is.surfaces[surface].map((t) => t.name),
                `${surface} names in wire order`,
            ).toEqual(was.surfaces[surface].map((t) => t.name))
            was.surfaces[surface].forEach((w, i) => {
                const n = is.surfaces[surface][i]
                for (const d of diffLeaves(`${surface}/${w.name}`, was.entries[w.sha], is.entries[n.sha])) {
                    if (!isAllowed(d)) unexpected.push(d)
                }
            })
        }
        expect(unexpected).toEqual([])
    })
})
