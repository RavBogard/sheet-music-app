/**
 * Service recording D1: the archive's in-browser search. Pure (no server
 * imports): the page ships it with the index.
 *
 * Spelling variants fold by the same consonant-skeleton rule the recording
 * cutter uses (scripts/recordings/textmatch.py): Hebrew script and its Latin
 * transliterations land on one skeleton (L'cha, Lecha, Lekha, לכה → LK), plus
 * a short alias list for words a skeleton cannot join.
 */
import type { ArchiveIndexEntry } from "./types"

const HEB: Record<string, string> = {
    א: "", ב: "B", ג: "G", ד: "D", ה: "", ו: "", ז: "Z", ח: "K", ט: "T", י: "",
    כ: "K", ך: "K", ל: "L", מ: "M", ם: "M", נ: "N", ן: "N", ס: "S", ע: "", פ: "P",
    ף: "P", צ: "Z", ץ: "Z", ק: "K", ר: "R", ש: "S", ת: "T",
}
const LAT: Array<[string, string]> = [
    ["tz", "Z"], ["ts", "Z"], ["sh", "S"], ["ch", "K"], ["kh", "K"], ["ph", "P"], ["th", "T"],
    ["ck", "K"], ["c", "K"], ["q", "K"], ["k", "K"], ["x", "KS"], ["v", "B"], ["w", ""], ["f", "P"],
    ["j", "G"], ["b", "B"], ["d", "D"], ["g", "G"], ["l", "L"], ["m", "M"], ["n", "N"], ["p", "P"],
    ["r", "R"], ["s", "S"], ["t", "T"], ["z", "Z"],
]

const HEBREW_RE = /[\u0590-\u05ff]/

/** Consonant skeleton of one word (lowercased), shared by Hebrew script and Latin spellings. */
export function skeletonWord(word: string): string {
    word = word.toLowerCase()
    if (HEBREW_RE.test(word)) {
        let out = ""
        for (const c of word) out += HEB[c] ?? ""
        return out
    }
    const w = word.replace(/[^a-z]/g, "").replace(/([a-z])\1/g, "$1")
    let sk = ""
    let i = 0
    while (i < w.length) {
        const hit = LAT.find(([src]) => w.startsWith(src, i))
        if (hit) {
            sk += hit[1]
            i += hit[0].length
        } else i += 1 // vowels, h, y
    }
    return sk
}

/** Lowercase, accents and apostrophes removed, words split on anything else. */
export function words(text: string): string[] {
    const t = text
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .toLowerCase()
        .replace(/['\u2019`]/g, "")
    return t.split(/[^a-z0-9\u0590-\u05ff]+/).filter(Boolean)
}

/** Groups of words that mean one thing but share no skeleton. A query word expands to its whole group. */
export const ALIAS_GROUPS: string[][] = [
    ["bnei", "bnai", "bene", "benei", "bar", "bat", "mitzvah", "mitzvot"],
    ["shabbat", "shabbos", "shabbath"],
    ["friday", "erev", "fri"],
    ["saturday", "morning", "sat"],
    ["sermon", "drasha", "derasha", "teaching", "talk"],
]

function expand(token: string): string[] {
    for (const g of ALIAS_GROUPS) if (g.includes(token)) return g
    return [token]
}

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"]

/** The words a service is searched by: name, service type, date (ISO, month name, year) and song titles. */
export function searchWords(e: Pick<ArchiveIndexEntry, "name" | "eventDate" | "serviceType" | "songs">): string[] {
    const m = Number(e.eventDate.slice(5, 7))
    const month = m >= 1 && m <= 12 ? MONTHS[m - 1] : ""
    return [
        ...words(e.name),
        ...words(e.serviceType ?? ""),
        ...words(e.songs.join(" ")),
        e.eventDate,
        e.eventDate.slice(0, 4),
        month,
        month.slice(0, 3),
    ].filter(Boolean)
}

/** True when every query word matches some word of the entry (letters exactly, or by skeleton). */
export function matchesQuery(entry: ArchiveIndexEntry, query: string): boolean {
    // A full or partial ISO date in the query ("2026-12", "2026-12-04") must start the service's date.
    const dates = query.match(/\d{4}-\d{2}(-\d{2})?/g) ?? []
    if (!dates.every((d) => entry.eventDate.startsWith(d))) return false
    const qs = words(query.replace(/\d{4}-\d{2}(-\d{2})?/g, " "))
    if (qs.length === 0) return true
    const ws = searchWords(entry)
    const sks = ws.map(skeletonWord)
    return qs.every((q) => {
        for (const variant of expand(q)) {
            if (ws.some((w) => w.startsWith(variant))) return true
            const sk = skeletonWord(variant)
            // A skeleton of two letters or more may start a word's skeleton ("lecha" finds "L'cha Dodi").
            if (sk.length >= 2 && sks.some((s) => s.startsWith(sk))) return true
        }
        return false
    })
}

export function filterIndex(
    entries: ArchiveIndexEntry[],
    opts: { query: string; year: number | null; serviceType: string | null },
): ArchiveIndexEntry[] {
    return entries.filter(
        (e) =>
            (opts.year === null || e.year === opts.year) &&
            (opts.serviceType === null || e.serviceType === opts.serviceType) &&
            matchesQuery(e, opts.query),
    )
}
