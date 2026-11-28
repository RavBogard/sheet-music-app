import { describe, expect, it } from "vitest"
import { isTrustedRedirect, parseTrustedRedirects, trustedRedirects } from "../oauth-trust"

/**
 * Which redirect URIs /authorize approves without a consent page. Exact
 * string match only; everything else falls to the consent page.
 */
describe("isTrustedRedirect", () => {
    it("trusts Claude's two hosted callbacks", () => {
        expect(isTrustedRedirect("https://claude.ai/api/mcp/auth_callback", undefined)).toBe(true)
        expect(isTrustedRedirect("https://claude.com/api/mcp/auth_callback", undefined)).toBe(true)
    })

    it.each([
        "https://claude.ai.evil.example/api/mcp/auth_callback",
        "https://evil.example/api/mcp/auth_callback",
        "https://claude.ai/api/mcp/auth_callback/../x",
        "https://claude.ai/api/mcp/auth_callback/",
        "https://claude.ai/api/mcp/auth_callback?x=1",
        "https://claude.ai/api/mcp/auth_callback#x",
        "https://claude.ai/API/mcp/auth_callback",
        "https://claude.ai/api/mcp/Auth_Callback",
        "https://CLAUDE.AI/api/mcp/auth_callback",
        "https://claude.ai:443/api/mcp/auth_callback",
        "https://user@claude.ai/api/mcp/auth_callback",
        "http://claude.ai/api/mcp/auth_callback",
        "https://claude.ai/api/mcp/auth_callbackx",
        " https://claude.ai/api/mcp/auth_callback",
        "https://claude.ai",
        "http://127.0.0.1:33418/callback",
        "http://localhost:8080/callback",
        "",
    ])("does not trust %j", (uri) => {
        expect(isTrustedRedirect(uri, undefined)).toBe(false)
    })

    it("trusts an extra exact URI from the env value, and nothing near it", () => {
        const env = "https://app.example.org/oauth/cb"
        expect(isTrustedRedirect("https://app.example.org/oauth/cb", env)).toBe(true)
        expect(isTrustedRedirect("https://app.example.org/oauth/cb/", env)).toBe(false)
        expect(isTrustedRedirect("https://app.example.org/oauth", env)).toBe(false)
        expect(isTrustedRedirect("https://claude.ai/api/mcp/auth_callback", env)).toBe(true)
    })
})

describe("parseTrustedRedirects", () => {
    it("is empty for unset or blank", () => {
        expect(parseTrustedRedirects(undefined)).toEqual([])
        expect(parseTrustedRedirects(null)).toEqual([])
        expect(parseTrustedRedirects("  ,  ")).toEqual([])
    })

    it("keeps https entries and ignores http, malformed and non-canonical ones", () => {
        const raw = [
            "https://a.example/cb",
            "http://b.example/cb",
            "not a url",
            "https://",
            "javascript:alert(1)",
            "http://127.0.0.1:1234/cb",
            "https://user:pw@c.example/cb",
            "https://d.example/cb#frag",
            "https://E.example/cb",
            "https://f.example",
            " https://g.example/cb ",
            "https://a.example/cb",
        ].join(",")
        expect(parseTrustedRedirects(raw)).toEqual(["https://a.example/cb", "https://g.example/cb"])
    })

    it("the full list is the defaults plus the extras", () => {
        expect(trustedRedirects("https://a.example/cb")).toEqual([
            "https://claude.ai/api/mcp/auth_callback",
            "https://claude.com/api/mcp/auth_callback",
            "https://a.example/cb",
        ])
    })
})
