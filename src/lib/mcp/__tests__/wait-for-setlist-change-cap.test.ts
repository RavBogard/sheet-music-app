// @vitest-environment node
/**
 * The two platform ceilings the MCP tools must answer inside, held against the
 * code that sets them:
 *   - wait_for_setlist_change's longest wait leaves at least 10 s of every MCP
 *     route's maxDuration for auth and the reads around the wait;
 *   - the inline file ceiling, as base64 with room for the JSON-RPC envelope,
 *     fits in one Vercel request or response body.
 */
import fs from "node:fs"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
    WAIT_FOR_SETLIST_CHANGE_ACCEPTED_TIMEOUT_SEC,
    WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC,
} from "@/lib/mcp/tools/wait-for-setlist-change"
import { MCP_INLINE_FILE_MAX_BYTES, VERCEL_BODY_LIMIT_BYTES } from "@/lib/mcp/tools/inline-file-limit"
import { MAX_CHUNK_BYTES } from "@/lib/mcp/tools/batch-intake"

const ROUTES = ["src/app/api/mcp/route.ts", "src/app/api/ops/mcp/route.ts", "src/app/api/platform/mcp/route.ts"]

function maxDurationOf(file: string): number {
    const src = fs.readFileSync(path.join(process.cwd(), file), "utf8")
    const m = /export const maxDuration\s*=\s*(\d+)/.exec(src)
    if (!m) throw new Error(`${file} declares no maxDuration`)
    return Number(m[1])
}

describe("MCP platform ceilings", () => {
    it("the longest wait leaves at least 10 s of every MCP route's maxDuration", () => {
        for (const file of ROUTES) {
            expect(WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC + 10, file).toBeLessThanOrEqual(maxDurationOf(file))
        }
        expect(WAIT_FOR_SETLIST_CHANGE_ACCEPTED_TIMEOUT_SEC).toBeGreaterThanOrEqual(WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC)
    })

    it("the inline file ceiling fits one Vercel body as base64 with room for the envelope", () => {
        const base64 = Math.ceil(MCP_INLINE_FILE_MAX_BYTES / 3) * 4
        expect(base64 + 64 * 1024).toBeLessThan(VERCEL_BODY_LIMIT_BYTES)
        expect(MAX_CHUNK_BYTES).toBeLessThanOrEqual(MCP_INLINE_FILE_MAX_BYTES)
    })
})
