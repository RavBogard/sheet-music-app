// @vitest-environment node
import { describe, expect, it } from "vitest"

import { renderSignalFlowSvg, renderStageSvg } from "@/lib/stage/render"
import { testItems, testRoom } from "./fixtures"

const holder = { items: testItems(), people: { "p-vox": { name: "Dana" } } }
const meta = { layoutName: "Shabbat band", serviceDate: "Dec 12, 2026", revision: 2, asOf: "Dec 10, 4:05 PM" }

function ids(svg: string): string[] {
    return [...svg.matchAll(/ id="([^"]+)"/g)].map((m) => m[1])
}

describe("renderStageSvg", () => {
    it("is a self-contained SVG with the title strip, audience and both stage sides labelled", () => {
        const svg = renderStageSvg(testRoom(), holder, { view: "full", meta })
        expect(svg.startsWith("<svg")).toBe(true)
        expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
        expect(ids(svg)).toEqual(expect.arrayContaining(["title-strip", "audience", "canvas"]))
        for (const s of ["Sanctuary", "Shabbat band", "Dec 12, 2026", "Revision 2", "As of Dec 10, 4:05 PM", "AUDIENCE", "STAGE LEFT", "STAGE RIGHT"]) {
            expect(svg).toContain(s)
        }
    })

    it("puts stage left on the reader's right (the performer faces the audience)", () => {
        const svg = renderStageSvg(testRoom(), holder, { view: "full" })
        const x = (cls: string) => Number(new RegExp(`x="([\\d.]+)"[^>]*class="${cls}"`).exec(svg)?.[1])
        expect(x("stage-left")).toBeGreaterThan(x("stage-right"))
        // The audience label sits below the drawing.
        const audY = Number(/y="([\d.]+)"[^>]*class="audience-label"/.exec(svg)?.[1])
        expect(audY).toBeGreaterThan(600)
    })

    it("full view draws every item", () => {
        const svg = renderStageSvg(testRoom(), holder, { view: "full" })
        for (const item of testItems()) expect(ids(svg)).toContain(`item-${item.id}`)
    })

    it("facilities view: seating with counts, furniture, power and positions; no wedges, gear or cables", () => {
        const svg = renderStageSvg(testRoom(), holder, { view: "facilities" })
        const got = ids(svg)
        expect(got).toEqual(expect.arrayContaining(["item-seat-l", "item-seat-arc", "item-f-lectern", "item-pw-1", "item-p-vox"]))
        for (const absent of ["item-wg-1", "item-g-amp", "item-c-1"]) expect(got).not.toContain(absent)
        expect(svg).toContain('data-chairs="32"')
        expect(svg).toContain("Left block: 32 chairs")
        expect(svg).toContain("Choir: 14 chairs")
        expect(svg).not.toContain("Ch 1")
    })

    it("sound view: people, roles, channel and mix numbers, gear and cables; no seating or furniture", () => {
        const svg = renderStageSvg(testRoom(), holder, { view: "sound" })
        const got = ids(svg)
        expect(got).toEqual(expect.arrayContaining(["item-p-vox", "item-wg-1", "item-wg-2", "item-g-amp", "item-c-1", "item-pw-1"]))
        for (const absent of ["item-seat-l", "item-f-lectern"]) expect(got).not.toContain(absent)
        expect(svg).toContain("Dana")
        expect(svg).toContain("Ch 1")
        expect(svg).toContain("Mix 1")
        expect(svg).toContain("crosses walkway")
        expect(svg).toMatch(/<g id="base" opacity="0\.35"/)
    })

    it("draws one chair per seat in rows, arcs and rings", () => {
        const items = [
            { id: "r", kind: "seating" as const, x: 200, y: 300, shape: "rows" as const, rows: 2, chairs: [5, 7], aisles: 1 },
            { id: "a", kind: "seating" as const, x: 500, y: 300, shape: "arc" as const, rows: 1, chairs: [9] },
            { id: "g", kind: "seating" as const, x: 800, y: 300, shape: "ring" as const, rows: 2, chairs: [6, 10], radius: 40 },
        ]
        const svg = renderStageSvg(testRoom(), { items }, { view: "facilities" })
        const chairsIn = (id: string) => {
            const g = new RegExp(`<g id="item-${id}"[^>]*>(.*?)<text`).exec(svg)?.[1] ?? ""
            return (g.match(/<rect /g) ?? []).length
        }
        expect(chairsIn("r")).toBe(12)
        expect(chairsIn("a")).toBe(9)
        expect(chairsIn("g")).toBe(16)
    })

    it("escapes text so names cannot break the markup, and keeps Hebrew as text", () => {
        const svg = renderStageSvg(testRoom(), { items: testItems(), people: { "p-vox": { name: 'A <b>&"x' } } }, { view: "sound" })
        expect(svg).toContain("A &lt;b&gt;&amp;&quot;x")
        const he = renderStageSvg(testRoom(), { items: testItems(), people: { "p-vox": { name: "דנה" } } }, { view: "sound" })
        expect(he).toContain("דנה")
    })
})

describe("renderSignalFlowSvg", () => {
    it("draws every device and link, left to right along the links", () => {
        const svg = renderSignalFlowSvg(testRoom().patch, { title: "Signal flow" })
        expect(ids(svg)).toEqual(expect.arrayContaining(["device-sb", "device-desk", "device-amp", "link-l1", "link-l2"]))
        const x = (id: string) => Number(new RegExp(`<g id="device-${id}"[^>]*><rect x="([\\d.]+)"`).exec(svg)?.[1])
        expect(x("sb")).toBeLessThan(x("desk"))
        expect(x("desk")).toBeLessThan(x("amp"))
        expect(svg).toContain("AES50 A → AES50 A")
    })

    it("survives a cycle and an empty patch", () => {
        const cyc = renderSignalFlowSvg({
            inputs: [],
            outputs: [],
            devices: [
                { id: "a", kind: "other", label: "A" },
                { id: "b", kind: "other", label: "B" },
            ],
            links: [
                { id: "1", from: { device: "a" }, to: { device: "b" } },
                { id: "2", from: { device: "b" }, to: { device: "a" } },
            ],
        })
        expect(ids(cyc)).toEqual(expect.arrayContaining(["device-a", "device-b"]))
        expect(renderSignalFlowSvg({ inputs: [], outputs: [], devices: [], links: [] }).startsWith("<svg")).toBe(true)
    })
})
