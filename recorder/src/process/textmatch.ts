/**
 * Port of `scripts/recordings/textmatch.py`: how well a stretch of text matches a
 * song title. Titles are Latin transliterations ("L'Cha Dodi Dmin .pdf"); a
 * transcript may spell the same words in Hebrew script or in other phonetics, so
 * a title is compared two ways: as cleaned Latin words, and as a consonant
 * skeleton that lines Hebrew script up with its transliteration (לכה דודי and
 * "L'cha Dodi" are both LKDD). Pure functions; no dependencies.
 */

/** Normalised Indel similarity (rapidfuzz `fuzz.ratio`): 2 * LCS / (len a + len b), 0..1. */
export function ratio(a: string, b: string): number {
    if (!a.length && !b.length) return 1
    if (!a.length || !b.length) return 0
    let prev = new Uint16Array(b.length + 1)
    let cur = new Uint16Array(b.length + 1)
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) cur[j] = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1])
        ;[prev, cur] = [cur, prev]
    }
    return (2 * prev[b.length]) / (a.length + b.length)
}

/** Best ratio of the shorter string against same-length windows of the longer (strided, so long text stays cheap). */
export function partialRatio(a: string, b: string): number {
    const [short, long] = a.length <= b.length ? [a, b] : [b, a]
    if (!short.length) return 0
    const n = short.length
    const step = Math.max(1, Math.floor(n / 4))
    let best = 0
    for (let i = 0; i + n <= long.length; i += step) best = Math.max(best, ratio(short, long.slice(i, i + n)))
    if (long.length > n) best = Math.max(best, ratio(short, long.slice(long.length - n)))
    if (long.length <= n) best = Math.max(best, ratio(short, long))
    return best
}

const NOISE_WORDS = new Set([
    "pdf", "musicxml", "mxl", "xml", "chart", "lead", "sheet", "v1", "v2", "v3", "final", "copy",
    "trad", "traditional", "major", "minor", "walkdown", "version", "arr", "key", "in",
])
const KEY_TOKEN = /^[a-g](#|b|m|min|maj)?$/i

/** Words sung in nearly every prayer: on their own they identify nothing. */
export const GENERIC_WORDS = new Set([
    "adonai", "elohim", "eloheinu", "baruch", "atah", "shabbat", "shalom", "amen", "hallelujah",
    "halleluyah", "yisrael", "melech", "olam", "hashem", "ki", "et", "el", "the", "a", "of",
    "kadosh", "bracha", "brachah", "habracha", "habrachah", "yah", "shema", "shma", "hallel", "mitzvah",
])

const stripMarks = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "")

/** "L'Cha Dodi Dmin .pdf" -> "lcha dodi"; "Shema (major).pdf" -> "shema". */
export function cleanTitle(title: string): string {
    let t = title.trim().replace(/\.(pdf|musicxml|mxl|xml|png|jpe?g)$/i, "")
    t = t.replace(/\([^)]*\)|\[[^\]]*\]/g, " ").replace(/_/g, "'")
    t = stripMarks(t).toLowerCase().replace(/['\u2019`]/g, "")
    let words = t.split(/[^a-z0-9]+/).filter(Boolean).filter((w) => !NOISE_WORDS.has(w) && !KEY_TOKEN.test(w))
    if (words.length && /^[a-g](min|maj|m)$/.test(words[words.length - 1])) words = words.slice(0, -1)
    return words.join(" ")
}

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
const HEB_RANGE = /[\u0590-\u05ff]/

/** Consonant skeleton shared by Hebrew script and its Latin transliteration. */
export function skeleton(text: string): string {
    const out: string[] = []
    for (const word of text.toLowerCase().split(/\s+/)) {
        if (!word) continue
        let sk = ""
        if (HEB_RANGE.test(word)) {
            for (const c of word) sk += HEB[c] ?? ""
        } else {
            const w = word.replace(/[^a-z]/g, "").replace(/([a-z])\1/g, "$1")
            for (let i = 0; i < w.length; ) {
                const hit = LAT.find(([src]) => w.startsWith(src, i))
                if (hit) {
                    sk += hit[1]
                    i += hit[0].length
                } else i++ // vowels, h, y
            }
        }
        if (sk) out.push(sk)
    }
    return out.join(" ")
}

export function latinText(text: string): string {
    const t = stripMarks(text.toLowerCase()).replace(/['\u2019`]/g, "")
    return t.split(/[^a-z0-9\u0590-\u05ff]+/).filter(Boolean).join(" ")
}

function windowBest(needle: string, hayWords: string[]): number {
    if (!needle || !hayWords.length) return 0
    const n = needle.split(" ").length
    let best = 0
    for (const size of new Set([Math.max(1, n - 1), n, n + 1])) {
        for (let i = 0; i < Math.max(1, hayWords.length - size + 1); i++) best = Math.max(best, ratio(needle, hayWords.slice(i, i + size).join(" ")))
    }
    return best
}

function scoreClean(ct: string, text: string): number {
    const lt = latinText(text)
    if (partialRatio(ct, lt) < 0.6 && partialRatio(skeleton(ct), skeleton(text)) < 0.6) return 0
    const lat = windowBest(ct, lt.split(" "))
    const skT = skeleton(ct)
    let ske = 0
    if (skT.replace(/ /g, "").length >= 3) ske = windowBest(skT, skeleton(text).split(" ")) * 0.95
    const damp = Math.min(1, 0.6 + 0.05 * ct.replace(/ /g, "").length)
    return Math.round(Math.max(lat, ske) * damp * 1000) / 1000
}

/** A title longer than this (after cleaning) is cut: matching cost grows with its square. */
export const MAX_TITLE_CHARS = 80

/** 0..1: how clearly `text` contains the song's title. */
export function titleScore(title: string, text: string): number {
    const ct = cleanTitle(title).slice(0, MAX_TITLE_CHARS).trim()
    if (!ct || !text.trim()) return 0
    const words = ct.split(" ")
    const head = words.slice(0, -1)
    if (words.length >= 2 && words[0].length >= 4 && !head.every((w) => GENERIC_WORDS.has(w))) {
        // "Lechu Goldman": a trailing composer name is often outside the parentheses.
        return Math.max(scoreClean(ct, text), 0.95 * scoreClean(head.join(" "), text))
    }
    return scoreClean(ct, text)
}
