import type { PositionItem, StageItem, StagePerson } from "@/types/stage"
import { positionLabel } from "./derive"

/**
 * Stage maps — who stands where, filled from the setlist's own record of who
 * is playing (its `musicians` and the scheduling assignments). A position is
 * filled only when exactly one not-yet-placed person's instrument matches its
 * instrument or role. No match: left empty and reported. Several matches: left
 * empty and reported with the candidates, for the author to choose. It never
 * guesses.
 */

export interface PersonCandidate {
    name: string
    instrument?: string
    userId?: string
    contactId?: string
    source: "musicians" | "assignment"
}

export interface FillReport {
    filled: Array<{ itemId: string; role: string; name: string; source: PersonCandidate["source"] | "kept" }>
    unfilled: Array<{ itemId: string; role: string }>
    ambiguous: Array<{ itemId: string; role: string; candidates: string[] }>
    /** People on the setlist who were not placed at any position. */
    unplaced: Array<{ name: string; instrument?: string }>
}

const SYNONYMS: Array<[RegExp, string]> = [
    [/\b(vocals?|voice|singer|vox|vocal lead|lead vocals?|cantor|song leader)\b/, "vocals"],
    [/\b(keys|keyboards?|piano|synth|organ)\b/, "keys"],
    [/\b(electric bass|bass guitar|upright bass|double bass|bass)\b/, "bass"],
    [/\b(drums?|drum kit|kit|cajon|percussion)\b/, "drums"],
    [/\b(acoustic guitar|electric guitar|guitars?)\b/, "guitar"],
    [/\b(violin|fiddle)\b/, "violin"],
    [/\b(sax|saxophone)\b/, "sax"],
]

/** A canonical instrument word for loose role/instrument text ("acoustic_guitar" -> "guitar"). */
export function canonicalInstrument(raw: string | undefined): string {
    if (!raw) return ""
    const s = raw.toLowerCase().replace(/[_\-/]+/g, " ").replace(/\s+/g, " ").trim()
    for (const [re, canon] of SYNONYMS) if (re.test(s)) return canon
    return s
}

function keysOf(p: PositionItem): Set<string> {
    const out = new Set<string>()
    for (const t of [p.instrument, p.role]) {
        const c = canonicalInstrument(t)
        if (c) out.add(c)
    }
    return out
}

function dedupe(people: PersonCandidate[]): PersonCandidate[] {
    const seen = new Map<string, PersonCandidate>()
    for (const p of people) {
        const key = p.userId ? `u:${p.userId}` : `n:${p.name.trim().toLowerCase()}`
        const was = seen.get(key)
        if (!was) seen.set(key, p)
        else if (!was.instrument && p.instrument) seen.set(key, { ...was, instrument: p.instrument })
    }
    return [...seen.values()]
}

/**
 * Fill `people` for the positions in `items`. `existing` entries for positions
 * that still exist are kept as they are (an author's choice wins).
 */
export function fillPeople(
    items: StageItem[],
    candidatesIn: PersonCandidate[],
    existing: Record<string, StagePerson> = {},
): { people: Record<string, StagePerson>; report: FillReport } {
    const positions = items.filter((i): i is PositionItem => i.kind === "position")
    const candidates = dedupe(candidatesIn.filter((c) => c.name && c.name.trim()))
    const people: Record<string, StagePerson> = {}
    const report: FillReport = { filled: [], unfilled: [], ambiguous: [], unplaced: [] }
    const used = new Set<PersonCandidate>()

    const matches = (c: PersonCandidate, p: PersonCandidate | StagePerson) =>
        ("userId" in p && p.userId && c.userId === p.userId) || c.name.trim().toLowerCase() === p.name.trim().toLowerCase()

    for (const p of positions) {
        const kept = existing[p.id]
        if (kept?.name) {
            people[p.id] = kept
            report.filled.push({ itemId: p.id, role: positionLabel(p), name: kept.name, source: "kept" })
            for (const c of candidates) if (matches(c, kept)) used.add(c)
        }
    }
    for (const p of positions) {
        if (people[p.id]) continue
        const keys = keysOf(p)
        const hits = candidates.filter((c) => !used.has(c) && keys.has(canonicalInstrument(c.instrument)))
        if (hits.length === 1) {
            const c = hits[0]
            used.add(c)
            const person: StagePerson = { name: c.name }
            if (c.userId) person.userId = c.userId
            if (c.contactId) person.contactId = c.contactId
            people[p.id] = person
            report.filled.push({ itemId: p.id, role: positionLabel(p), name: c.name, source: c.source })
        } else if (hits.length > 1) {
            report.ambiguous.push({ itemId: p.id, role: positionLabel(p), candidates: hits.map((h) => h.name) })
        } else {
            report.unfilled.push({ itemId: p.id, role: positionLabel(p) })
        }
    }
    // A person named for several ambiguous positions is still unplaced.
    for (const c of candidates) {
        if (!used.has(c)) report.unplaced.push({ name: c.name, ...(c.instrument ? { instrument: c.instrument } : {}) })
    }
    return { people, report }
}
