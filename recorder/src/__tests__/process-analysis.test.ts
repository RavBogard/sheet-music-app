// @vitest-environment node
import { describe, expect, it } from "vitest"

import { analyse, type AnalysisConfig, type AnalysisInput } from "../process/analysis"
import type { BriefCue, BriefRow, ServiceBrief } from "../wire"

/**
 * Synthetic level data: channels 1 lectern, 2 piano (band), 3 vocal. Seconds are given as
 * [from, to, channel] spans of "loud" (-20 dB); everything else is silence (-120).
 */
const START = Date.parse("2026-12-11T20:00:00Z")
const cfg: AnalysisConfig = { activeDb: -50, bandChannels: [2], vocalChannels: [3], lecternChannels: [1], liveMin: 0.7, teachingMinSec: 240, shortTeachingMinSec: 45 }

function levels(dur: number, spans: Array<[number, number, number]>): Map<number, number[]> {
    const m = new Map<number, number[]>([1, 2, 3].map((c) => [c, new Array<number>(dur).fill(-120)]))
    for (const [a, z, c] of spans) for (let t = a; t < z; t++) m.get(c)![t] = -20
    return m
}

const rows: BriefRow[] = [
    { trackId: "t1", title: "Lecha Dodi", type: "song", songId: "s1" },
    { trackId: "t2", title: "Adon Olam", type: "song" },
    { trackId: "t3", title: "Shalom Rav", type: "song", songId: "s3" },
]
const brief = (over: Partial<ServiceBrief> = {}): ServiceBrief => ({ v: 1, rows, ...over })
const cue = (sec: number, title: string, kind: "prayer" | "other" = "other"): BriefCue => ({ atMs: START + sec * 1000, title, kind })

function input(spans: Array<[number, number, number]>, dur: number, over: Partial<AnalysisInput> = {}): AnalysisInput {
    return { durationSec: dur, startedAtMs: START, eventDate: "2026-12-11", levels: levels(dur, spans), cfg, brief: brief(), cues: [], transcript: null, ...over }
}

// three songs of 60 s with 5 s gaps; then a 5 min talk; then quiet
const SONGS: Array<[number, number, number]> = [[5, 65, 2], [70, 130, 2], [135, 195, 2]]

describe("finding the parts", () => {
    it("with no title evidence, songs are placed by setlist order and all held", () => {
        const r = analyse(input(SONGS, 200))
        expect(r.items.map((i) => i.title)).toEqual(["Lecha Dodi", "Adon Olam", "Shalom Rav"])
        expect(r.items.every((i) => i.status === "held")).toBe(true)
        expect(r.items[0]).toMatchObject({ trackId: "t1", songId: "s1" })
        expect(r.items[1].songId).toBeUndefined() // only when the brief gave it
    })

    it("cue times that name the setlist rows make confident items live", () => {
        const r = analyse(input(SONGS, 200, { cues: [cue(5, "Lecha Dodi"), cue(70, "Adon Olam"), cue(135, "Shalom Rav")] }))
        expect(r.items.map((i) => i.status)).toEqual(["live", "live", "live"])
        expect(r.items.every((i) => i.confidence >= 0.7 && i.confidence <= 1)).toBe(true)
        expect(r.chapters.map((c) => c.title)).toEqual(["Lecha Dodi", "Adon Olam", "Shalom Rav"])
        expect(r.chapters[0]).toMatchObject({ kind: "song", trackId: "t1" })
    })

    it("a transcript naming the title is evidence too (and never appears in any result)", () => {
        const text = "SECRETWORDS then we sang lecha dodi together"
        const r = analyse(input(SONGS, 200, { transcript: [{ startSec: 10, endSec: 40, text }] }))
        expect(r.items[0]).toMatchObject({ title: "Lecha Dodi", status: "live" })
        expect(JSON.stringify(r)).not.toContain("SECRETWORDS")
    })

    it("any out-of-order title hit forces held", () => {
        // played order is Shalom Rav, Adon Olam, Lecha Dodi: reversed against the setlist
        const r = analyse(input(SONGS, 200, { cues: [cue(5, "Shalom Rav"), cue(70, "Adon Olam"), cue(135, "Lecha Dodi")] }))
        const by = Object.fromEntries(r.items.map((i) => [i.title, i]))
        expect(by["Shalom Rav"]).toMatchObject({ status: "held" })
        expect(by["Shalom Rav"].reason).toContain("out of setlist order")
        expect(r.items.filter((i) => i.reason.includes("out of setlist order")).every((i) => i.status === "held")).toBe(true)
        // placed where it was heard
        expect(by["Shalom Rav"].startSec).toBeLessThan(by["Lecha Dodi"].startSec)
    })

    it("without a brief everything is a chapter by activity only, and no song item exists", () => {
        const r = analyse(input(SONGS, 200, { brief: null }))
        expect(r.items).toEqual([])
        expect(r.chapters.map((c) => c.title)).toEqual(["Music", "Music", "Music"])
        expect(r.chapters.every((c) => c.kind === "other")).toBe(true)
    })

    it("a row that is not a song is not aligned to music", () => {
        const r = analyse(input(SONGS, 200, { brief: brief({ rows: [{ trackId: "r1", title: "Kiddush", type: "other" }, ...rows] }) }))
        expect(r.items.map((i) => i.title)).not.toContain("Kiddush")
    })
})

describe("teachings", () => {
    const talk = (a: number, z: number): Array<[number, number, number]> => [[a, z, 1]]

    it("lectern speech of 4 minutes or more with the band quiet is a sermon, titled kind plus date, speaker only from the brief", () => {
        const r = analyse(input([...SONGS, ...talk(200, 500)], 520, { brief: brief({ speaker: "Rabbi Example" }) }))
        const t = r.items.find((i) => i.kind === "teaching")!
        expect(t).toMatchObject({ teachingKind: "sermon", title: "Sermon 2026-12-11", status: "live", speaker: "Rabbi Example" })
        expect(r.chapters.some((c) => c.kind === "teaching" && c.title === "Sermon 2026-12-11")).toBe(true)
    })

    it("never guesses a speaker: none in the brief, none on the item", () => {
        const r = analyse(input(talk(10, 300), 320))
        expect(r.items[0].speaker).toBeUndefined()
    })

    it("a B'nei Mitzvah service types the long ones as speeches", () => {
        const r = analyse(input(talk(10, 300), 320, { brief: brief({ serviceType: "bnei_mitzvah" }) }))
        expect(r.items[0]).toMatchObject({ teachingKind: "bnei_mitzvah" })
    })

    it("45 seconds to 4 minutes is a short teaching; under 45 seconds is nothing", () => {
        expect(analyse(input(talk(10, 130), 150)).items[0]).toMatchObject({ kind: "teaching", teachingKind: "short", title: "Short teaching 2026-12-11" })
        expect(analyse(input(talk(10, 50), 60)).items).toEqual([])
        expect(analyse(input(talk(10, 56), 70)).items[0]).toMatchObject({ teachingKind: "short" }) // 46 s
    })

    it("speech inside a prayer cue is not a teaching", () => {
        const r = analyse(input(talk(10, 300), 320, { cues: [cue(5, "Barchu", "prayer")] }))
        expect(r.items.filter((i) => i.kind === "teaching")).toEqual([])
        expect(r.chapters.map((c) => c.title)).toEqual(["Spoken"])
    })

    it("talk over a playing band is not a teaching", () => {
        const r = analyse(input([...talk(10, 300), [10, 300, 2]], 320))
        expect(r.items.filter((i) => i.kind === "teaching")).toEqual([])
    })

    it("short pauses do not split one talk", () => {
        const r = analyse(input([...talk(10, 120), ...talk(130, 300)], 320))
        const t = r.items.filter((i) => i.kind === "teaching")
        expect(t.length).toBe(1)
        expect(t[0].teachingKind).toBe("sermon")
    })

    it("the thresholds are config", () => {
        const r = analyse(input(talk(10, 130), 150, { cfg: { ...cfg, teachingMinSec: 100 } }))
        expect(r.items[0].teachingKind).toBe("sermon")
    })
})
