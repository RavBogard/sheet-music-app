// @vitest-environment node
import fs from "node:fs"
import path from "node:path"
import ts from "typescript"
import { describe, expect, it } from "vitest"

/**
 * Pins a fact the MCP read-only gate relies on: NO code path writes
 * `readOnly: true` onto an `mcpTokens` row except the "View as this tenant"
 * mint (createViewAsToken, kind "view_as").
 *
 * Why it matters. verifyBearer (auth.ts) reports `readOnly: true` for a row of
 * kind view_as OR a row with `readOnly: true`. But build-handler's verifyToken
 * copies only `kind` into the AuthInfo, so the tool gate (isReadOnlyToken via
 * forSurface) refuses writes for kind view_as only. A row with `readOnly: true`
 * of any other kind would be verified as read-only and still allowed to
 * write. Today no such row can be made: every mint path is below, Firestore
 * rules deny client writes to mcpTokens (`allow read, write: if false`), and
 * the only `readOnly` written is the view_as one. If a new mint path ever
 * writes `readOnly` without kind view_as, this fails, and the gate must then be
 * taught to honour the flag for every kind before that path ships.
 *
 * Checked by parsing every non-test source file under src/ and scripts/.
 */

const ROOT = path.resolve(__dirname, "..", "..", "..", "..")
const DIRS = ["src", "scripts"]

function walk(dir: string): string[] {
    if (!fs.existsSync(dir)) return []
    const out: string[] = []
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, ent.name)
        if (ent.isDirectory()) {
            if (["__tests__", "node_modules", ".next"].includes(ent.name)) continue
            out.push(...walk(p))
        } else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(ent.name) && !/\.(test|spec)\.[a-z]+$/.test(ent.name) && !ent.name.endsWith(".d.ts")) {
            out.push(p)
        }
    }
    return out
}

function propName(p: ts.ObjectLiteralElementLike): string | null {
    if ((ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))
        return p.name.text
    return null
}

/** `kind: VIEW_AS_KIND` or `kind: "view_as"`. */
function isViewAsKind(obj: ts.ObjectLiteralExpression): boolean {
    return obj.properties.some(
        (p) =>
            ts.isPropertyAssignment(p) &&
            propName(p) === "kind" &&
            ((ts.isIdentifier(p.initializer) && p.initializer.text === "VIEW_AS_KIND") ||
                (ts.isStringLiteral(p.initializer) && p.initializer.text === "view_as")),
    )
}

function hasProp(obj: ts.ObjectLiteralExpression, name: string): boolean {
    return obj.properties.some((p) => propName(p) === name)
}

interface Finding {
    file: string
    line: number
    text: string
}

/**
 * The verified-bearer RESULT in auth.ts carries `readOnly` too; that is not a
 * row write (it is what verifyBearer returns), so it is the one exemption.
 */
const NOT_A_ROW: Record<string, string> = {
    "src/lib/mcp/auth.ts :: { readOnly: true as const }": "verifyBearer's return value, not an mcpTokens write",
}

function scan() {
    const tokenRowLiterals: Finding[] = []
    const viewAsReadOnly: Finding[] = []
    const offenders: Finding[] = []
    for (const f of DIRS.flatMap((d) => walk(path.join(ROOT, d)))) {
        const src = fs.readFileSync(f, "utf8")
        const rel = path.relative(ROOT, f).split(path.sep).join("/")
        const touchesTokens = src.includes("mcpTokens")
        const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
        const at = (n: ts.Node): Finding => ({
            file: rel,
            line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
            text: n.getText(sf).replace(/\s+/g, " "),
        })
        const visit = (node: ts.Node) => {
            if (ts.isObjectLiteralExpression(node)) {
                const isRow = hasProp(node, "tokenHash") && touchesTokens
                if (isRow) tokenRowLiterals.push(at(node))
                if (hasProp(node, "readOnly") && touchesTokens) {
                    const finding = at(node)
                    if (isViewAsKind(node)) viewAsReadOnly.push(finding)
                    else if (NOT_A_ROW[`${rel} :: ${finding.text}`] === undefined) offenders.push(finding)
                }
                // A token row must not take fields from a spread of something
                // other than an inline conditional object (which is visited too).
                if (isRow)
                    for (const p of node.properties)
                        if (ts.isSpreadAssignment(p)) {
                            let e: ts.Expression = p.expression
                            while (ts.isParenthesizedExpression(e)) e = e.expression
                            const inline =
                                ts.isObjectLiteralExpression(e) ||
                                (ts.isConditionalExpression(e) &&
                                    [e.whenTrue, e.whenFalse].every((b) => ts.isObjectLiteralExpression(b)))
                            if (!inline) offenders.push(at(p))
                        }
            }
            ts.forEachChild(node, visit)
        }
        visit(sf)
    }
    return { tokenRowLiterals, viewAsReadOnly, offenders }
}

describe("no mint path writes readOnly onto an mcpTokens row outside view_as", () => {
    const { tokenRowLiterals, viewAsReadOnly, offenders } = scan()

    it("finds the real mint paths (not vacuous)", () => {
        const files = new Set(tokenRowLiterals.map((f) => f.file))
        for (const f of [
            "src/lib/mcp/tokens.ts",
            "src/lib/mcp/oauth-tokens.ts",
            "src/lib/mcp/tools/setlist-reader-bearer.ts",
            "src/lib/mcp/tools/test-tokens.ts",
            "src/lib/mcp/tools/admin-test-session.ts",
            "src/lib/mcp/tools/mint-admin-bearer.ts",
        ])
            expect(files, f).toContain(f)
        expect(tokenRowLiterals.length).toBeGreaterThanOrEqual(9)
    })

    it("the only readOnly row write is createViewAsToken's, with kind view_as", () => {
        expect(viewAsReadOnly.map((f) => f.file)).toEqual(["src/lib/mcp/tokens.ts"])
        expect(viewAsReadOnly[0].text).toContain("readOnly: true")
    })

    it("no other object written by token code carries readOnly, and no token row takes fields from an opaque spread", () => {
        expect(offenders).toEqual([])
    })
})
