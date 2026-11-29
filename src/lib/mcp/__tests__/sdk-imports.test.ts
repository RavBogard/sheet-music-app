// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * Source sweep: only the seam files import the MCP SDK, mcp-handler or
 * ext-apps. Everything else names the SDK's types through src/lib/mcp/sdk.ts,
 * so an SDK move touches the seams, not the tool files. Tests are exempt from
 * the seam rule.
 *
 * And nothing anywhere in src/ or scripts/ (tests included) imports SDK v1,
 * `@modelcontextprotocol/sdk`: the server runs on `@modelcontextprotocol/server`
 * 2.x since the 2026-11 transport swap. v1 is still INSTALLED, because
 * @google/genai and firebase-tools depend on it, so a stray v1 import would
 * resolve and run; this is what stops it.
 */

const ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const MCP_DIR = path.join(ROOT, "src", "lib", "mcp")
const ROUTES = ["src/app/api/mcp/route.ts", "src/app/api/ops/mcp/route.ts", "src/app/api/platform/mcp/route.ts"]
const WELL_KNOWN = ["src/app/.well-known/oauth-protected-resource/route.ts", "src/app/.well-known/oauth-authorization-server/route.ts"]

/** The seams, and what each one is for. */
const SEAMS: Record<string, string> = {
    "src/lib/mcp/sdk.ts": "the SDK's types",
    "src/lib/mcp/transport.ts": "the SDK's createMcpHandler + McpServer (the transport)",
    "src/lib/mcp/build-handler.ts": "authoring/ops bearer auth (mcp-handler withMcpAuth)",
    "src/lib/mcp/platform/handler.ts": "platform bearer auth (mcp-handler withMcpAuth)",
    "src/lib/mcp/tools/register-batch-intake.ts": "MCP Apps (ext-apps registerAppTool/registerAppResource)",
    "src/app/.well-known/oauth-protected-resource/route.ts": "RFC 9728 metadata (mcp-handler helpers)",
    "src/app/.well-known/oauth-authorization-server/route.ts": "RFC 8414 metadata CORS (mcp-handler helper)",
}

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](@modelcontextprotocol\/[^"'`]+|mcp-handler(?:\/[^"'`]*)?)["'`]/g

function stripComments(src: string): string {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .map((line) => line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1"))
        .join("\n")
}

function importsOf(src: string): string[] {
    return [...stripComments(src).matchAll(IMPORT)].map((m) => m[1])
}

function walk(dir: string): string[] {
    const out: string[] = []
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            if (ent.name === "__tests__") continue
            out.push(...walk(p))
        } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
            out.push(p)
        }
    }
    return out
}

/** Every source file under a directory, tests included. */
function walkAll(dir: string): string[] {
    const out: string[] = []
    if (!fs.existsSync(dir)) return out
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            if (ent.name === "node_modules" || ent.name === "dist") continue
            out.push(...walkAll(p))
        } else if (/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(ent.name)) {
            out.push(p)
        }
    }
    return out
}

describe("only the seam files import the MCP SDK", () => {
    const files = [...walk(MCP_DIR), ...[...ROUTES, ...WELL_KNOWN].map((r) => path.join(ROOT, r))]
    const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/")

    it("scans a real population, and every seam really imports the SDK (not vacuous)", () => {
        expect(files.length).toBeGreaterThanOrEqual(80)
        for (const seam of Object.keys(SEAMS)) {
            const f = path.join(ROOT, seam)
            expect(files, seam).toContain(f)
            expect(importsOf(fs.readFileSync(f, "utf8")).length, seam).toBeGreaterThan(0)
        }
        expect(importsOf('import type { X } from "@modelcontextprotocol/sdk/server/mcp.js"\nconst m = await import("mcp-handler")')).toEqual([
            "@modelcontextprotocol/sdk/server/mcp.js",
            "mcp-handler",
        ])
    })

    it("no other file imports it", () => {
        const offenders = files
            .filter((f) => !(rel(f) in SEAMS))
            .flatMap((f) => importsOf(fs.readFileSync(f, "utf8")).map((m) => `${rel(f)} imports ${m}`))
        expect(offenders).toEqual([])
    })
})

describe("nothing imports SDK v1", () => {
    const SELF = path.join(__dirname, "sdk-imports.test.ts") // names v1 import strings as fixtures
    const files = [...walkAll(path.join(ROOT, "src")), ...walkAll(path.join(ROOT, "scripts"))]
    const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/")
    const V1 = /^@modelcontextprotocol\/sdk(\/|$)/

    it("scans a real population, and would see a v1 import (not vacuous)", () => {
        expect(files.length).toBeGreaterThanOrEqual(1000)
        expect(files.map(rel)).toContain("src/lib/mcp/__tests__/sdk-imports.test.ts")
        expect(importsOf('import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"').filter((m) => V1.test(m))).toHaveLength(1)
        expect(importsOf('const { Client } = require("@modelcontextprotocol/sdk")').filter((m) => V1.test(m))).toHaveLength(1)
        expect(importsOf('import { McpServer } from "@modelcontextprotocol/server"').filter((m) => V1.test(m))).toHaveLength(0)
    })

    it("no file in src/ or scripts/ imports @modelcontextprotocol/sdk", () => {
        const offenders = files.filter((f) => f !== SELF).flatMap((f) =>
            importsOf(fs.readFileSync(f, "utf8"))
                .filter((m) => V1.test(m))
                .map((m) => `${rel(f)} imports ${m}`),
        )
        expect(offenders).toEqual([])
    })

    it("package.json does not list it", () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as Record<string, Record<string, string> | undefined>
        for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
            expect(Object.keys(pkg[field] ?? {}), field).not.toContain("@modelcontextprotocol/sdk")
        }
    })
})

/**
 * mcp-handler 2.x's createMcpHandler instruments every MCP request with
 * OpenTelemetry spans by default (and this app registers a tracer provider
 * through Sentry), and those spans would carry tool arguments. The transport
 * is the SDK's own createMcpHandler (transport.ts) instead; from mcp-handler
 * only the bearer wrapper and the OAuth metadata helpers are used, none of
 * which writes a span.
 */
describe("mcp-handler: only the auth and metadata helpers, never its instrumented handler", () => {
    const ALLOWED_NAMES = new Set(["withMcpAuth", "protectedResourceHandler", "metadataCorsOptionsRequestHandler"])
    const NAMED = /import\s*(type\s*)?\{([^}]*)\}\s*from\s*["']mcp-handler(\/[^"']*)?["']/g
    const files = walkAll(path.join(ROOT, "src")).filter((f) => !/\.test\.tsx?$/.test(f) && !f.includes(`${path.sep}__tests__${path.sep}`))

    it("every import from mcp-handler is a named import of an allowed helper, from the package root", () => {
        const seen: string[] = []
        const offenders: string[] = []
        for (const f of files) {
            const src = stripComments(fs.readFileSync(f, "utf8"))
            const all = importsOf(src).filter((m) => m.startsWith("mcp-handler"))
            const named = [...src.matchAll(NAMED)]
            if (all.length !== named.length) offenders.push(`${f}: an import of mcp-handler that is not a plain named import`)
            for (const m of named) {
                if (m[3]) offenders.push(`${f}: imports mcp-handler${m[3]}`)
                for (const n of m[2].split(",").map((x) => x.trim().split(/\s+as\s+/)[0]).filter(Boolean)) {
                    seen.push(n)
                    if (!ALLOWED_NAMES.has(n)) offenders.push(`${f}: imports ${n} from mcp-handler`)
                }
            }
        }
        expect(offenders).toEqual([])
        expect(seen).toContain("withMcpAuth") // not vacuous
    })
})
