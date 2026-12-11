// @vitest-environment node
/**
 * Service recording E: the embed pages are the ONLY framing exception. Every
 * other route keeps X-Frame-Options DENY and the unchanged CSP; the embed
 * routes drop X-Frame-Options and carry frame-ancestors for the tenant only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
// @ts-expect-error Next ships no types for its compiled path-to-regexp
import { pathToRegexp } from "next/dist/compiled/path-to-regexp"

import { proxy } from "@/proxy"

async function headerRules() {
    vi.resetModules()
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", "")
    const mod = await import("../../../next.config")
    return (mod.default as { headers: () => Promise<Array<{ source: string; headers: Array<{ key: string; value: string }> }>> }).headers()
}

// path-to-regexp v6 returns a RegExp; later majors return { regexp }.
function matches(source: string, path: string): boolean {
    const r = pathToRegexp(source) as unknown as RegExp | { regexp: RegExp }
    return (r instanceof RegExp ? r : r.regexp).test(path)
}

async function headersFor(path: string) {
    const out = new Map<string, string>()
    for (const r of await headerRules()) {
        if (matches(r.source, path)) for (const h of r.headers) out.set(h.key, h.value)
    }
    return out
}

describe("static headers", () => {
    it.each(["/", "/archive", "/archive/s/srec-x", "/archive/feed/services.xml", "/perform/x", "/api/oembed", "/embedded", "/media/x.mp3", "/login"])("%s is DENY-framed", async (p) => {
        expect((await headersFor(p)).get("X-Frame-Options")).toBe("DENY")
    })
    it.each(["/embed/s/srec-x", "/embed/t/x", "/embed/latest"])("%s has no X-Frame-Options but keeps the other security headers", async (p) => {
        const h = await headersFor(p)
        expect(h.has("X-Frame-Options")).toBe(false)
        expect(h.get("X-Content-Type-Options")).toBe("nosniff")
        expect(h.has("Strict-Transport-Security")).toBe(true)
    })
})

describe("proxy CSP", () => {
    beforeEach(() => vi.stubEnv("VERCEL_ENV", "production"))
    afterEach(() => vi.unstubAllEnvs())
    const csp = async (host: string, path: string) => (await proxy(new NextRequest(new URL(`https://${host}${path}`), { headers: { host } }))).headers.get("content-security-policy") ?? ""

    it("embed paths name only the tenant's origins; other tenants get 'none'", async () => {
        expect(await csp("centralreform.live", "/embed/latest")).toContain("frame-ancestors https://centralreform.org https://www.centralreform.org")
        expect(await csp("brotherslazaroff.live", "/embed/latest")).toContain("frame-ancestors 'none'")
    })
    it("every other path, whatever its letter case, says frame-ancestors 'none'", async () => {
        for (const p of ["/archive", "/archive/feed/services.xml", "/media/x.mp3", "/api/oembed", "/embedded", "/EMBED/latest", "/Embed/s/abc"]) {
            expect(await csp("centralreform.live", p), p).toContain("frame-ancestors 'none'")
        }
    })
    it("embed paths are reachable signed out (not a login redirect)", async () => {
        const res = await proxy(new NextRequest(new URL("https://centralreform.live/embed/latest"), { headers: { host: "centralreform.live" } }))
        expect(res.headers.get("location")).toBeNull()
    })
})
