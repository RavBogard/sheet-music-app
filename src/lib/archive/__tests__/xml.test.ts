import { describe, expect, it } from "vitest"

import { xmlEl, xmlEmpty, xmlText } from "../xml"

describe("xmlText", () => {
    it("escapes the five markup characters", () => {
        expect(xmlText(`Tom & "Jerry" <b>'x'</b>`)).toBe("Tom &amp; &quot;Jerry&quot; &lt;b&gt;&apos;x&apos;&lt;/b&gt;")
    })
    it("defuses a CDATA terminator", () => {
        expect(xmlText("a]]>b")).toBe("a]]&gt;b")
        expect(xmlText("]]><x/>")).not.toContain("]]>")
    })
    it("never double-escapes more than once per call", () => {
        expect(xmlText("&amp;")).toBe("&amp;amp;")
    })
    it("strips characters XML 1.0 forbids but keeps tab, newline, carriage return", () => {
        expect(xmlText("a\u0000b\u0001c\u0008d\u000be\u000cf\u001fg￾h￿i")).toBe("abcdefghi")
        expect(xmlText("a\tb\nc\rd")).toBe("a\tb\nc\rd")
    })
    it("drops a lone surrogate and keeps a valid pair", () => {
        expect(xmlText("a\ud800b")).toBe("ab")
        expect(xmlText("a\udc00b")).toBe("ab")
        expect(xmlText("a😀b")).toBe("a😀b")
    })
    it("passes Hebrew through unchanged", () => {
        expect(xmlText("שלום רב & לכה דודי")).toBe("שלום רב &amp; לכה דודי")
    })
    it("treats null and undefined as empty", () => {
        expect(xmlText(null)).toBe("")
        expect(xmlText(undefined)).toBe("")
    })
})

describe("xmlEl / xmlEmpty", () => {
    it("escapes text and attribute values", () => {
        expect(xmlEl("title", "A & B", { lang: 'e"n' })).toBe('<title lang="e&quot;n">A &amp; B</title>')
        expect(xmlEmpty("enclosure", { url: "https://x/y?a=1&b=2", length: 5 })).toBe('<enclosure url="https://x/y?a=1&amp;b=2" length="5"/>')
    })
})
