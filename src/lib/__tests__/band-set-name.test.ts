import { describe, expect, it } from "vitest"
import { bandCloneName } from "@/lib/band-set-name"

const DEC_19 = new Date(2026, 11, 19, 20)

describe("bandCloneName", () => {
    it.each([
        ["River Room", "River Room — Dec 19"],
        ["River Room — Dec 12", "River Room — Dec 19"],
        ["River Room - December 12, 2026", "River Room — Dec 19"],
        ["River Room, Saturday, December 12th", "River Room — Dec 19"],
        ["River Room (12/12/26)", "River Room — Dec 19"],
        ["River Room 2026-12-12", "River Room — Dec 19"],
        ["12.12.2026", "Dec 19"],
        // Not dates: kept whole.
        ["Live 24/7", "Live 24/7 — Dec 19"],
        ["Set 1.2", "Set 1.2 — Dec 19"],
        ["Mayfair 4", "Mayfair 4 — Dec 19"],
        ["Dec 12 at River Room", "Dec 12 at River Room — Dec 19"],
    ])("%s → %s", (source, expected) => {
        expect(bandCloneName(source, DEC_19)).toBe(expected)
    })
})
