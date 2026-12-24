/**
 * Checks a MusicXML score before it is stored as a chart's source.
 *
 * A source is something the band may transpose and play from, so the rule is
 * the same as for the MuseScore converter: every bar must add up, in every
 * part, or the file is refused. The check knows nothing about what the music
 * should be; it only catches a reading that is not self-consistent.
 */

import { XMLParser } from "fast-xml-parser"
import { toTree, type Node, type RawNode } from "@/lib/musescore/mscx-to-musicxml"

export interface MusicXmlStats {
    parts: number
    partNames: string[]
    measures: number
    notes: number
    lyrics: number
    chordSymbols: number
    /** Key signature of the first part's first measure, in fifths. */
    fifths: number | null
}

export type MusicXmlCheck =
    | { ok: true; stats: MusicXmlStats }
    | { ok: false; errors: string[]; stats?: MusicXmlStats }

const EPS = 1e-6
const kids = (n: Node, tag: string): Node[] => n.kids.filter((k) => k.tag === tag)
const kid = (n: Node | undefined, tag: string): Node | undefined => n?.kids.find((k) => k.tag === tag)
const num = (n: Node | undefined): number => Number(n?.text.trim() ?? "")

export function checkMusicXml(xml: string): MusicXmlCheck {
    if (xml.startsWith("PK")) {
        return { ok: false, errors: ["This is a compressed MusicXML file (.mxl). Send the uncompressed .musicxml text."] }
    }
    let tree: Node[]
    try {
        const parser = new XMLParser({
            preserveOrder: true,
            ignoreAttributes: false,
            attributeNamePrefix: "@_",
            trimValues: false,
            parseTagValue: false,
            parseAttributeValue: false,
        })
        tree = toTree(parser.parse(xml) as RawNode[])
    } catch {
        return { ok: false, errors: ["The file is not readable XML."] }
    }
    const root = tree.find((n) => n.tag === "score-partwise")
    if (!root) {
        return { ok: false, errors: ["This is not an uncompressed MusicXML score (no score-partwise element)."] }
    }

    const names = new Map<string, string>()
    for (const sp of kids(kid(root, "part-list") ?? root, "score-part")) {
        names.set(sp.attrs.id ?? "", kid(sp, "part-name")?.text.trim() || sp.attrs.id || "")
    }
    const parts = kids(root, "part")
    if (parts.length === 0) return { ok: false, errors: ["The score has no parts."] }

    const errors: string[] = []
    const stats: MusicXmlStats = {
        parts: parts.length,
        partNames: parts.map((p) => names.get(p.attrs.id ?? "") ?? p.attrs.id ?? ""),
        measures: 0,
        notes: 0,
        lyrics: 0,
        chordSymbols: 0,
        fifths: null,
    }
    /** Length of each measure in quarter notes, per part. */
    const lengths: number[][] = []

    parts.forEach((part, pi) => {
        const label = stats.partNames[pi] || `part ${pi + 1}`
        const measures = kids(part, "measure")
        if (measures.length === 0) errors.push(`${label} has no measures.`)
        let divisions = 0
        let nominal: number | null = null
        const own: number[] = []

        measures.forEach((m, mi) => {
            const no = m.attrs.number ?? String(mi + 1)
            let pos = 0
            let reach = 0
            for (const el of m.kids) {
                if (el.tag === "attributes") {
                    const d = kid(el, "divisions")
                    if (d) divisions = num(d)
                    const time = kid(el, "time")
                    if (time) {
                        const beats = kid(time, "beats")?.text.trim() ?? ""
                        const type = num(kid(time, "beat-type"))
                        const total = beats.split("+").reduce((a, b) => a + Number(b), 0)
                        nominal = total > 0 && type > 0 ? (total * 4) / type : null
                    }
                    const f = kid(kid(el, "key"), "fifths")
                    if (f && pi === 0 && stats.fifths === null) stats.fifths = num(f)
                    continue
                }
                if (el.tag === "harmony") {
                    stats.chordSymbols++
                    continue
                }
                if (el.tag !== "note" && el.tag !== "backup" && el.tag !== "forward") continue
                const dur = kid(el, "duration")
                if (el.tag === "note") {
                    const grace = !!kid(el, "grace")
                    if (!kid(el, "rest")) stats.notes++
                    stats.lyrics += kids(el, "lyric").length
                    if (grace || kid(el, "chord")) continue
                }
                if (!dur || !(num(dur) >= 0) || !(divisions > 0)) {
                    errors.push(`${label}, measure ${no}: a ${el.tag} has no usable duration.`)
                    continue
                }
                const q = num(dur) / divisions
                pos += el.tag === "backup" ? -q : q
                if (pos < -EPS) errors.push(`${label}, measure ${no}: a backup goes before the start of the bar.`)
                reach = Math.max(reach, pos)
            }
            own.push(reach)
            if (nominal !== null) {
                const edge = mi === 0 || mi === measures.length - 1
                if (reach > nominal + EPS) {
                    errors.push(`${label}, measure ${no}: holds ${fmt(reach)} beats, the time signature allows ${fmt(nominal)}.`)
                } else if (reach < nominal - EPS && m.attrs.implicit !== "yes" && !edge) {
                    errors.push(
                        `${label}, measure ${no}: holds ${fmt(reach)} beats of ${fmt(nominal)}. Mark the measure implicit="yes" if it is meant to be short.`,
                    )
                }
            }
        })
        lengths.push(own)
    })

    stats.measures = lengths[0]?.length ?? 0
    for (let pi = 1; pi < lengths.length; pi++) {
        const label = stats.partNames[pi] || `part ${pi + 1}`
        if (lengths[pi].length !== lengths[0].length) {
            errors.push(`${label} has ${lengths[pi].length} measures; ${stats.partNames[0] || "part 1"} has ${lengths[0].length}.`)
            continue
        }
        lengths[pi].forEach((len, mi) => {
            if (Math.abs(len - lengths[0][mi]) > EPS) {
                errors.push(`${label}, measure ${mi + 1}: ${fmt(len)} beats, but ${fmt(lengths[0][mi])} in the first part.`)
            }
        })
    }
    if (stats.notes === 0) errors.push("The score has no notes.")

    return errors.length ? { ok: false, errors: errors.slice(0, 20), stats } : { ok: true, stats }
}

/** Quarter-note beats, without float noise. */
function fmt(n: number): string {
    return String(Math.round(n * 1000) / 1000)
}
