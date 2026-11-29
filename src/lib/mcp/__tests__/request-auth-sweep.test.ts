// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/**
 * Source sweep: nothing that serves MCP reads the verified bearer except
 * request-auth.ts.
 *
 * Why it matters: on SDK v2 the bearer is at `ctx.http.authInfo` (tool
 * handlers) and in the `{ authInfo }` our route passes explicitly (routes).
 * SDK v1's `extra.authInfo` and mcp-handler's `req.auth` must never be read: a
 * second reader could take a caller-shaped object, or a stale field, for auth.
 * The last test pins what the accessor itself reads.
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
const UNRELATED: Record<string, { text: string; count: number; why: string }[]> = {
    // These three routes are wrapped by createApiHandler (src/lib/api-wrapper.ts),
    // which authenticates a Firebase ID token / session and passes the result as
    // `ctx.auth`. That is the signed-in web user managing their own tokens, not
    // the MCP bearer, and it is not touched by the SDK move. Each file may hold
    // exactly the number of such reads it holds today; one more fails.
    "src/app/api/mcp/tokens/route.ts": [{ text: "ctx.auth", count: 3, why: "createApiHandler: Firebase user, not the MCP bearer" }],
    "src/app/api/mcp/tokens/[id]/route.ts": [{ text: "ctx.auth", count: 1, why: "createApiHandler: Firebase user, not the MCP bearer" }],
    "src/app/api/mcp/oauth/mint-test-token/route.ts": [{ text: "ctx.auth", count: 2, why: "createApiHandler: Firebase user, not the MCP bearer" }],
}

/**
 * Names a handler context or request usually goes by. Reading one of these by
 * a computed key, iterating it, or spreading it could reach the bearer without
 * ever spelling `authInfo`, so those are flagged too.
 */
const CONTEXT_NAMES = new Set(["extra", "ctx", "context", "req", "request"])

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
        else if (isContextRead(node)) hit(node)
        ts.forEachChild(node, visit)
    }
    visit(sf)
    return hits
}

function isContextName(n: ts.Node | undefined): boolean {
    return !!n && ts.isIdentifier(n) && CONTEXT_NAMES.has(n.text)
}

/**
 * extra[k] / ctx[someExpr] (any key that is not a string literal), spreading
 * `...extra` / `{ ...ctx }`, and Object.entries / values / keys / assign /
 * getOwnPropertyNames / getOwnPropertyDescriptors over one of those names.
 */
function isContextRead(node: ts.Node): boolean {
    if (ts.isElementAccessExpression(node) && isContextName(node.expression) && literal(node.argumentExpression) === null) return true
    if ((ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) && isContextName(node.expression)) return true
    if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "Object" &&
        ["entries", "values", "keys", "assign", "getOwnPropertyNames", "getOwnPropertyDescriptors"].includes(node.expression.name.text) &&
        node.arguments.some(isContextName)
    )
        return true
    return false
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
        // A context read by a computed key, iterated, or spread.
        for (const s of [
            'const k = "authInfo"; const a = extra[k]',
            "const a = ctx[keyFor()]",
            "const pairs = Object.entries(extra)",
            "for (const v of Object.values(ctx)) {}",
            "const copy = { ...request }",
            "fn(...context)",
            "Object.assign(target, req)",
        ])
            expect(bearerReads(s), s).toHaveLength(1)
        // Not reads: a literal key that is not auth, other object names.
        expect(bearerReads('const h = req["headers"]\nconst x = other[k]\nconst o = { ...opts }')).toEqual([])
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

    it("no other file reads authInfo or auth, and each allow-listed file holds exactly its listed count", () => {
        const offenders: string[] = []
        for (const f of files) {
            const r = rel(f)
            if (r === ACCESSOR) continue
            const left = new Map((UNRELATED[r] ?? []).map((e) => [e.text, e.count]))
            for (const h of bearerReads(fs.readFileSync(f, "utf8"), f)) {
                const text = h.replace(/^\d+: /, "")
                const n = left.get(text) ?? 0
                if (n > 0) {
                    left.set(text, n - 1)
                    continue
                }
                offenders.push(`${r}:${h}`)
            }
            // Fewer than listed: the allow-list is stale and must shrink.
            for (const [text, n] of left) if (n > 0) offenders.push(`${r}: allow-list expects ${n} more "${text}" than the file has`)
        }
        expect(offenders).toEqual([])
    })

    it("every allow-listed file is still scanned (no stale exemptions)", () => {
        const scanned = new Set(files.map(rel))
        expect(Object.keys(UNRELATED).filter((f) => !scanned.has(f))).toEqual([])
    })

    it("the accessor itself reads only ctx.http.authInfo (tools) and an explicitly passed { authInfo } (routes)", () => {
        // SDK v2 only: no top-level `extra.authInfo` (v1) and no `req.auth`, so a
        // caller-shaped object can never be read as auth.
        const reads = bearerReads(fs.readFileSync(path.join(ROOT, ACCESSOR), "utf8")).map((h) => h.replace(/^\d+: /, ""))
        const ALLOWED_READS = new Set(["http.authInfo", "(opts as RouteAuthSource).authInfo", "routeAuthOpts(opts)?.authInfo"])
        expect(reads.length).toBeGreaterThanOrEqual(3)
        expect(reads.filter((r) => !ALLOWED_READS.has(r))).toEqual([])
    })
})
