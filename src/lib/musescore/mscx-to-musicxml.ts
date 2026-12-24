/**
 * MuseScore (.mscx, versions 3 and 4) to MusicXML.
 *
 * This replaces the first converter, an XSLT sheet that dropped lyrics, dots,
 * ties and the key signature and gave every eighth note the length of a
 * quarter. A chart that went through it could not be played from.
 *
 * Rule of this module: convert faithfully or refuse. After building the
 * MusicXML it checks that every bar adds up to its length. If one does not,
 * or the file uses something that changes note lengths in a way this code
 * does not understand, it throws `MuseScoreConversionError` and nothing is
 * stored. Things that are only left out (slurs, hairpins) are listed in
 * `warnings`.
 */

import { XMLParser } from "fast-xml-parser"

export class MuseScoreConversionError extends Error {
    constructor(message: string) {
        super(message)
        this.name = "MuseScoreConversionError"
    }
}

export interface MscxConversion {
    musicXml: string
    /** Things left out or approximated. Never anything that changes notes or rhythm. */
    warnings: string[]
    measures: number
    parts: number
}

// ── A small ordered XML tree ────────────────────────────────────────────

export interface Node {
    tag: string
    attrs: Record<string, string>
    kids: Node[]
    text: string
}

export type RawNode = Record<string, unknown>

export function toTree(raw: RawNode[]): Node[] {
    const out: Node[] = []
    for (const item of raw) {
        const attrs: Record<string, string> = {}
        const rawAttrs = item[":@"] as Record<string, unknown> | undefined
        if (rawAttrs) {
            for (const [k, v] of Object.entries(rawAttrs)) attrs[k.replace(/^@_/, "")] = String(v)
        }
        for (const [tag, value] of Object.entries(item)) {
            if (tag === ":@" || tag === "#text") continue
            const kidsRaw = Array.isArray(value) ? (value as RawNode[]) : []
            const text = kidsRaw
                .filter((k) => "#text" in k)
                .map((k) => String(k["#text"]))
                .join("")
            out.push({ tag, attrs, kids: toTree(kidsRaw.filter((k) => !("#text" in k))), text })
        }
    }
    return out
}

const child = (n: Node | undefined, tag: string): Node | undefined => n?.kids.find((k) => k.tag === tag)
const children = (n: Node | undefined, tag: string): Node[] => n?.kids.filter((k) => k.tag === tag) ?? []
const textOf = (n: Node | undefined, tag: string): string | undefined => child(n, tag)?.text.trim()

/** All text under a node, with markup such as <font/> and <sym> removed. */
function plainText(n: Node | undefined): string {
    if (!n) return ""
    const inner = n.kids.filter((k) => k.tag !== "sym").map(plainText).join("")
    return (n.text + inner).replace(/\s+/g, " ").trim()
}

const esc = (s: string): string =>
    s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

// ── Music helpers ───────────────────────────────────────────────────────

/** Length of each note value in quarter notes. */
const QUARTERS: Record<string, number> = {
    long: 16,
    breve: 8,
    whole: 4,
    half: 2,
    quarter: 1,
    eighth: 0.5,
    "16th": 0.25,
    "32nd": 0.125,
    "64th": 0.0625,
    "128th": 0.03125,
}

const GRACE_TAGS = [
    "acciaccatura",
    "appoggiatura",
    "grace4",
    "grace8",
    "grace16",
    "grace32",
    "grace8after",
    "grace16after",
    "grace32after",
]

const TPC_STEPS = ["F", "C", "G", "D", "A", "E", "B"]
const STEP_SEMITONE: Record<string, number> = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }

/** MuseScore's tonal pitch class (-1 = Fbb, 14 = C, 33 = B##) to a note name. */
function tpcToStepAlter(tpc: number): { step: string; alter: number } {
    const i = tpc + 1
    return { step: TPC_STEPS[((i % 7) + 7) % 7], alter: Math.floor(i / 7) - 2 }
}

function parseFraction(s: string | undefined): number | undefined {
    if (!s) return undefined
    const m = /^(-?\d+)\/(\d+)$/.exec(s.trim())
    if (!m) return undefined
    return Number(m[1]) / Number(m[2])
}

const CLEFS: Record<string, { sign: string; line: number; octave?: number }> = {
    G: { sign: "G", line: 2 },
    G8vb: { sign: "G", line: 2, octave: -1 },
    G8va: { sign: "G", line: 2, octave: 1 },
    G15mb: { sign: "G", line: 2, octave: -2 },
    G15ma: { sign: "G", line: 2, octave: 2 },
    F: { sign: "F", line: 4 },
    F8vb: { sign: "F", line: 4, octave: -1 },
    F8va: { sign: "F", line: 4, octave: 1 },
    C1: { sign: "C", line: 1 },
    C2: { sign: "C", line: 2 },
    C3: { sign: "C", line: 3 },
    C4: { sign: "C", line: 4 },
    PERC: { sign: "percussion", line: 2 },
    PERC2: { sign: "percussion", line: 2 },
    TAB: { sign: "TAB", line: 5 },
}

const DYNAMICS = new Set(["pppp", "ppp", "pp", "p", "mp", "mf", "f", "ff", "fff", "ffff", "sf", "sfz", "fp", "fz", "rfz", "sfp"])

/** Chord-symbol suffix as typed in MuseScore to the MusicXML chord kind. */
function harmonyKind(nameRaw: string): string | undefined {
    const name = nameRaw.replace(/\s+/g, "").replace(/[()]/g, "")
    const lower = name.toLowerCase()
    const isMajorWord = /^(maj|ma|major)/.test(lower) || name.startsWith("M") || name.startsWith("Δ") || name.startsWith("^")
    const rest = lower.replace(/^(major|maj|ma)/, "").replace(/^[Δ^]/, "")
    if (name === "" || lower === "maj" || lower === "major" || name === "M") return "major"
    if (isMajorWord) {
        const after = name.startsWith("M") && !/^(maj|ma)/.test(lower) ? lower.slice(1) : rest
        if (after === "7") return "major-seventh"
        if (after === "9") return "major-ninth"
        if (after === "11") return "major-11th"
        if (after === "13") return "major-13th"
        if (after === "6") return "major-sixth"
        return undefined
    }
    const table: Record<string, string> = {
        m: "minor",
        mi: "minor",
        min: "minor",
        "-": "minor",
        "7": "dominant",
        "9": "dominant-ninth",
        "11": "dominant-11th",
        "13": "dominant-13th",
        "6": "major-sixth",
        m6: "minor-sixth",
        mi6: "minor-sixth",
        min6: "minor-sixth",
        m7: "minor-seventh",
        mi7: "minor-seventh",
        min7: "minor-seventh",
        "-7": "minor-seventh",
        m9: "minor-ninth",
        mi9: "minor-ninth",
        min9: "minor-ninth",
        m11: "minor-11th",
        m13: "minor-13th",
        mmaj7: "major-minor",
        mma7: "major-minor",
        dim: "diminished",
        o: "diminished",
        dim7: "diminished-seventh",
        o7: "diminished-seventh",
        m7b5: "half-diminished",
        mi7b5: "half-diminished",
        min7b5: "half-diminished",
        "ø": "half-diminished",
        "ø7": "half-diminished",
        "0": "half-diminished",
        aug: "augmented",
        "+": "augmented",
        aug7: "augmented-seventh",
        "+7": "augmented-seventh",
        "7#5": "augmented-seventh",
        sus: "suspended-fourth",
        sus4: "suspended-fourth",
        sus2: "suspended-second",
        "5": "power",
    }
    return table[lower]
}

const BEAM_SLOT = "\u0000beam\u0000"

/** Where beams may not cross: every beat, or every half bar in 4/4 and 2/2. */
function beatWindows(time: { n: number; d: number }, div: number): { beat: number; wide: number } {
    const unit = (4 / time.d) * div
    if (time.d === 8 && time.n % 3 === 0) return { beat: unit * 3, wide: unit * 3 }
    const beat = time.d >= 4 ? div : unit
    const wide = (time.n === 4 && time.d === 4) || (time.n === 2 && time.d === 2) ? div * 2 : beat
    return { beat, wide }
}

/**
 * Join eighths and shorter notes under beams. A run of plain eighths may span
 * half a bar in 4/4; anything with sixteenths is beamed beat by beat.
 */
function applyBeams(
    out: string[],
    notes: { at: number; start: number; ticks: number; short: boolean }[],
    win: { beat: number; wide: number },
): void {
    const groups: (typeof notes)[] = []
    let run: typeof notes = []
    const flush = () => {
        if (run.length) groups.push(run)
        run = []
    }
    for (const n of notes) {
        const last = run[run.length - 1]
        if (last && last.start + last.ticks !== n.start) flush()
        run.push(n)
    }
    flush()
    for (const g of groups) {
        const size = g.every((n) => !n.short) ? win.wide : win.beat
        const byWindow = new Map<number, typeof notes>()
        for (const n of g) {
            const key = Math.floor(n.start / size)
            byWindow.set(key, [...(byWindow.get(key) ?? []), n])
        }
        for (const set of byWindow.values()) {
            if (set.length < 2) continue
            set.forEach((n, i) => {
                const kind = i === 0 ? "begin" : i === set.length - 1 ? "end" : "continue"
                out[n.at] = out[n.at].replace(BEAM_SLOT, `<beam number="1">${kind}</beam>`)
            })
        }
    }
    for (let i = 0; i < out.length; i++) if (out[i].includes(BEAM_SLOT)) out[i] = out[i].split(BEAM_SLOT).join("")
}

// ── The conversion ──────────────────────────────────────────────────────

interface PartInfo {
    id: string
    name: string
    staffIds: string[]
    chromatic: number
    diatonic: number
    defaultClefs: string[]
}

interface VoltaMark {
    number: string
    text: string
    closed: boolean
}

interface MeasureExtras {
    voltaStart?: VoltaMark
    voltaStop?: { number: string; closed: boolean }
}

const round = (n: number): number => Math.round(n)

export function convertMscxToMusicXmlStrict(mscx: string): MscxConversion {
    const parser = new XMLParser({
        preserveOrder: true,
        ignoreAttributes: false,
        attributeNamePrefix: "@_",
        trimValues: false,
        parseTagValue: false,
        parseAttributeValue: false,
        processEntities: true,
    })
    let tree: Node[]
    try {
        tree = toTree(parser.parse(mscx) as RawNode[])
    } catch {
        throw new MuseScoreConversionError("The file is not readable MuseScore XML.")
    }
    const root = tree.find((n) => n.tag === "museScore")
    if (!root) throw new MuseScoreConversionError("This is not a MuseScore file.")
    const version = parseFloat(root.attrs.version ?? "0")
    if (!(version >= 3)) {
        throw new MuseScoreConversionError(
            `This file was saved by MuseScore ${root.attrs.version ?? "(unknown version)"}. Open it in MuseScore 3 or 4 and save it again, or export MusicXML from MuseScore and upload that.`,
        )
    }
    const score = child(root, "Score")
    if (!score) throw new MuseScoreConversionError("The file has no score in it.")

    const warnings = new Set<string>()
    const DIV = Number(textOf(score, "Division") ?? "480") || 480

    // Parts and the staves they own. Staff ids run 1..n across the whole score.
    const parts: PartInfo[] = []
    let nextStaff = 1
    children(score, "Part").forEach((p, i) => {
        const staffDefs = children(p, "Staff")
        const count = Math.max(1, staffDefs.length)
        const staffIds: string[] = []
        for (let s = 0; s < count; s++) staffIds.push(String(nextStaff++))
        const inst = child(p, "Instrument")
        parts.push({
            id: `P${i + 1}`,
            name: textOf(inst, "longName") || textOf(p, "trackName") || textOf(inst, "trackName") || `Part ${i + 1}`,
            staffIds,
            chromatic: Number(textOf(inst, "transposeChromatic") ?? "0") || 0,
            diatonic: Number(textOf(inst, "transposeDiatonic") ?? "0") || 0,
            // An instrument lists a clef only for staves that are not treble:
            // <clef staff="2">F</clef>. No staff attribute means the first staff.
            defaultClefs: staffIds.map((_, s) => {
                const own = staffDefs[s] ? textOf(staffDefs[s], "defaultClef") : undefined
                const fromInst = children(inst, "clef").find((c) => Number(c.attrs.staff ?? "1") === s + 1)?.text.trim()
                return own ?? fromInst ?? "G"
            }),
        })
    })
    const staffNodes = new Map<string, Node>()
    for (const s of children(score, "Staff")) {
        // A multi-bar rest is saved as one extra long measure in front of the
        // real empty bars it stands for. Keeping it would count those bars twice.
        const kids = s.kids.filter((k) => !(k.tag === "Measure" && child(k, "multiMeasureRest")))
        staffNodes.set(s.attrs.id ?? "", { ...s, kids })
    }
    if (parts.length === 0 || staffNodes.size === 0) {
        throw new MuseScoreConversionError("The file has no parts or no staves.")
    }

    // Title and composer from the first frame.
    let title = (children(score, "metaTag").find((m) => m.attrs.name === "workTitle")?.text ?? "").trim()
    let composer = (children(score, "metaTag").find((m) => m.attrs.name === "composer")?.text ?? "").trim()
    for (const box of staffNodes.get("1") ? children(staffNodes.get("1"), "VBox") : []) {
        for (const t of children(box, "Text")) {
            const style = (textOf(t, "style") ?? "").toLowerCase()
            const value = plainText(child(t, "text"))
            if (style === "title" && value) title = value
            if (style === "composer" && value) composer = value
        }
    }

    // Measure lengths (in ticks) come from the first staff: the time signature
    // in force, or the measure's own `len` when it is a pickup or irregular bar.
    const firstStaffMeasures = children(staffNodes.get(parts[0].staffIds[0]), "Measure")
    const measureCount = firstStaffMeasures.length
    if (measureCount === 0) throw new MuseScoreConversionError("The score has no measures.")
    const measureLen: number[] = []
    const implicit: boolean[] = []
    const timeNow: { n: number; d: number }[] = []
    {
        let n = 4
        let d = 4
        firstStaffMeasures.forEach((m, i) => {
            for (const v of children(m, "voice")) {
                const ts = child(v, "TimeSig")
                if (ts) {
                    n = Number(textOf(ts, "sigN") ?? n)
                    d = Number(textOf(ts, "sigD") ?? d)
                }
            }
            timeNow[i] = { n, d }
            const nominal = round((n / d) * 4 * DIV)
            const own = parseFraction(m.attrs.len)
            const len = own !== undefined ? round(own * 4 * DIV) : nominal
            measureLen.push(len)
            implicit.push(len < nominal)
        })
    }

    const badBars: string[] = []
    const partXml: string[] = []

    for (const part of parts) {
        const multi = part.staffIds.length > 1
        const perStaff = part.staffIds.map((id) => children(staffNodes.get(id), "Measure"))
        const extras: MeasureExtras[] = Array.from({ length: measureCount }, () => ({}))
        const body: string[][] = Array.from({ length: measureCount }, () => [])
        const attrs: string[][] = Array.from({ length: measureCount }, () => [])
        const leftRepeat: boolean[] = []
        const rightRepeat: boolean[] = []
        const finalBar: (string | undefined)[] = []

        perStaff.forEach((measures, staffIdx) => {
            const staffNo = staffIdx + 1
            const openTuplets: { actual: number; normal: number }[] = []
            let keyWritten = false
            let clefWritten = false

            for (let mi = 0; mi < measureCount; mi++) {
                const m = measures[mi]
                if (!m) continue
                if (staffIdx === 0) {
                    leftRepeat[mi] = !!child(m, "startRepeat")
                    rightRepeat[mi] = !!child(m, "endRepeat")
                }
                const len = measureLen[mi]
                const voices = children(m, "voice")

                voices.forEach((voice, vi) => {
                    const hasMusic = voice.kids.some((k) => k.tag === "Chord" || k.tag === "Rest")
                    // Attributes and repeats can sit in a voice with no notes.
                    let t = 0 // musical position in this voice
                    let written = 0 // where the writer is in this voice
                    const out: string[] = []
                    const voiceNo = staffIdx * 4 + vi + 1
                    // Notes that could carry a beam: [index in out, start tick, length, is shorter than an eighth]
                    const beamable: { at: number; start: number; ticks: number; short: boolean }[] = []

                    const sync = () => {
                        if (t > written) out.push(`<forward><duration>${t - written}</duration><voice>${voiceNo}</voice>${multi ? `<staff>${staffNo}</staff>` : ""}</forward>`)
                        else if (t < written) out.push(`<backup><duration>${written - t}</duration></backup>`)
                        written = t
                    }
                    const offsetTag = () => (t !== written ? `<offset>${t - written}</offset>` : "")
                    const staffTag = multi ? `<staff>${staffNo}</staff>` : ""
                    const direction = (inner: string, placement = "above", sound = "") =>
                        out.push(`<direction placement="${placement}"><direction-type>${inner}</direction-type>${offsetTag()}${staffTag}${sound}</direction>`)

                    for (const el of voice.kids) {
                        switch (el.tag) {
                            case "location": {
                                const f = parseFraction(textOf(el, "fractions"))
                                if (f !== undefined) t += round(f * 4 * DIV)
                                break
                            }
                            case "KeySig": {
                                const concert = Number(textOf(el, "concertKey") ?? textOf(el, "accidental") ?? "0")
                                let fifths = concert
                                const actual = textOf(el, "actualKey")
                                if (actual !== undefined) fifths = Number(actual)
                                else if (part.chromatic !== 0) {
                                    let delta = (((-part.chromatic * 7) % 12) + 12) % 12
                                    if (delta > 6) delta -= 12
                                    fifths = concert + delta
                                    if (fifths > 7) fifths -= 12
                                    if (fifths < -7) fifths += 12
                                }
                                if (staffIdx === 0) attrs[mi].push(`<key><fifths>${fifths}</fifths></key>`)
                                keyWritten = true
                                break
                            }
                            case "TimeSig": {
                                if (staffIdx === 0 && vi === 0) {
                                    const n = textOf(el, "sigN") ?? "4"
                                    const d = textOf(el, "sigD") ?? "4"
                                    const sub = textOf(el, "subtype")
                                    const symbol = sub === "1" ? ' symbol="common"' : sub === "2" ? ' symbol="cut"' : ""
                                    attrs[mi].push(`<time${symbol}><beats>${n}</beats><beat-type>${d}</beat-type></time>`)
                                }
                                break
                            }
                            case "Clef": {
                                const type = textOf(el, "transposingClefType") ?? textOf(el, "concertClefType") ?? "G"
                                const c = CLEFS[type]
                                if (!c) warnings.add(`Clef "${type}" is not known; a treble clef is used.`)
                                const clef = c ?? CLEFS.G
                                attrs[mi].push(
                                    `<clef${multi ? ` number="${staffNo}"` : ""}><sign>${clef.sign}</sign><line>${clef.line}</line>${clef.octave ? `<clef-octave-change>${clef.octave}</clef-octave-change>` : ""}</clef>`,
                                )
                                clefWritten = true
                                break
                            }
                            case "Tuplet": {
                                const actual = Number(textOf(el, "actualNotes"))
                                const normal = Number(textOf(el, "normalNotes"))
                                if (!actual || !normal) throw new MuseScoreConversionError(`Measure ${mi + 1} has a tuplet this converter cannot read.`)
                                openTuplets.push({ actual, normal })
                                break
                            }
                            case "endTuplet":
                                openTuplets.pop()
                                break
                            case "Harmony": {
                                const info = child(el, "harmonyInfo") ?? el
                                const rootTpc = textOf(info, "root")
                                const name = textOf(info, "name") ?? ""
                                if (rootTpc === undefined) {
                                    if (name) warnings.add(`Chord text "${name}" has no root and was left out.`)
                                    break
                                }
                                const r = tpcToStepAlter(Number(rootTpc))
                                const kind = harmonyKind(name)
                                if (!kind) warnings.add(`Chord type "${name}" is not a standard kind; it is kept as text.`)
                                const base = textOf(info, "base")
                                const b = base !== undefined ? tpcToStepAlter(Number(base)) : undefined
                                out.push(
                                    `<harmony><root><root-step>${r.step}</root-step>${r.alter ? `<root-alter>${r.alter}</root-alter>` : ""}</root>` +
                                        `<kind text="${esc(name)}">${kind ?? "other"}</kind>` +
                                        (b ? `<bass><bass-step>${b.step}</bass-step>${b.alter ? `<bass-alter>${b.alter}</bass-alter>` : ""}</bass>` : "") +
                                        `${offsetTag()}${staffTag}</harmony>`,
                                )
                                break
                            }
                            case "Tempo": {
                                const bps = Number(textOf(el, "tempo") ?? "0")
                                const words = plainText(child(el, "text"))
                                const visible = textOf(el, "visible") !== "0"
                                const sound = bps > 0 ? `<sound tempo="${Math.round(bps * 60)}"/>` : ""
                                if (visible && words) direction(`<words>${esc(words.replace(/^=\s*/, "♩ = "))}</words>`, "above", sound)
                                else if (sound) out.push(`<direction><direction-type><words></words></direction-type>${offsetTag()}${sound}</direction>`)
                                break
                            }
                            case "StaffText":
                            case "SystemText":
                            case "ExpressionText":
                            case "PlayTechAnnotation": {
                                const words = plainText(child(el, "text"))
                                if (words) direction(`<words>${esc(words)}</words>`)
                                break
                            }
                            case "RehearsalMark": {
                                const words = plainText(child(el, "text"))
                                if (words) direction(`<rehearsal>${esc(words)}</rehearsal>`)
                                break
                            }
                            case "Dynamic": {
                                const sub = textOf(el, "subtype") ?? ""
                                if (DYNAMICS.has(sub)) direction(`<dynamics><${sub}/></dynamics>`, "below")
                                else if (sub) direction(`<words>${esc(sub)}</words>`, "below")
                                break
                            }
                            case "Marker": {
                                const label = (textOf(el, "label") ?? "").toLowerCase()
                                const words = plainText(child(el, "text"))
                                if (label.startsWith("segno")) direction("<segno/>", "above", `<sound segno="${esc(label)}"/>`)
                                else if (label.startsWith("coda") && !label.startsWith("codab")) direction("<coda/>", "above", `<sound coda="${esc(label)}"/>`)
                                else if (label === "fine") direction(`<words>${esc(words || "Fine")}</words>`, "above", `<sound fine="yes"/>`)
                                else if (words) direction(`<words>${esc(words)}</words>`, "above", label.startsWith("coda") ? `<sound tocoda="coda"/>` : "")
                                break
                            }
                            case "Jump": {
                                const words = plainText(child(el, "text"))
                                const to = (textOf(el, "jumpTo") ?? "").toLowerCase()
                                const sound = to === "start" ? `<sound dacapo="yes"/>` : to ? `<sound dalsegno="${esc(to)}"/>` : ""
                                if (words) direction(`<words>${esc(words)}</words>`, "above", sound)
                                break
                            }
                            case "Spanner": {
                                const type = el.attrs.type
                                if (type === "Volta") {
                                    const v = child(el, "Volta")
                                    if (v) {
                                        const number = (textOf(v, "endings") ?? "1").replace(/\s+/g, "")
                                        extras[mi].voltaStart = {
                                            number,
                                            text: plainText(child(v, "beginText")) || `${number}.`,
                                            closed: textOf(v, "endHookType") === "1",
                                        }
                                    } else if (child(el, "prev")) {
                                        // The end mark sits at the start of the bar after the ending,
                                        // or at the end of its last bar.
                                        const target = t === 0 && mi > 0 ? mi - 1 : mi
                                        let open: VoltaMark | undefined
                                        for (let k = target; k >= 0 && !open; k--) open = extras[k].voltaStart
                                        extras[target].voltaStop = { number: open?.number ?? "1", closed: open?.closed ?? false }
                                    }
                                } else if (type === "Slur") warnings.add("Slurs are not carried over.")
                                else if (type === "HairPin") warnings.add("Hairpins (crescendo and diminuendo wedges) are not carried over.")
                                else if (type === "Ottava") throw new MuseScoreConversionError(`Measure ${mi + 1} has an octave line (8va/8vb), which this converter does not handle yet.`)
                                else if (type === "GradualTempoChange") {
                                    const g = child(el, "GradualTempoChange")
                                    const words = plainText(child(g, "beginText"))
                                    if (words) direction(`<words>${esc(words)}</words>`)
                                }
                                break
                            }
                            case "Chord":
                            case "Rest": {
                                const isRest = el.tag === "Rest"
                                const isGrace = !isRest && GRACE_TAGS.some((g) => child(el, g))
                                const type = textOf(el, "durationType") ?? "quarter"
                                const dots = Number(textOf(el, "dots") ?? "0")
                                let ticks: number
                                const wholeBar = type === "measure"
                                if (wholeBar) {
                                    const f = parseFraction(textOf(el, "duration"))
                                    ticks = f !== undefined ? round(f * 4 * DIV) : len
                                } else {
                                    const q = QUARTERS[type]
                                    if (q === undefined) throw new MuseScoreConversionError(`Measure ${mi + 1} has a note value "${type}" this converter does not know.`)
                                    ticks = q * DIV * (2 - Math.pow(2, -dots))
                                    for (const tp of openTuplets) ticks = (ticks * tp.normal) / tp.actual
                                    if (Math.abs(ticks - Math.round(ticks)) > 1e-6) throw new MuseScoreConversionError(`Measure ${mi + 1} has a rhythm that does not divide evenly.`)
                                    ticks = Math.round(ticks)
                                }
                                if (!isGrace) sync()
                                const timeMod = openTuplets.length
                                    ? `<time-modification><actual-notes>${openTuplets.reduce((a, x) => a * x.actual, 1)}</actual-notes><normal-notes>${openTuplets.reduce((a, x) => a * x.normal, 1)}</normal-notes></time-modification>`
                                    : ""
                                const typeTag = wholeBar ? "" : `<type${child(el, "small") ? ' size="cue"' : ""}>${type}</type>${"<dot/>".repeat(dots)}`
                                const fermata = child(el, "Fermata") ? "<fermata/>" : ""

                                if (isRest) {
                                    const hidden = textOf(el, "visible") === "0"
                                    out.push(
                                        `<note${hidden ? ' print-object="no"' : ""}><rest${wholeBar ? ' measure="yes"' : ""}/><duration>${ticks}</duration><voice>${voiceNo}</voice>${typeTag}${timeMod}${staffTag}${fermata ? `<notations>${fermata}</notations>` : ""}</note>`,
                                    )
                                } else {
                                    const lyrics = children(el, "Lyrics")
                                        .map((ly) => {
                                            const no = Number(textOf(ly, "no") ?? "0") + 1
                                            const syl = textOf(ly, "syllabic")
                                            const syllabic = syl === "begin" || syl === "middle" || syl === "end" ? syl : "single"
                                            const words = plainText(child(ly, "text"))
                                            return words ? `<lyric number="${no}"><syllabic>${syllabic}</syllabic><text>${esc(words)}</text></lyric>` : ""
                                        })
                                        .join("")
                                    const notes = children(el, "Note")
                                    if (notes.length === 0) throw new MuseScoreConversionError(`Measure ${mi + 1} has a chord with no notes.`)
                                    notes.forEach((note, ni) => {
                                        const sounding = Number(textOf(note, "pitch"))
                                        const tpcText = part.chromatic !== 0 ? (textOf(note, "tpc2") ?? textOf(note, "tpc")) : textOf(note, "tpc")
                                        if (!Number.isFinite(sounding) || tpcText === undefined) throw new MuseScoreConversionError(`Measure ${mi + 1} has a note with no pitch.`)
                                        const writtenMidi = sounding - part.chromatic
                                        const { step, alter } = tpcToStepAlter(Number(tpcText))
                                        const octave = Math.floor((writtenMidi - alter - STEP_SEMITONE[step]) / 12) - 1
                                        if ((((writtenMidi - alter - STEP_SEMITONE[step]) % 12) + 12) % 12 !== 0) {
                                            throw new MuseScoreConversionError(`Measure ${mi + 1} has a note whose spelling does not match its pitch.`)
                                        }
                                        const ties = children(note, "Spanner").filter((s) => s.attrs.type === "Tie")
                                        const tieStart = ties.some((s) => child(s, "next"))
                                        const tieStop = ties.some((s) => child(s, "prev"))
                                        const paren = child(note, "Parenthesis") || textOf(note, "head") === "with-parentheses"
                                        if (ni === 0 && !isGrace && !wholeBar && (QUARTERS[type] ?? 1) <= 0.5 && textOf(el, "BeamMode") !== "no") {
                                            beamable.push({ at: out.length, start: t, ticks, short: (QUARTERS[type] ?? 1) < 0.5 })
                                        }
                                        const notations =
                                            (tieStop ? '<tied type="stop"/>' : "") + (tieStart ? '<tied type="start"/>' : "") + (ni === 0 ? fermata : "")
                                        out.push(
                                            `<note>${isGrace ? `<grace${child(el, "acciaccatura") ? ' slash="yes"' : ""}/>` : ""}${ni > 0 ? "<chord/>" : ""}` +
                                                `<pitch><step>${step}</step>${alter ? `<alter>${alter}</alter>` : ""}<octave>${octave}</octave></pitch>` +
                                                (isGrace ? "" : `<duration>${ticks}</duration>`) +
                                                (isGrace ? "" : `${tieStop ? '<tie type="stop"/>' : ""}${tieStart ? '<tie type="start"/>' : ""}`) +
                                                `<voice>${voiceNo}</voice>${typeTag}${timeMod}` +
                                                (paren ? `<notehead parentheses="yes">normal</notehead>` : "") +
                                                staffTag +
                                                (ni === 0 ? BEAM_SLOT : "") +
                                                (notations ? `<notations>${notations}</notations>` : "") +
                                                (ni === 0 ? lyrics : "") +
                                                `</note>`,
                                        )
                                    })
                                }
                                if (!isGrace) {
                                    t += ticks
                                    written = t
                                }
                                break
                            }
                            case "BarLine": {
                                const sub = textOf(el, "subtype")
                                if (staffIdx === 0 && (sub === "end" || sub === "double")) finalBar[mi] = sub === "end" ? "light-heavy" : "light-light"
                                break
                            }
                            default:
                                break
                        }
                    }

                    applyBeams(out, beamable, beatWindows(timeNow[mi], DIV))
                    if (hasMusic) {
                        // The first voice must fill the bar. Other voices may stop short.
                        if (vi === 0 ? t !== len : t > len) badBars.push(`${part.name} measure ${mi + 1}`)
                        // Step the writer back so the next voice or staff starts at the bar's beginning.
                        body[mi].push(out.join(""))
                        body[mi].push(`<backup><duration>${written}</duration></backup>`)
                    } else if (out.length) {
                        body[mi].unshift(out.join(""))
                    }
                })
            }

            // A staff with no clef element of its own gets the instrument's default.
            if (!clefWritten) {
                const c = CLEFS[part.defaultClefs[staffIdx] ?? "G"] ?? CLEFS.G
                attrs[0].push(
                    `<clef${multi ? ` number="${staffNo}"` : ""}><sign>${c.sign}</sign><line>${c.line}</line>${c.octave ? `<clef-octave-change>${c.octave}</clef-octave-change>` : ""}</clef>`,
                )
            }
            if (!keyWritten && staffIdx === 0) attrs[0].push(`<key><fifths>0</fifths></key>`)
        })

        // Assemble the part.
        const xml: string[] = [`<part id="${part.id}">`]
        for (let mi = 0; mi < measureCount; mi++) {
            // MusicXML wants attributes in a fixed order: key, time, staves, clef, transpose.
            const order = (s: string) => (s.startsWith("<key") ? 0 : s.startsWith("<time") ? 1 : 3)
            const sorted = [...attrs[mi]].sort((a, b) => order(a) - order(b))
            const key = sorted.filter((s) => order(s) === 0).slice(0, 1)
            const time = sorted.filter((s) => order(s) === 1).slice(0, 1)
            const clefs = sorted.filter((s) => order(s) === 3)
            const first = mi === 0
            const attrInner =
                (first ? `<divisions>${DIV}</divisions>` : "") +
                key.join("") +
                time.join("") +
                (first && multi ? `<staves>${part.staffIds.length}</staves>` : "") +
                clefs.join("") +
                (first && part.chromatic !== 0 ? `<transpose><diatonic>${part.diatonic}</diatonic><chromatic>${part.chromatic}</chromatic></transpose>` : "")
            const ex = extras[mi]
            const left =
                leftRepeat[mi] || ex.voltaStart
                    ? `<barline location="left">${leftRepeat[mi] ? "<bar-style>heavy-light</bar-style>" : ""}${ex.voltaStart ? `<ending number="${esc(ex.voltaStart.number)}" type="start">${esc(ex.voltaStart.text)}</ending>` : ""}${leftRepeat[mi] ? '<repeat direction="forward"/>' : ""}</barline>`
                    : ""
            const style = rightRepeat[mi] ? "light-heavy" : finalBar[mi]
            const right =
                rightRepeat[mi] || ex.voltaStop || style
                    ? `<barline location="right">${style ? `<bar-style>${style}</bar-style>` : ""}${ex.voltaStop ? `<ending number="${esc(ex.voltaStop.number)}" type="${ex.voltaStop.closed ? "stop" : "discontinue"}"/>` : ""}${rightRepeat[mi] ? '<repeat direction="backward"/>' : ""}</barline>`
                    : ""
            const content = body[mi]
            // Drop the trailing backup: nothing follows it in this measure.
            while (content.length && content[content.length - 1].startsWith("<backup>")) content.pop()
            xml.push(
                `<measure number="${mi + 1}"${implicit[mi] ? ' implicit="yes"' : ""}>` +
                    (attrInner ? `<attributes>${attrInner}</attributes>` : "") +
                    left +
                    content.join("") +
                    right +
                    `</measure>`,
            )
        }
        xml.push(`</part>`)
        partXml.push(xml.join("\n"))
    }

    if (badBars.length) {
        const shown = badBars.slice(0, 5).join(", ")
        throw new MuseScoreConversionError(
            `The converted music does not add up in ${badBars.length} bar${badBars.length === 1 ? "" : "s"} (${shown}${badBars.length > 5 ? ", ..." : ""}), so nothing was saved. Export MusicXML from MuseScore (File, Export) and upload that file.`,
        )
    }

    const musicXml =
        `<?xml version="1.0" encoding="UTF-8"?>\n` +
        `<!DOCTYPE score-partwise PUBLIC "-//Recordare//DTD MusicXML 4.0 Partwise//EN" "http://www.musicxml.org/dtds/partwise.dtd">\n` +
        `<score-partwise version="4.0">\n` +
        (title ? `<work><work-title>${esc(title)}</work-title></work>\n` : "") +
        `<identification>${composer ? `<creator type="composer">${esc(composer)}</creator>` : ""}<encoding><software>sheet-music-app MuseScore converter 2</software></encoding></identification>\n` +
        `<part-list>${parts.map((p) => `<score-part id="${p.id}"><part-name>${esc(p.name)}</part-name></score-part>`).join("")}</part-list>\n` +
        partXml.join("\n") +
        `\n</score-partwise>\n`

    return { musicXml, warnings: [...warnings], measures: measureCount, parts: parts.length }
}
