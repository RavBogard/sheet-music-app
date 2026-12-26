// @vitest-environment node
/**
 * Multi-tenant phase 4: the authoring MCP server answers with the TOKEN's
 * tenant's handler — its instructions and (for tenants the feature filter
 * applies to) its tool list.
 */
import fs from "node:fs"
import path from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@/lib/logger", () => ({
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}))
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
    verifyBearer: vi.fn(async () => ({
        uid: "tenant-test-user",
        tokenId: "tok",
        parentTokenId: null,
        orgId: state.orgId,
        kind: null,
        allowedTools: null,
    })),
}))

const members = vi.hoisted(() => ({
    byOrg: {
        brotherslazaroff: [
            { uid: "d", role: "band_leader", profile: { displayName: "David Lazaroff" } },
            { uid: "a", role: "admin", profile: { displayName: "Band Admin Test" } },
            { uid: "x", role: "band_leader", profile: { displayName: "  " } },
        ],
        testshul: [{ uid: "c", role: "admin", profile: { displayName: "Cantor Test" } }],
    } as Record<string, Array<{ uid: string; role: string; profile: Record<string, unknown> }>>,
    calls: 0,
}))
vi.mock("@/lib/org/access", () => ({
    listTenantMembers: vi.fn(async (orgId: string) => {
        members.calls++
        return members.byOrg[orgId] ?? []
    }),
}))

vi.mock("@/lib/org/get-org-config", async () => {
    const { codeOrgConfig } = await import("@/lib/org/config-code")
    const { testshulConfig } = await import("./helpers/testshul-config")
    return {
        getOrgConfig: vi.fn(async (orgId: string) => (orgId === "testshul" ? testshulConfig() : codeOrgConfig(orgId))),
    }
})

import { buildMcpHandler } from "@/lib/mcp/build-handler"
import { listToolNames, readInitialize } from "./helpers/mcp-rpc"
import { BAND_DROPPED_TOOLS, FEATURE_TOOLS } from "@/lib/mcp/tenant-tools"
import { OPS_TOOLS } from "@/lib/mcp/surfaces"
import { createTenantDispatcher, tokenOrgOf, type TenantMcpPlan } from "@/lib/mcp/tenant-dispatch"
import { renderTenantGuide } from "@/lib/mcp/agent-guide"
import { testshulConfig } from "./helpers/testshul-config"

const P4_BEFORE = JSON.parse(
    fs.readFileSync(path.join(__dirname, "fixtures", "p4-authoring-tools-before.json"), "utf8"),
) as { crc: string[]; brotherslazaroff: string[] }
// Multi-tenant phase 5 adds the two tenant-admin collection tools to every
// tenant's authoring list (registered last, after the authored-chart tools).
const P5_ADDED = ["create_collection", "set_collection_sharing"]
// Stage maps (2026-12-06): the stageMaps tools, on for both tenants, registered last.
const STAGE_ADDED = [...FEATURE_TOOLS.stageMaps]
// Monitors from the map (2026-12-06): three mixer tools (crc only), registered last.
const MONITOR_MAP_ADDED = ["get_usual_mix", "get_desk_sync", "undo_usual_mix"]
// Service recording: the four recorder tools exist but the flag is off in code for both tenants
// (production stays off until hardware exists), so neither tenant lists them.
// Chart sources (2026-12-24): three tools for a MusicXML source beside a PDF chart, both tenants, registered last.
const SOURCE_ADDED = ["set_chart_source", "get_chart_source", "remove_chart_source"]
const BEFORE = {
    crc: [...P4_BEFORE.crc, ...P5_ADDED, ...STAGE_ADDED, ...MONITOR_MAP_ADDED, ...SOURCE_ADDED],
    brotherslazaroff: [...P4_BEFORE.brotherslazaroff, ...P5_ADDED, ...STAGE_ADDED, ...MONITOR_MAP_ADDED, ...SOURCE_ADDED],
}

const GOLDEN_CRC = fs
    .readFileSync(
        path.join(process.cwd(), "docs/planning/2026-10-12-multitenant/golden/http-before/crc/mcp_instructions.txt"),
        "utf8",
    )
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(1)
    .join("\n")
    .replace(/\n$/, "")

/**
 * CRC-specific phrases from CRC's guide that must not appear in BL's (or any
 * generated) instructions.
 */
const CRC_PHRASES = [
    "centralreform",
    "Central Reform",
    "CRC",
    "Daniel",
    "Rabbi",
    "rabbi",
    "Shabbat",
    "Friday-evening",
    "Bar Mitzvah",
    "Hashkivenu",
    "Klepper",
    "machzor",
    "booklet",
    "Kol Nidre",
    "Yizkor",
    "lectern",
    "shireishabbat",
    "shirei-tshuvah",
    "COORDINATION.md",
    "congregation",
    "service",
]

const handler = buildMcpHandler("authoring", "/api")

async function asTenant(orgId: string, host = "www.centralreform.live") {
    state.orgId = orgId
    const init = await readInitialize(handler, { host, orgHeader: orgId })
    const tools = await listToolNames(handler, { host, orgHeader: orgId })
    return { instructions: (init.instructions as string | undefined)?.replace(/\r\n/g, "\n"), tools }
}

describe("per-tenant MCP instructions", () => {
    it("crc: the captured guide, byte-for-byte", async () => {
        const { instructions } = await asTenant("crc")
        expect(instructions).toBe(GOLDEN_CRC)
    })

    it("a crc token at BL's address still acts as crc (dispatch by token, not host)", async () => {
        const { instructions, tools } = await asTenant("crc", "www.brotherslazaroff.live")
        expect(instructions).toBe(GOLDEN_CRC)
        expect(tools).toEqual(BEFORE.crc)
    })

    it("brotherslazaroff: describes Brothers Lazaroff, none of CRC's phrases", async () => {
        const { instructions } = await asTenant("brotherslazaroff", "www.brotherslazaroff.live")
        expect(instructions).toBeDefined()
        expect(instructions).toContain("Brothers Lazaroff")
        expect(instructions).toContain("a band")
        expect(instructions).toContain('called a "set"')
        expect(instructions).toContain("Band Admin Test and David Lazaroff")
        // BET-5 (TF-08): BL's guide names the draft_service tool; a tool name is not CRC wording.
        const prose = instructions!.replace(/draft_service/g, "")
        for (const phrase of CRC_PHRASES) expect(prose, phrase).not.toContain(phrase)
        expect(instructions).toContain("basedOnSetlistId")
        expect(instructions).toMatchSnapshot()
    })

    it("testshul (generated, shul): snapshot, and none of CRC's phrases but its own service types", async () => {
        const { instructions } = await asTenant("testshul", "testshul.vercel.app")
        expect(instructions).toContain("Test Shul")
        expect(instructions).toContain("Service types: Kabbalat Shabbat Test, Morning Test.")
        for (const phrase of ["centralreform", "Central Reform", "CRC", "Daniel", "Rabbi", "Hashkivenu", "machzor"]) {
            expect(instructions, phrase).not.toContain(phrase)
        }
        expect(instructions).toMatchSnapshot()
    })
})

describe("per-tenant MCP tool lists", () => {
    it("crc lists exactly today's tools; BL loses only its switched-off features' tools (phase 6) and the congregation-only ones", async () => {
        expect((await asTenant("crc")).tools).toEqual(BEFORE.crc)
        const blOff = new Set([...FEATURE_TOOLS.mixer, ...FEATURE_TOOLS.driveInbox, ...BAND_DROPPED_TOOLS])
        expect((await asTenant("brotherslazaroff", "www.brotherslazaroff.live")).tools).toEqual(
            BEFORE.brotherslazaroff.filter((t) => !blOff.has(t)),
        )
    })

    it("testshul with mixer and notifyBand off lacks those tools, keeps the rest", async () => {
        const { tools } = await asTenant("testshul", "testshul.vercel.app")
        for (const t of [...FEATURE_TOOLS.mixer, ...FEATURE_TOOLS.notifyBand]) expect(tools).not.toContain(t)
        // driveInbox is on for testshul
        for (const t of FEATURE_TOOLS.driveInbox) expect(tools).toContain(t)
        // stageMaps is off by default (testshul's config leaves it unset).
        for (const t of FEATURE_TOOLS.stageMaps) expect(tools).not.toContain(t)
        // serviceRecordings too (unset, so off): the recorder tools are not listed.
        for (const t of FEATURE_TOOLS.serviceRecordings) expect(tools).not.toContain(t)
        const removed = new Set([...FEATURE_TOOLS.mixer, ...FEATURE_TOOLS.notifyBand, ...FEATURE_TOOLS.stageMaps, ...FEATURE_TOOLS.serviceRecordings])
        expect(tools).toEqual(BEFORE.crc.filter((t) => !removed.has(t)))
    })

    it("phase 6: the filter applies to BL with no switch; BL keeps notify_band (notifyBand on)", async () => {
        const { tools } = await asTenant("brotherslazaroff", "www.brotherslazaroff.live")
        for (const t of [...FEATURE_TOOLS.mixer, ...FEATURE_TOOLS.driveInbox]) expect(tools).not.toContain(t)
        for (const t of FEATURE_TOOLS.notifyBand) expect(tools).toContain(t)
    })

    it("every feature-mapped tool exists on a surface (no stale names)", () => {
        for (const names of Object.values(FEATURE_TOOLS)) {
            for (const t of names) expect(BEFORE.crc.includes(t) || FEATURE_TOOLS.serviceRecordings.includes(t) || OPS_TOOLS.has(t), t).toBe(true)
        }
    })
})

describe("tenant dispatcher cache", () => {
    function fakePlan(orgId: string, key = `${orgId}:k`): TenantMcpPlan {
        return { orgId, instructions: `guide for ${orgId}`, dropTools: new Set(), key }
    }
    /** The verified AuthInfo build-handler.ts passes beside the Request (none when orgId is undefined). */
    function authed(orgId?: string): { authInfo: { extra: Record<string, unknown> } } | undefined {
        return orgId === undefined ? undefined : { authInfo: { extra: { uid: "u", orgId } } }
    }
    const req = () => new Request("http://localhost/api/mcp", { method: "POST" })

    beforeEach(() => {
        members.calls = 0
    })

    it("builds one handler per tenant key and reuses it", async () => {
        const build = vi.fn((p: TenantMcpPlan) => async () => new Response(p.orgId))
        const d = createTenantDispatcher(build, { plan: async (o) => fakePlan(o) })
        expect(await (await d(req(), authed("crc"))).text()).toBe("crc")
        expect(await (await d(req(), authed("crc"))).text()).toBe("crc")
        expect(await (await d(req(), authed("brotherslazaroff"))).text()).toBe("brotherslazaroff")
        expect(build).toHaveBeenCalledTimes(2)
        expect(d.cacheSize()).toBe(2)
    })

    it("a changed config (new key) builds a fresh handler", async () => {
        let version = 1
        const build = vi.fn((p: TenantMcpPlan) => async () => new Response(p.key))
        const d = createTenantDispatcher(build, { plan: async (o) => fakePlan(o, `${o}:v${version}`) })
        expect(await (await d(req(), authed("testshul"))).text()).toBe("testshul:v1")
        version = 2
        expect(await (await d(req(), authed("testshul"))).text()).toBe("testshul:v2")
        expect(build).toHaveBeenCalledTimes(2)
    })

    it("is LRU-bounded", async () => {
        const build = vi.fn((p: TenantMcpPlan) => async () => new Response(p.orgId))
        const d = createTenantDispatcher(build, { plan: async (o) => fakePlan(o), max: 2 })
        await d(req(), authed("a1"))
        await d(req(), authed("a2"))
        await d(req(), authed("a1")) // a1 most recent
        await d(req(), authed("a3")) // evicts a2
        expect(d.cacheSize()).toBe(2)
        await d(req(), authed("a1"))
        expect(build).toHaveBeenCalledTimes(3)
        await d(req(), authed("a2"))
        expect(build).toHaveBeenCalledTimes(4)
    })

    it("a VERIFIED request without a token tenant is crc (the legacy rule); no verified caller is refused, never crc", async () => {
        expect(tokenOrgOf(authed(""))).toBe("crc")
        expect(tokenOrgOf(authed("brotherslazaroff"))).toBe("brotherslazaroff")
        // Fail closed (follow-up item 1): no AuthInfo, or one without a uid.
        expect(tokenOrgOf(authed())).toBeNull()
        expect(tokenOrgOf({ authInfo: { extra: { orgId: "crc" } } })).toBeNull()
        const build = vi.fn((p: TenantMcpPlan) => async () => new Response(p.orgId))
        const d = createTenantDispatcher(build, { plan: async (o) => fakePlan(o) })
        const res = await d(req(), authed())
        expect(res.status).toBe(401)
        expect(build).not.toHaveBeenCalled()
    })

    it("the real handler reads tenant authors once per TTL, never for crc", async () => {
        await asTenant("crc")
        expect(members.calls).toBe(0)
    })
})

describe("renderTenantGuide", () => {
    it("adds the tenant's own text between the facts and the core", () => {
        const cfg = { ...testshulConfig(), agentGuide: "Our cantor picks the opening song." }
        const out = renderTenantGuide({ config: cfg, authors: [] })
        const own = out.indexOf("Our cantor picks the opening song.")
        expect(own).toBeGreaterThan(out.indexOf("## About Test Shul"))
        expect(own).toBeLessThan(out.indexOf("## How to work here"))
        expect(out).not.toContain("People who build")
    })
})
