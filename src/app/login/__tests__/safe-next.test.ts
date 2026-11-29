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

    it.each([
        "/..//evil.example",
        "/.//evil.example",
        "/a/..//evil.example",
        "/%2e%2e//evil.example",
        "/.%2e//evil",
    ])("refuses a dot-segment path that resolves to //host: %s", (next) => {
        expect(safeNextPath(next, ORIGIN)).toBe("/setlists")
    })

    it("property: every result resolves back to this origin and is never protocol-relative", () => {
        const hostile = [
            "/..//evil.example", "/.//evil.example", "/a/..//evil.example", "/%2e%2e//evil.example", "/.%2e//evil",
            "/a/b/../..//evil.example", "/%2E%2E/%2E%2E//evil.example", "/././/evil.example", "/..%2f/evil.example",
            "/%2f%2fevil.example", "/%5cevil.example", "/\\evil.example", "//evil.example", "///evil.example",
            "/\t/evil.example", "https://evil.example", "/x?next=//evil.example", "/#//evil.example", "/..", "/../..",
            "/%00//evil.example", "/ /evil.example", "/@evil.example", "/:evil.example",
        ]
        for (const next of hostile) {
            const out = safeNextPath(next, ORIGIN, "")
            if (out === "") continue
            expect(out.startsWith("//"), next).toBe(false)
            expect(out.includes("\\"), next).toBe(false)
            expect(new URL(out, ORIGIN).origin, next).toBe(ORIGIN)
        }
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
