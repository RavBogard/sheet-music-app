import { describe, expect, it } from "vitest"

import { filterIndex, matchesQuery, skeletonWord } from "../fold"
import type { ArchiveIndexEntry } from "../types"

const e = (over: Partial<ArchiveIndexEntry>): ArchiveIndexEntry => ({
    id: "srec-1",
    name: "Friday night",
    eventDate: "2026-12-04",
    year: 2026,
    serviceType: "friday_night",
    songs: ["L'cha Dodi", "Shalom Rav"],
    ...over,
})

describe("archive search folding", () => {
    it("joins spelling variants and Hebrew script by consonant skeleton", () => {
        const sk = ["Lecha", "L'cha", "Lekha", "לכה"].map(skeletonWord)
        expect(new Set(sk).size).toBe(1)
    })

    it("finds a song by any spelling, by date, by month name and by service name", () => {
        const entry = e({})
        for (const q of ["lecha dodi", "Lekha", "לכה דודי", "2026-12-04", "december", "dec 2026", "friday"]) expect(matchesQuery(entry, q), q).toBe(true)
        for (const q of ["adon olam", "2025", "january"]) expect(matchesQuery(entry, q), q).toBe(false)
    })

    it("every word must match; an empty query matches all", () => {
        expect(matchesQuery(e({}), "shalom nothing")).toBe(false)
        expect(matchesQuery(e({}), "   ")).toBe(true)
    })

    it("an alias group joins words a skeleton cannot", () => {
        expect(matchesQuery(e({ name: "B'nei Mitzvah of Sam" }), "bar mitzvah")).toBe(true)
    })

    it("filters by year and kind together with the query", () => {
        const a = e({ id: "a" })
        const b = e({ id: "b", year: 2025, eventDate: "2025-03-01", serviceType: "shabbat_morning" })
        expect(filterIndex([a, b], { query: "", year: 2025, serviceType: null }).map((x) => x.id)).toEqual(["b"])
        expect(filterIndex([a, b], { query: "", year: null, serviceType: "friday_night" }).map((x) => x.id)).toEqual(["a"])
        expect(filterIndex([a, b], { query: "adon olam", year: 2025, serviceType: null })).toEqual([])
    })
})
