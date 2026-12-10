import { MAX_TITLE_CHARS, titleScore } from "./textmatch"
import type { BriefCue, BriefRow, ChapterKind, ItemStatus, ManifestChapter, ServiceBrief, TeachingKind } from "../wire"

/**
 * Finds the parts of a service from channel activity, cue times, the setlist rows in
 * order and (optionally) a transcript. Pure: levels in, items and chapters out.
 * Ports the ideas of `scripts/recordings/cut.py` (blocks, dynamic-programming
 * alignment to setlist rows, a clear title claiming its block out of order,
 * 0..1 confidence, live at >= 0.70) onto per-channel activity instead of a stereo mix.
 * Transcript text is read here and never leaves: no field of any result carries it.
 */

// Thresholds that are not site config (cut.py's values, kept as module constants).
export const QUIET_GAP_SEC = 3 // a quiet stretch at least this long is a boundary
export const MIN_LABEL_RUN_SEC = 12 // a music/talk switch must last this long
export const MIN_BLOCK_SEC = 25 // shorter blocks join a neighbour (or are dropped)
export const SONG_MIN_SEC = 60
export const SONG_MAX_SEC = 480
export const RUN_MAX_SEC = 600
export const RUN_MAX_BLOCKS = 6
export const TITLE_FLOOR = 0.6
export const STRONG_TITLE = 0.85
export const TALK_JOIN_GAP_SEC = 30 // pauses inside one talk
export const BAND_MAX_SHARE_IN_TEACHING = 0.15
export const CUE_LEAD_SEC = 20 // a cue this long before a run's start (or inside its first part) names it
export const CUE_SPLIT_MARGIN_SEC = 10
export const PAD_SEC = 0.5
// Bounds on the title matching, so a long title or a long transcript can never make the analysis slow.
export const MAX_BLOCK_TEXT_CHARS = 1500
export const MAX_CUES_PER_BLOCK = 40
export const MAX_SONG_ROWS = 100

export interface AnalysisConfig {
    activeDb: number
    bandChannels: number[]
    vocalChannels: number[]
    lecternChannels: number[]
    liveMin: number
    teachingMinSec: number
    shortTeachingMinSec: number
}

export interface TranscriptSegment {
    startSec: number
    endSec: number
    text: string
}

export interface AnalysisInput {
    durationSec: number
    /** Wall clock (epoch ms) of second 0. */
    startedAtMs: number
    eventDate: string
    /** Channel number -> RMS dBFS per second of the service timeline (missing seconds are silence). */
    levels: Map<number, number[]>
    cfg: AnalysisConfig
    brief: ServiceBrief | null
    cues: BriefCue[]
    transcript: TranscriptSegment[] | null
    /** A brief from the app was present (it is not when the app could not be reached). Nothing is live without one. Default: `brief !== null`. */
    briefPresent?: boolean
    /** Soft deadline (epoch ms): after it, title evidence is no longer computed and the rest of the analysis finishes without it. */
    deadlineMs?: number
}

export type BlockKind = "music" | "talk"

export interface Block {
    start: number
    end: number
    kind: BlockKind
    /** Share of seconds with the band (or an unaccompanied vocal) active. */
    music: number
    lectern: number
    band: number
}

export interface AnalysisItem {
    kind: "song" | "teaching"
    title: string
    trackId?: string
    songId?: string
    startSec: number
    endSec: number
    confidence: number
    status: ItemStatus
    teachingKind?: TeachingKind
    speaker?: string
    /** Internal note for the local result file (never transcript text). */
    reason: string
}

export interface AnalysisResult {
    blocks: Block[]
    items: AnalysisItem[]
    chapters: ManifestChapter[]
}

const clamp01 = (x: number) => Math.max(0, Math.min(1, x))
const r2 = (x: number) => Math.round(x * 100) / 100
const r3 = (x: number) => Math.round(x * 1000) / 1000

// ── labels and blocks ────────────────────────────────────────────────────

type Label = "m" | "t" | "q"
interface Run {
    label: Label
    start: number
    end: number
}

function maxAt(chs: number[], levels: Map<number, number[]>, t: number): number {
    let m = -Infinity
    for (const c of chs) {
        const v = levels.get(c)?.[t]
        if (v !== undefined && v > m) m = v
    }
    return m
}

export function rawLabels(inp: AnalysisInput): { labels: Label[]; band: boolean[]; lectern: boolean[] } {
    const n = Math.max(0, Math.ceil(inp.durationSec))
    const { cfg, levels } = inp
    const labels: Label[] = []
    const band: boolean[] = []
    const lectern: boolean[] = []
    for (let t = 0; t < n; t++) {
        const b = maxAt(cfg.bandChannels, levels, t) >= cfg.activeDb
        const v = maxAt(cfg.vocalChannels, levels, t) >= cfg.activeDb
        const l = maxAt(cfg.lecternChannels, levels, t) >= cfg.activeDb
        band.push(b)
        lectern.push(l)
        labels.push(b || (v && !l) ? "m" : l ? "t" : "q")
    }
    return { labels, band, lectern }
}

function toRuns(labels: Label[]): Run[] {
    const runs: Run[] = []
    for (let i = 0; i < labels.length; ) {
        let j = i
        while (j < labels.length && labels[j] === labels[i]) j++
        runs.push({ label: labels[i], start: i, end: j })
        i = j
    }
    return runs
}

function mergeSame(runs: Run[]): Run[] {
    const out: Run[] = []
    for (const r of runs) {
        const last = out[out.length - 1]
        if (last && last.label === r.label && last.end === r.start) last.end = r.end
        else out.push({ ...r })
    }
    return out
}

/** Quiet stretches shorter than QUIET_GAP_SEC (rests, breaths) take the label before them; then short m/t runs join a neighbour. */
export function smoothRuns(labels: Label[]): Run[] {
    let runs = mergeSame(toRuns(labels))
    runs = runs.map((r, i) => (r.label === "q" && r.end - r.start < QUIET_GAP_SEC && i > 0 ? { ...r, label: runs[i - 1].label } : r))
    runs = mergeSame(runs)
    for (let guard = 0; guard < 10_000; guard++) {
        let changed = false
        // shortest first
        const order = runs.map((r, i) => i).filter((i) => runs[i].label !== "q" && runs[i].end - runs[i].start < MIN_BLOCK_SEC)
        order.sort((a, b) => runs[a].end - runs[a].start - (runs[b].end - runs[b].start))
        for (const i of order) {
            const r = runs[i]
            const nbs = [i - 1, i + 1].filter((j) => j >= 0 && j < runs.length && runs[j].label !== "q" && (j < i ? runs[j].end === r.start : runs[j].start === r.end))
            if (!nbs.length) continue
            const dur = r.end - r.start
            // below the label-switch minimum, or below the block minimum with a neighbour of the same kind: join; else join the longer.
            const same = nbs.find((j) => runs[j].label === r.label)
            if (same === undefined && dur >= MIN_LABEL_RUN_SEC) continue
            const pick = same ?? nbs.sort((a, b) => runs[b].end - runs[b].start - (runs[a].end - runs[a].start))[0]
            runs[i] = { ...r, label: runs[pick].label }
            changed = true
            break
        }
        if (!changed) break
        runs = mergeSame(runs)
    }
    return runs
}

export function buildBlocks(inp: AnalysisInput): Block[] {
    const { labels, band, lectern } = rawLabels(inp)
    const runs = smoothRuns(labels).filter((r) => r.label !== "q" && r.end - r.start >= MIN_BLOCK_SEC)
    let blocks: Array<{ start: number; end: number; kind: BlockKind }> = runs.map((r) => ({ start: r.start, end: r.end, kind: r.label === "m" ? "music" : "talk" }))
    // Cue times split a block (a prayer cue inside a long stretch must not be swallowed).
    for (const cue of inp.cues) {
        const at = (cue.atMs - inp.startedAtMs) / 1000
        const i = blocks.findIndex((b) => at - b.start >= CUE_SPLIT_MARGIN_SEC && b.end - at >= CUE_SPLIT_MARGIN_SEC)
        if (i >= 0) blocks.splice(i, 1, { ...blocks[i], end: Math.round(at) }, { ...blocks[i], start: Math.round(at) })
    }
    blocks = blocks.filter((b) => b.end > b.start)
    return blocks.map((b) => {
        const n = Math.max(1, b.end - b.start)
        let m = 0
        let l = 0
        let bd = 0
        for (let t = b.start; t < b.end; t++) {
            if (labels[t] === "m") m++
            if (lectern[t]) l++
            if (band[t]) bd++
        }
        return { ...b, music: r3(m / n), lectern: r3(l / n), band: r3(bd / n) }
    })
}

// ── scoring and alignment (cut.py: run_score, align) ─────────────────────

export function durationFit(sec: number): number {
    if (sec >= SONG_MIN_SEC && sec <= SONG_MAX_SEC) return 1
    if (sec < SONG_MIN_SEC) return Math.max(0, sec / SONG_MIN_SEC)
    return Math.max(0, 1 - (sec - SONG_MAX_SEC) / SONG_MAX_SEC)
}

export const titleEvidence = (ts: number) => clamp01((ts - TITLE_FLOOR) / (STRONG_TITLE - TITLE_FLOOR))

export function runScore(ev: number, durSec: number, mus: number): { gain: number; conf: number } {
    const df = durationFit(durSec)
    return { conf: 0.55 * ev + 0.2 * df + 0.1 * mus, gain: 0.6 * ev + 0.25 * df + 0.25 * mus - 0.3 }
}

interface Scorer {
    /** Title score (0..1) of a row against one block (transcript and cues). */
    blockTs(row: number, block: number): number
    /** Cue evidence for a run starting at `block`. */
    cueTs(row: number, block: number): number
    runStats(i: number, k: number): { dur: number; mus: number; ok: boolean }
}

function makeScorer(blocks: Block[], songs: BriefRow[], inp: AnalysisInput): Scorer {
    const texts = blocks.map((b) => {
        let text = ""
        for (const s of inp.transcript ?? []) {
            const mid = (s.startSec + s.endSec) / 2
            if (mid < b.start || mid >= b.end) continue
            text += (text ? " " : "") + s.text
            if (text.length >= MAX_BLOCK_TEXT_CHARS) break
        }
        return text.slice(0, MAX_BLOCK_TEXT_CHARS)
    })
    const late = () => inp.deadlineMs !== undefined && Date.now() > inp.deadlineMs
    const tsCache = new Map<string, number>()
    const cueCache = new Map<string, number>()
    return {
        blockTs(row, block) {
            const k = `${row}:${block}`
            let v = tsCache.get(k)
            if (v === undefined) {
                v = texts[block] && !late() ? titleScore(songs[row].title.slice(0, MAX_TITLE_CHARS * 2), texts[block]) : 0
                tsCache.set(k, v)
            }
            return v
        },
        cueTs(row, block) {
            const k = `${row}:${block}`
            let v = cueCache.get(k)
            if (v === undefined) {
                v = 0
                const b = blocks[block]
                let seen = 0
                for (const cue of inp.cues) {
                    if (!cue.title) continue
                    const at = (cue.atMs - inp.startedAtMs) / 1000
                    if (at >= b.start - CUE_LEAD_SEC && at < b.start + Math.max(CUE_LEAD_SEC, (b.end - b.start) / 2)) {
                        if (++seen > MAX_CUES_PER_BLOCK || late()) break
                        v = Math.max(v, titleScore(songs[row].title.slice(0, MAX_TITLE_CHARS * 2), cue.title.slice(0, MAX_TITLE_CHARS * 2)))
                    }
                }
                cueCache.set(k, v)
            }
            return v
        },
        runStats(i, k) {
            let ok = true
            let m = 0
            for (let x = i; x < i + k; x++) {
                if (blocks[x].kind !== "music") ok = false
                m += blocks[x].music * (blocks[x].end - blocks[x].start)
            }
            const dur = blocks[i + k - 1].end - blocks[i].start
            return { dur, mus: m / Math.max(dur, 1e-6), ok }
        },
    }
}

function runTs(sc: Scorer, row: number, i: number, k: number): number {
    let best = sc.cueTs(row, i)
    for (let x = i; x < i + k; x++) best = Math.max(best, sc.blockTs(row, x))
    return best
}

/** Monotone alignment of block runs to song rows. Returns [songIdx, blockI, blockJExclusive]. */
export function align(blocks: Block[], songs: BriefRow[], sc: Scorer): Array<[number, number, number]> {
    const B = blocks.length
    const S = songs.length
    const NEG = -1e9
    const dp: number[][] = Array.from({ length: B + 1 }, () => new Array<number>(S + 1).fill(NEG))
    const back = new Map<string, ["skipb" | "skips" | "take", number, number]>()
    dp[0][0] = 0
    for (let i = 0; i <= B; i++) {
        for (let j = 0; j <= S; j++) {
            const cur = dp[i][j]
            if (cur === NEG) continue
            if (i < B && cur > dp[i + 1][j]) {
                dp[i + 1][j] = cur
                back.set(`${i + 1},${j}`, ["skipb", i, j])
            }
            if (j < S && cur > dp[i][j + 1]) {
                dp[i][j + 1] = cur
                back.set(`${i},${j + 1}`, ["skips", i, j])
            }
            if (i < B && j < S) {
                for (let k = 1; k <= RUN_MAX_BLOCKS; k++) {
                    if (i + k > B || blocks[i + k - 1].end - blocks[i].start > RUN_MAX_SEC) break
                    const st = sc.runStats(i, k)
                    if (!st.ok) break
                    const g = runScore(titleEvidence(runTs(sc, j, i, k)), st.dur, st.mus).gain
                    if (g > 0 && cur + g > dp[i + k][j + 1]) {
                        dp[i + k][j + 1] = cur + g
                        back.set(`${i + k},${j + 1}`, ["take", i, j])
                    }
                }
            }
        }
    }
    const out: Array<[number, number, number]> = []
    let i = B
    let j = S
    while (i !== 0 || j !== 0) {
        const step = back.get(`${i},${j}`)
        if (!step) break
        const [kind, pi, pj] = step
        if (kind === "take") out.push([pj, pi, i])
        i = pi
        j = pj
    }
    return out.reverse()
}

export interface Seg {
    row: number
    bi: number
    bj: number
    ts: number
    conf: number
    outOfOrder: boolean
}

function makeSeg(sc: Scorer, row: number, bi: number, bj: number, outOfOrder: boolean): Seg {
    const st = sc.runStats(bi, bj - bi)
    const ts = runTs(sc, row, bi, bj - bi)
    return { row, bi, bj, ts, conf: runScore(titleEvidence(ts), st.dur, st.mus).conf, outOfOrder }
}

/** Aligns in author order, then lets a clearly heard title claim its block even when played out of order. */
export function alignWithSetlist(blocks: Block[], songs: BriefRow[], inp: AnalysisInput): Seg[] {
    const sc = makeScorer(blocks, songs, inp)
    const by = new Map<number, Seg>()
    for (const [row, bi, bj] of align(blocks, songs, sc)) by.set(row, makeSeg(sc, row, bi, bj, false))
    const ownerOf = (k: number) => [...by.values()].find((s) => s.bi <= k && k < s.bj)?.row ?? null
    const cands: Array<{ ts: number; conf: number; row: number; bi: number; bj: number }> = []
    for (let row = 0; row < songs.length; row++) {
        if ((by.get(row)?.ts ?? 0) >= STRONG_TITLE) continue
        for (let bi = 0; bi < blocks.length; bi++) {
            for (const bj of [bi + 1, bi + 2]) {
                if (bj > blocks.length) continue
                const st = sc.runStats(bi, bj - bi)
                if (!st.ok) continue
                const ts = runTs(sc, row, bi, bj - bi)
                if (ts >= STRONG_TITLE && st.mus >= 0.5) cands.push({ ts, conf: runScore(titleEvidence(ts), st.dur, st.mus).conf, row, bi, bj })
            }
        }
    }
    cands.sort((a, b) => b.ts - a.ts || b.conf - a.conf)
    for (const c of cands) {
        if ((by.get(c.row)?.ts ?? 0) >= STRONG_TITLE) continue
        const owners = new Set<number>()
        for (let k = c.bi; k < c.bj; k++) {
            const o = ownerOf(k)
            if (o !== null) owners.add(o)
        }
        if ([...owners].some((o) => (by.get(o)?.ts ?? 0) >= STRONG_TITLE)) continue
        for (const o of owners) by.delete(o) // weaker claims on these blocks give way
        by.set(c.row, makeSeg(sc, c.row, c.bi, c.bj, true))
    }
    return [...by.values()].sort((a, b) => a.bi - b.bi)
}

// ── teachings ────────────────────────────────────────────────────────────

const TEACHING_WORD: Record<TeachingKind, string> = { sermon: "Sermon", bnei_mitzvah: "B'nei Mitzvah speech", short: "Short teaching" }

interface Piece {
    start: number
    end: number
    lectern: number
    band: number
}

interface Span extends Piece {
    /** The talk blocks the span is made of, to measure a part of it. */
    pieces: Piece[]
}

/** The span's lectern and band shares over [a, z) only. */
function clipSpan(pieces: Piece[], a: number, z: number): Piece {
    let n = 0
    let l = 0
    let b = 0
    for (const p of pieces) {
        const o = Math.min(z, p.end) - Math.max(a, p.start)
        if (o > 0) {
            n += o
            l += p.lectern * o
            b += p.band * o
        }
    }
    return { start: a, end: z, lectern: n ? l / n : 0, band: n ? b / n : 0 }
}

/** Talk blocks with only short pauses between them are one talk. */
export function talkSpans(blocks: Block[]): Span[] {
    const spans: Array<{ start: number; end: number; pieces: Piece[] }> = []
    for (const b of blocks) {
        if (b.kind !== "talk") continue
        const last = spans[spans.length - 1]
        const prevBlockEnd = last ? last.end : -Infinity
        // joined only if no music block sits between them
        const between = blocks.some((x) => x.kind === "music" && x.start >= prevBlockEnd && x.end <= b.start)
        const piece = { start: b.start, end: b.end, lectern: b.lectern, band: b.band }
        if (last && b.start - last.end <= TALK_JOIN_GAP_SEC && !between) {
            last.pieces.push(piece)
            last.end = b.end
        } else spans.push({ start: b.start, end: b.end, pieces: [piece] })
    }
    return spans.map((s) => ({ ...clipSpan(s.pieces, s.start, s.end), pieces: s.pieces }))
}

// ── the whole analysis ───────────────────────────────────────────────────

export function analyse(inp: AnalysisInput): AnalysisResult {
    const { cfg } = inp
    const blocks = buildBlocks(inp)
    const items: AnalysisItem[] = []
    const speaker = inp.brief?.speaker
    const rows = inp.brief?.rows ?? []
    const songRows = rows.filter((r) => r.type === "song").slice(0, MAX_SONG_ROWS)
    // Without a brief from the app nothing is live: every item waits for a person.
    const briefPresent = inp.briefPresent ?? inp.brief !== null
    const isLive = (conf: number) => briefPresent && conf >= cfg.liveMin
    const dur = inp.durationSec

    const padded = (bi: number, bj: number) => {
        const first = blocks[bi]
        const last = blocks[bj - 1]
        const before = bi > 0 ? first.start - blocks[bi - 1].end : first.start
        const after = bj < blocks.length ? blocks[bj].start - last.end : dur - last.end
        return { startSec: r2(Math.max(0, first.start - Math.min(PAD_SEC, Math.max(0, before) / 2))), endSec: r2(Math.min(dur, last.end + Math.min(PAD_SEC, Math.max(0, after) / 2))) }
    }

    // songs
    const taken = new Set<number>()
    if (songRows.length) {
        for (const s of alignWithSetlist(blocks, songRows, inp)) {
            const row = songRows[s.row]
            for (let k = s.bi; k < s.bj; k++) taken.add(k)
            const live = isLive(s.conf) && !s.outOfOrder
            const reason = s.ts >= STRONG_TITLE ? "title heard or cued" : s.ts >= 0.7 ? "title partly heard or cued" : "placed by setlist order only"
            items.push({
                kind: "song",
                title: row.title,
                trackId: row.trackId,
                ...(row.songId ? { songId: row.songId } : {}),
                ...padded(s.bi, s.bj),
                confidence: r3(clamp01(s.conf)),
                status: live ? "live" : "held",
                reason: s.outOfOrder ? `${reason}; out of setlist order` : reason,
            })
        }
    }

    // teachings and other chapters
    const chapters: Array<ManifestChapter & { _s: number }> = []
    const used: Record<string, number> = {}
    const spans = cfg.lecternChannels.length ? talkSpans(blocks) : []
    const prayerAts = inp.cues.filter((c) => c.kind === "prayer").map((c) => (c.atMs - inp.startedAtMs) / 1000)
    // A prayer cue inside a long span splits it there: the stretch before is judged on its own.
    const pieces: Piece[] = []
    for (const sp of spans) {
        const cuts = prayerAts.filter((at) => at - sp.start >= CUE_SPLIT_MARGIN_SEC && sp.end - at >= CUE_SPLIT_MARGIN_SEC).sort((a, b) => a - b)
        const edges = [sp.start, ...cuts, sp.end]
        for (let i = 0; i + 1 < edges.length; i++) pieces.push(clipSpan(sp.pieces, edges[i], edges[i + 1]))
    }
    for (const sp of pieces) {
        const len = sp.end - sp.start
        // A cue up to 15 s before the piece, or inside it (a cue at its far edge belongs to the next piece).
        const prayer = prayerAts.some((at) => at >= sp.start - 15 && (at < sp.end || (at === sp.end && !pieces.some((x) => x.start === at))))
        const quiet = sp.band <= BAND_MAX_SHARE_IN_TEACHING
        if (len < cfg.shortTeachingMinSec) continue
        if (!prayer && quiet) {
            const main = len >= cfg.teachingMinSec
            const tk: TeachingKind = main ? (inp.brief?.serviceType === "bnei_mitzvah" ? "bnei_mitzvah" : "sermon") : "short"
            const n = (used[tk] = (used[tk] ?? 0) + 1)
            const conf = clamp01(0.4 * sp.lectern + 0.4 * (1 - sp.band) + 0.2 * Math.min(1, len / cfg.teachingMinSec) - (main ? 0 : 0.1))
            const startSec = r2(Math.max(0, sp.start - PAD_SEC))
            items.push({
                kind: "teaching",
                title: `${TEACHING_WORD[tk]} ${inp.eventDate}${n > 1 ? ` (${n})` : ""}`,
                startSec,
                endSec: r2(Math.min(dur, sp.end + PAD_SEC)),
                confidence: r3(conf),
                status: isLive(conf) ? "live" : "held",
                teachingKind: tk,
                ...(speaker && main ? { speaker } : {}),
                reason: `lectern speech ${Math.round(len)} s, band quiet, outside any prayer cue`,
            })
        } else chapters.push({ atSec: Math.round(sp.start), title: "Spoken", kind: "other", _s: sp.start })
    }

    // Music that matched no setlist row is a chapter, not an item.
    blocks.forEach((b, k) => {
        if (b.kind === "music" && !taken.has(k) && b.end - b.start >= SONG_MIN_SEC) chapters.push({ atSec: Math.round(b.start), title: "Music", kind: "other", _s: b.start })
    })
    for (const it of items) chapters.push({ atSec: Math.round(it.startSec), title: it.title, kind: it.kind, ...(it.trackId ? { trackId: it.trackId } : {}), _s: it.startSec })
    chapters.sort((a, b) => a._s - b._s)
    items.sort((a, b) => a.startSec - b.startSec)
    return { blocks, items, chapters: chapters.map(({ _s, ...c }) => c) }
}

export type { ChapterKind }
