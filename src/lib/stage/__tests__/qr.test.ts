// @vitest-environment node
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { QRCodeSVG } from "qrcode.react"
import { describe, expect, it } from "vitest"

import { qrModules, qrSvg } from "@/lib/stage/qr"

/** The dark cells drawn by a path of `M{x}[ ,]{y} h{w}v1H{x}z` runs. */
function cellsFromPath(d: string): Set<string> {
    const out = new Set<string>()
    for (const m of d.matchAll(/M(\d+)[ ,](\d+)\s?h(\d+)v1H\d+z/g)) {
        const x = Number(m[1])
        const y = Number(m[2])
        for (let k = 0; k < Number(m[3]); k++) out.add(`${x + k},${y}`)
    }
    return out
}

function referenceCells(text: string): Set<string> {
    const svg = renderToStaticMarkup(createElement(QRCodeSVG, { value: text, level: "M", boostLevel: false, marginSize: 0 }))
    const paths = [...svg.matchAll(/<path[^>]* d="([^"]+)"/g)].map((m) => m[1])
    // qrcode.react draws the light background as its first path and the dark modules as the second.
    return cellsFromPath(paths[paths.length - 1])
}

function ourCells(text: string): Set<string> {
    const out = new Set<string>()
    qrModules(text).forEach((row, y) => row.forEach((dark, x) => dark && out.add(`${x},${y}`)))
    return out
}

describe("stage sheet QR encoder", () => {
    it.each([
        "https://centralreform.live/stage/s/AbCdEfGhIjKlMnOpQrStUvWx",
        "https://brotherslazaroff.live/stage/s/0123456789_-abcdefghijkl",
        "hi",
        `https://example.org/${"x".repeat(150)}`,
    ])("matches the encoder qrcode.react bundles for %s", (text) => {
        const ref = referenceCells(text)
        expect(ref.size).toBeGreaterThan(100)
        expect([...ourCells(text)].sort()).toEqual([...ref].sort())
    })

    it("draws an SVG with a quiet zone and refuses text that will not fit", () => {
        const svg = qrSvg("https://centralreform.live/stage/s/AbCdEfGhIjKlMnOpQrStUvWx", 100)
        expect(svg.startsWith("<svg")).toBe(true)
        expect(svg).toContain('width="100"')
        expect(() => qrModules("x".repeat(400))).toThrow(RangeError)
    })
})
