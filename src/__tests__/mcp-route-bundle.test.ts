// @vitest-environment node
/**
 * After a production build: the MCP stack is loaded by Node at runtime, not
 * bundled, and the deployed functions can still find it.
 *
 *   - no server chunk contains the SDK's code (webpack would otherwise parse,
 *     minify and source-map its large single-file builds into each MCP route,
 *     memory the Vercel build does not have to spare: see
 *     mcp-build-config.test.ts);
 *   - each MCP route's output file trace lists the externalised packages'
 *     files, so Vercel copies them into the function;
 *   - the MCP route server chunks stay under a size budget.
 *
 * Needs a fresh `.next` (`rm -rf .next && npm run build`); CI's Build Check
 * runs it right after its build, like the login bundle budgets. It skips when
 * there is no build.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const ROOT = join(__dirname, "..", "..")
const SERVER = join(ROOT, ".next", "server")
const ROUTES = ["app/api/mcp/route.js", "app/api/ops/mcp/route.js", "app/api/platform/mcp/route.js"]
const buildPresent = ROUTES.every((r) => existsSync(join(SERVER, r)))

/** Code only the SDK carries: its per-request transport and its 2026 era classifier. */
const SDK_MARKERS = ["PerRequestHTTPServerTransport", "modern-header-without-claim"]

/**
 * Raw bytes of the distinct server chunks the three MCP routes load (each
 * chunk counted once). Measured 2026-11-29: 13.1 MB with the MCP stack
 * external; 6821314, which bundled SDK v1 and mcp-handler 1.x, was 14.2 MB.
 * The budget leaves room for new tools, not for a bundled SDK.
 */
const MCP_ROUTE_BUDGET_BYTES = 14_000_000

function chunksOf(route: string): string[] {
    // The route entry loads its chunks with webpack's `X(0, [id, id, ...], …)`.
    const src = readFileSync(join(SERVER, route), "utf8")
    const list = /\.X\(0,\s*\[([\d,\s]+)\]/.exec(src)
    const ids = list ? list[1].split(",").map((x) => x.trim()).filter(Boolean) : []
    const dir = join(SERVER, "chunks")
    return [...new Set(ids)].map((id) => join(dir, `${id}.js`)).filter((f) => existsSync(f))
}

describe.skipIf(!buildPresent)("MCP routes after a production build", () => {
    it("no server chunk bundles the MCP SDK", () => {
        const dir = join(SERVER, "chunks")
        const files = readdirSync(dir).filter((f) => f.endsWith(".js"))
        expect(files.length).toBeGreaterThan(20)
        const offenders = files.filter((f) => {
            const text = readFileSync(join(dir, f), "utf8")
            return SDK_MARKERS.some((m) => text.includes(m))
        })
        expect(offenders).toEqual([])
    })

    it("each MCP route's file trace carries the externalised packages", () => {
        for (const route of ROUTES) {
            const nft = JSON.parse(readFileSync(join(SERVER, `${route}.nft.json`), "utf8")) as { files: string[] }
            for (const pkg of ["@modelcontextprotocol/server/dist", "@modelcontextprotocol/core/dist", "mcp-handler/dist"]) {
                expect(nft.files.some((f) => f.includes(`node_modules/${pkg}/`)), `${route} traces ${pkg}`).toBe(true)
            }
        }
    })

    it(`the MCP routes' server chunks stay under ${(MCP_ROUTE_BUDGET_BYTES / 1e6).toFixed(0)} MB`, () => {
        const distinct = new Set<string>()
        for (const route of ROUTES) {
            const chunks = chunksOf(route)
            expect(chunks.length, route).toBeGreaterThan(5)
            for (const c of chunks) distinct.add(c)
        }
        const total = [...distinct].reduce((n, f) => n + statSync(f).size, 0)
        expect(total).toBeGreaterThan(5_000_000) // not vacuous
        expect(total).toBeLessThan(MCP_ROUTE_BUDGET_BYTES)
    })
})
