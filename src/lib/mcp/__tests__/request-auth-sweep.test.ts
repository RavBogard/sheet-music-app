// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"

/**
 * Source sweep: nothing under src/lib/mcp, and none of the three MCP routes,
 * reads the verified bearer except request-auth.ts.
 *
 * Why it matters: SDK v1 puts the bearer at `extra.authInfo` (tool handlers)
 * and mcp-handler v1 at `req.auth` (routes); SDK v2 moves it to
 * `ctx.http.authInfo` and drops `req.auth`. With one reader, the v2 swap is a
 * change to one file. A second reader would silently see no caller on v2.
 *
 * Tests are exempt (they build fixtures of both shapes). Comments are stripped
 * first so prose about the shapes does not count.
 */

const ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const MCP_DIR = path.join(ROOT, "src", "lib", "mcp")
const ROUTES = ["src/app/api/mcp/route.ts", "src/app/api/ops/mcp/route.ts", "src/app/api/platform/mcp/route.ts"]
const ACCESSOR = path.join(MCP_DIR, "request-auth.ts")

/** Each pattern is a way to read the bearer off a handler context or a Request. */
const READS: Array<[string, RegExp]> = [
    ["member .authInfo", /\.authInfo\b/g],
    ["indexed [\"authInfo\"]", /\[\s*["'`]authInfo["'`]\s*\]/g],
    ["destructured { authInfo } =", /\{[^{}]*\bauthInfo\b[^{}]*\}\s*=(?![=>])/g],
    ["req.auth", /\breq\.auth\b/g],
    ["(req as …).auth", /\)\s*\.auth\b/g],
]

function stripComments(src: string): string {
    return src
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .split("\n")
        .map((line) => line.replace(/(^|[^:"'`\\])\/\/.*$/, "$1"))
        .join("\n")
}

function readsOf(src: string): string[] {
    const code = stripComments(src)
    const found: string[] = []
    for (const [label, re] of READS) {
        for (const m of code.matchAll(re)) found.push(`${label}: ${m[0]}`)
    }
    return found
}

function walk(dir: string): string[] {
    const out: string[] = []
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            if (ent.name === "__tests__" || ent.name === "node_modules") continue
            out.push(...walk(p))
        } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.test\.tsx?$/.test(ent.name)) {
            out.push(p)
        }
    }
    return out
}

describe("request-auth is the only reader of the verified bearer", () => {
    const files = [...walk(MCP_DIR), ...ROUTES.map((r) => path.join(ROOT, r))]

    it("scans a real population (guards against a sweep that finds nothing)", () => {
        expect(files.length).toBeGreaterThanOrEqual(80)
        for (const r of ROUTES) expect(fs.existsSync(path.join(ROOT, r)), r).toBe(true)
        expect(files).toContain(ACCESSOR)
    })

    it("the patterns catch real reads: the accessor itself trips them, and so do the old helper shapes", () => {
        expect(readsOf(fs.readFileSync(ACCESSOR, "utf8")).length).toBeGreaterThanOrEqual(3)
        const old = [
            "const uid = extra.authInfo?.extra?.uid",
            "const orgId = (req as Request & { auth?: X }).auth?.extra?.orgId",
            "const o = req.auth?.extra",
            "const { authInfo } = extra",
            'const e = extra["authInfo"]',
        ].join("\n")
        expect(readsOf(old)).toHaveLength(5)
        // Prose in a comment is not a read.
        expect(readsOf("// extra.authInfo is v1\n/* req.auth */\nconst a = 1")).toEqual([])
    })

    it("no other file reads .authInfo or req.auth", () => {
        const offenders: string[] = []
        for (const f of files) {
            if (f === ACCESSOR) continue
            for (const hit of readsOf(fs.readFileSync(f, "utf8"))) offenders.push(`${path.relative(ROOT, f)} — ${hit}`)
        }
        expect(offenders).toEqual([])
    })
})
