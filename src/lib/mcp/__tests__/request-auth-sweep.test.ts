// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/**
 * Source sweep: nothing that serves MCP reads the verified bearer except
 * request-auth.ts.
 *
 * Why it matters: SDK v1 puts the bearer at `extra.authInfo` (tool handlers)
 * and mcp-handler v1 at `req.auth` (routes); SDK v2 moves it to
 * `ctx.http.authInfo` and drops `req.auth`. With one reader, the v2 swap is a
 * change to one file. A second reader would silently see no caller on v2.
 *
 * The check parses each file with the TypeScript compiler (no regexes) and
 * flags, for the names `authInfo` and `auth`:
 *   - a property access              x.authInfo, req.auth, x?.auth
 *   - an element access by literal   x["authInfo"], req['auth']
 *   - a destructuring binding        ({ authInfo }) =>, { authInfo: { extra } } =, const { auth } = req
 *   - a reflective read              Reflect.get(x, "authInfo"), "auth" in x, Object.getOwnPropertyDescriptor(x, "auth")
 * Declaring a property of that name in a type or object literal is not a read.
 * Tests are exempt (they build fixtures of both shapes).
 */

const ROOT = path.resolve(__dirname, "..", "..", "..", "..")

/** Where MCP tool handlers, registration wrappers and MCP routes live. */
const SCAN_DIRS = [
    "src/lib/mcp",
    "src/app/api/mcp",
    "src/app/api/ops",
    "src/app/api/platform/mcp",
    "src/app/.well-known",
    "src/mcp-apps",
]
const ACCESSOR = "src/lib/mcp/request-auth.ts"

/**
 * Reads of the word `auth` that are NOT the MCP bearer, one by one. Each entry
 * is "file :: the exact source text of the flagged node".
 */
const UNRELATED: Record<string, string> = {
    // These three routes are wrapped by createApiHandler (src/lib/api-wrapper.ts),
    // which authenticates a Firebase ID token / session and passes the result as
    // `ctx.auth`. That is the signed-in web user managing their own tokens, not
    // the MCP bearer, and it is not touched by the SDK move.
    "src/app/api/mcp/tokens/route.ts :: ctx.auth": "createApiHandler: Firebase user, not the MCP bearer",
    "src/app/api/mcp/tokens/[id]/route.ts :: ctx.auth": "createApiHandler: Firebase user, not the MCP bearer",
    "src/app/api/mcp/oauth/mint-test-token/route.ts :: ctx.auth": "createApiHandler: Firebase user, not the MCP bearer",
}

const NAMES = new Set(["authInfo", "auth"])

function nameOf(n: ts.PropertyName | ts.BindingName | undefined): string | null {
    if (!n) return null
    if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text
    return null
}

function literal(n: ts.Node | undefined): string | null {
    return n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null
}

/** Every read of `authInfo` / `auth` in one source text, as "line: text". */
function bearerReads(source: string, fileName = "x.ts"): string[] {
    const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const hits: string[] = []
    const hit = (node: ts.Node) => {
        const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
        hits.push(`${line + 1}: ${node.getText(sf).replace(/\s+/g, " ").slice(0, 120)}`)
    }
    const visit = (node: ts.Node) => {
        if (ts.isPropertyAccessExpression(node) && NAMES.has(node.name.text)) hit(node)
        else if (ts.isElementAccessExpression(node) && NAMES.has(literal(node.argumentExpression) ?? "")) hit(node)
        else if (ts.isBindingElement(node) && NAMES.has(nameOf(node.propertyName ?? node.name) ?? "")) hit(node)
        else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword && NAMES.has(literal(node.left) ?? ""))
            hit(node)
        else if (ts.isCallExpression(node) && node.arguments.some((a) => NAMES.has(literal(a) ?? ""))) {
            // Reflect.get(x, "authInfo"), Object.getOwnPropertyDescriptor(x, "auth"), _.get(x, "authInfo")…
            hit(node)
        }
        ts.forEachChild(node, visit)
    }
    visit(sf)
    return hits
}

function walk(dir: string): string[] {
    if (!fs.existsSync(dir)) return []
    const out: string[] = []
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            if (ent.name === "__tests__" || ent.name === "node_modules") continue
            out.push(...walk(p))
        } else if (/\.(ts|tsx|mts)$/.test(ent.name) && !/\.(test|spec)\.tsx?$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
            out.push(p)
        }
    }
    return out
}

const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join("/")

describe("request-auth is the only reader of the verified bearer", () => {
    const files = SCAN_DIRS.flatMap((d) => walk(path.join(ROOT, d)))

    it("scans a real population (guards against a sweep that finds nothing)", () => {
        expect(files.length).toBeGreaterThanOrEqual(100)
        for (const r of ["src/app/api/mcp/route.ts", "src/app/api/ops/mcp/route.ts", "src/app/api/platform/mcp/route.ts", ACCESSOR])
            expect(files.map(rel), r).toContain(r)
    })

    it("catches every spelling of a read, including the five the review found passing a regex sweep", () => {
        const spellings = [
            // the review's five
            "server.registerTool('t', {}, async (args, { authInfo }) => authInfo)",
            "const { authInfo: { extra } } = ctx",
            "const t = request.auth?.extra?.orgId",
            'const t = req["auth"]',
            'const a = Reflect.get(extra, "authInfo")',
            // the shapes the first sweep already caught
            "const uid = extra.authInfo?.extra?.uid",
            "const o = (req as Request & { auth?: X }).auth?.extra?.orgId",
            "const { auth } = req",
            'const e = extra[`authInfo`]',
            'if ("authInfo" in extra) {}',
            "function f({ http: { authInfo } }: Ctx) {}",
        ]
        for (const s of spellings) expect(bearerReads(s), s).toHaveLength(1)
        // Not reads: declaring the property, comments, other names.
        expect(
            bearerReads(
                [
                    "interface A { authInfo?: X; auth?: Y }",
                    "const o = { authInfo: info }",
                    "handler(req, { authInfo })",
                    "// extra.authInfo is v1",
                    "/* req.auth */",
                    "const authorization = req.headers.get('authorization')",
                    "const a = x.authority",
                ].join("\n"),
            ),
        ).toEqual([])
        // The accessor itself trips it (it is the one allowed reader).
        expect(bearerReads(fs.readFileSync(path.join(ROOT, ACCESSOR), "utf8")).length).toBeGreaterThanOrEqual(3)
    })

    it("no other file reads authInfo or auth", () => {
        const offenders: string[] = []
        for (const f of files) {
            const r = rel(f)
            if (r === ACCESSOR) continue
            for (const h of bearerReads(fs.readFileSync(f, "utf8"), f)) {
                const text = h.replace(/^\d+: /, "")
                if (UNRELATED[`${r} :: ${text}`] !== undefined) continue
                offenders.push(`${r}:${h}`)
            }
        }
        expect(offenders).toEqual([])
    })

    it("every allow-list entry still matches something (no stale exemptions)", () => {
        const all = new Set(
            files.flatMap((f) => bearerReads(fs.readFileSync(f, "utf8"), f).map((h) => `${rel(f)} :: ${h.replace(/^\d+: /, "")}`)),
        )
        expect(Object.keys(UNRELATED).filter((k) => !all.has(k))).toEqual([])
    })
})
