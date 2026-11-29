import { describe, expect, it } from "vitest"
import { safeNextPath } from "../safe-next"

const ORIGIN = "https://www.centralreform.live"

describe("safeNextPath (login ?next=)", () => {
    it.each([
        ["/setlists/abc", "/setlists/abc"],
        ["/api/mcp/oauth/authorize?client_id=c&state=s", "/api/mcp/oauth/authorize?client_id=c&state=s"],
        ["/perform/x#top", "/perform/x#top"],
        ["/manage/../setlists", "/setlists"],
    ])("keeps a same-origin path: %s", (next, want) => {
        expect(safeNextPath(next, ORIGIN)).toBe(want)
    })

    it.each([
        ["backslash after slash", "/\\evil.example"],
        ["backslash later", "/a\\..\\..\\evil.example"],
        ["protocol-relative", "//evil.example"],
        ["absolute https", "https://evil.example/"],
        ["javascript scheme", "javascript:alert(1)"],
        ["tab inside", "/\t/evil.example"],
        ["newline inside", "/\n/evil.example"],
        ["NUL", "/\u0000x"],
        ["no leading slash", "setlists"],
        ["empty", ""],
        ["over-long", "/" + "a".repeat(3000)],
    ])("refuses %s", (_label, next) => {
        expect(safeNextPath(next, ORIGIN)).toBe("/setlists")
    })

    it("null and undefined fall back", () => {
        expect(safeNextPath(null, ORIGIN)).toBe("/setlists")
        expect(safeNextPath(undefined, ORIGIN)).toBe("/setlists")
    })

    it("works for the Brothers Lazaroff origin too", () => {
        expect(safeNextPath("/setlists", "https://www.brotherslazaroff.live")).toBe("/setlists")
        expect(safeNextPath("/\\www.centralreform.live", "https://www.brotherslazaroff.live")).toBe("/setlists")
    })
})
