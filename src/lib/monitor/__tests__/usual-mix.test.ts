import { describe, expect, it } from "vitest"

import type { StagePlanSnapshot } from "@/types/stage"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"
import { dbToFader, levelToDb, mergeUsualMix, resolveUsualMix, toUsualMix, undoUsualMix, type UsualMix } from "@/lib/monitor/usual-mix"

// Channels in the fixture: 1 Vocal 1 (p-vox), 3 Guitar DI (p-gtr), 5 Keys L (p-keys), 9 Spare (unused).
const snap: StagePlanSnapshot = {
    items: testItems(),
    people: { "p-vox": { name: "Dana", userId: "u-dana" }, "p-gtr": { name: "Sam", userId: "u-sam" }, "p-keys": { name: "Rae", contactId: "c-rae" } },
    extraInputs: [],
    notes: {},
}
const room = testRoom()

describe("dB and fader positions", () => {
    it("dbToFader inverts the desk taper", () => {
        for (const level of [0.75, 0.7, 0.6, 0.4, 0.2, 0.05]) expect(dbToFader(levelToDb(level))).toBeCloseTo(level, 2)
        expect(dbToFader(-200)).toBe(0)
        expect(levelToDb(0)).toBe(-90)
    })
})

describe("toUsualMix", () => {
    const sends = [
        { channelIndex: 1, level: 0.75, on: true }, // Dana (own) 0 dB
        { channelIndex: 3, level: 0.6, on: true }, // Sam -6 dB
        { channelIndex: 5, level: 0.7, on: false }, // Rae -2 dB, muted
        { channelIndex: 9, level: 0.7, on: true }, // not in use this week
    ]

    it("keeps own level absolute and the rest relative, keyed by person", () => {
        const part = toUsualMix(sends, room, snap, 1, "u-dana")
        expect(part).toEqual({
            meDb: 0,
            others: { "person:u-sam": { offsetDb: -6, on: true }, "person:c-rae": { offsetDb: -2, on: false } },
        })
    })

    it("skips sends the bridge could not read rather than saving them as zero", () => {
        const part = toUsualMix(sends, room, snap, 1, "u-dana", ["send_level:3:1"])
        expect(part?.others["person:u-sam"]).toBeUndefined()
    })

    it("an input used by nobody named is keyed by its house input id", () => {
        const s2 = { ...snap, people: { "p-vox": { name: "Dana", userId: "u-dana" } } }
        expect(toUsualMix(sends, room, s2, 1, "u-dana")?.others["input:in-gtr"]).toEqual({ offsetDb: -6, on: true })
    })
})

describe("merge and undo", () => {
    const from = { setlistId: "s1", bus: 1 }
    it("merges (keys absent this week kept), keeps five versions, and undo restores the last", () => {
        let mix: UsualMix | null = null
        for (let week = 0; week < 7; week++) {
            mix = mergeUsualMix(mix, "u-dana", { meDb: week, others: week === 0 ? { "input:x": { offsetDb: -3, on: true } } : { "person:u-sam": { offsetDb: -week, on: true } } }, from, week, `svc-${week}`)
        }
        expect(mix!.meDb).toBe(6)
        expect(mix!.others["input:x"]).toEqual({ offsetDb: -3, on: true })
        expect(mix!.history).toHaveLength(5)
        expect(mix!.history[0].meDb).toBe(5)
        const undone = undoUsualMix(mix!)!
        expect(undone.meDb).toBe(5)
        expect(undone.history).toHaveLength(4)
        expect(undone.savedServices).toEqual(mix!.savedServices)
        expect(undoUsualMix({ ...mix!, history: [] })).toBeNull()
    })

    it("a week with no input of the person's own keeps the stored meDb and the levels as read", () => {
        const prev = mergeUsualMix(null, "u-dana", { meDb: -4, others: { "person:u-sam": { offsetDb: -6, on: true } } }, from, 1, "svc-1")
        // Dana did not play: only Sam's send, read at -6 dB absolute.
        const part = toUsualMix([{ channelIndex: 3, level: 0.6, on: true }], room, snap, 1, "u-dana")!
        expect(part.noOwn).toBe(true)
        const next = mergeUsualMix(prev, "u-dana", part, from, 2, "svc-2")
        expect(next.meDb).toBe(-4)
        expect(next.others["person:u-sam"]).toEqual({ offsetDb: -2, on: true }) // -6 absolute against -4
    })
})

describe("resolveUsualMix", () => {
    const mix = { uid: "u-dana", meDb: 0, others: { "person:u-sam": { offsetDb: 8, on: true }, "input:in-gtr": { offsetDb: -20, on: true } } }

    it("person key wins over input key, levels are clamped to the ceiling, and new sources start off", () => {
        const r = resolveUsualMix(mix, room, snap, 1, { default: { send: 0.7, master: 0.7 } })
        const byCh = new Map(r.targets.map((t) => [t.ch, t]))
        expect(byCh.get(1)).toEqual({ ch: 1, level: 0.7, on: true }) // own 0 dB (0.75) clamped to 0.70
        expect(byCh.get(3)).toEqual({ ch: 3, level: 0.7, on: true }) // Sam +8 dB, person key, clamped
        expect(byCh.get(5)).toEqual({ ch: 5, level: 0, on: false }) // Rae never seen: off
        expect(byCh.has(9)).toBe(false) // not in use this week: untouched
        expect(r.newSources).toBe(1)
        expect(r.clamped).toBe(2)
    })

    it("wedgeSafe: false inputs always start off", () => {
        const r2 = testRoom()
        r2.patch.inputs = r2.patch.inputs.map((i) => (i.id === "in-gtr" ? { ...i, wedgeSafe: false } : i))
        const r = resolveUsualMix(mix, r2, snap, 1, undefined)
        expect(r.targets.find((t) => t.ch === 3)).toEqual({ ch: 3, level: 0, on: false })
        expect(r.wedgeUnsafe).toBe(1)
    })
})
