import { describe, expect, it } from "vitest"

import { embedFrameAncestors, embedOriginsFor } from "@/lib/org/embed-origins"
import { embedIframeHtml, parseArchiveUrl } from "../embed-html"

describe("embed origins", () => {
    it("crc lists its own site; brotherslazaroff and unknown tenants none", () => {
        expect(embedFrameAncestors("crc")).toBe("frame-ancestors https://centralreform.org https://www.centralreform.org")
        expect(embedOriginsFor("brotherslazaroff")).toEqual([])
        expect(embedFrameAncestors("brotherslazaroff")).toBe("frame-ancestors 'none'")
        expect(embedFrameAncestors("toString")).toBe("frame-ancestors 'none'")
    })
})

describe("embedIframeHtml / parseArchiveUrl", () => {
    it("builds only from validated ids and escapes the title", () => {
        expect(embedIframeHtml("https://h", "s", 'srec-"><x', "t")).toBeNull()
        const h = embedIframeHtml("https://h", "s", "srec-aaaaaaaaaaaaaaaaaaaa", `A"><script>`)!
        expect(h).not.toContain("<script")
        expect(h).toContain('src="https://h/embed/s/srec-aaaaaaaaaaaaaaaaaaaa"')
    })
    it("parses only own-host archive service/teaching urls", () => {
        const hosts = new Set(["h.live"])
        expect(parseArchiveUrl("https://h.live/archive/s/srec-aaaaaaaaaaaaaaaaaaaa", hosts)).toEqual({ kind: "s", id: "srec-aaaaaaaaaaaaaaaaaaaa" })
        expect(parseArchiveUrl("https://h.live/archive/t/abc_1/", hosts)).toEqual({ kind: "t", id: "abc_1" })
        for (const u of ["https://x.live/archive/t/abc", "https://h.live/archive/s/abc", "https://h.live/archive/t/a%2Fb", "https://h.live/x", "ftp://h.live/archive/t/a"]) expect(parseArchiveUrl(u, hosts)).toBeNull()
    })
})
