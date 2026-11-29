// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * Source sweep: only the seam files import the MCP SDK, mcp-handler or
 * ext-apps. Everything else names the SDK's types through src/lib/mcp/sdk.ts,
 * so the move to `@modelcontextprotocol/server` v2 touches the seams, not the
 * tool files. Tests are exempt.
 */

const ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const MCP_DIR = path.join(ROOT, "src", "lib", "mcp")
const ROUTES = ["src/app/api/mcp/route.ts", "src/app/api/ops/mcp/route.ts", "src/app/api/platform/mcp/route.ts"]

/** The seams, and what each one is for. */
const SEAMS: Record<string, string> = {
    "src/lib/mcp/sdk.ts": "the SDK's types",
    "src/lib/mcp/build-handler.ts": "authoring/ops handler + bearer auth (mcp-handler)",
    "src/lib/mcp/platform/handler.ts": "platform handler + bearer auth (mcp-handler)",
    "src/lib/mcp/tools/register-batch-intake.ts": "MCP Apps (ext-apps registerAppTool/registerAppResource)",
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

describe("only the seam files import the MCP SDK", () => {
    const files = [...walk(MCP_DIR), ...ROUTES.map((r) => path.join(ROOT, r))]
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
