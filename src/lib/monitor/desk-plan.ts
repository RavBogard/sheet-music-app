import type { BusAssignment } from "@/types/monitor"
import type { PatchInput, PositionItem, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { canonicalInstrument } from "@/lib/stage/people"
import { monitorList } from "@/lib/stage/derive"
import { resolveUsualMix, type SendTarget, type UsualMix } from "./usual-mix"
import { WEDGE_BUS_MAX, WEDGE_BUS_MIN } from "./wedge-grants"

/**
 * The desk plan (DESIGN-MONITORS.md 3.5): what the console should look like for
 * the next service, derived on the server from the final plan and published at
 * `monitor-live/desk-plan`. The bridge compares the desk with it whenever it is
 * up and writes the differences (slice B). Pure: no Firestore, no clock.
 *
 * It carries only strip names and colours, wedge bus names and colours, and
 * usual-mix loads. Never preamps, phantom, routing, EQ, dynamics, mains,
 * matrices, mute groups or bus masters.
 */

/** X32 strip colour indexes (0-15; 8-15 are the inverted forms). To be checked on the real desk before slice B ships. */
export const X32_COLOUR = { off: 0, red: 1, green: 2, yellow: 3, blue: 4, magenta: 5, cyan: 6, white: 7 } as const

/** One colour per wedge bus, stable from week to week. */
export const WEDGE_COLOUR_BY_BUS: Readonly<Record<number, number>> = {
    1: X32_COLOUR.red,
    2: X32_COLOUR.green,
    3: X32_COLOUR.yellow,
    4: X32_COLOUR.blue,
    5: X32_COLOUR.magenta,
}

/** Console scribble strips hold 12 characters. */
export const CONSOLE_NAME_MAX = 12

const SHORT_WORD: Record<string, string> = {
    vocals: "Vox",
    keys: "Keys",
    bass: "Bass",
    drums: "Drums",
    guitar: "Gtr",
    violin: "Vln",
    sax: "Sax",
}

export interface DeskChannel {
    ch: number
    name: string
    color: number
}

export interface DeskBus {
    bus: number
    name: string
    color: number
}

export interface DeskLoad {
    /** `<setlistId>:<planRevision>:<bus>:<uid>`, unique per plan revision. */
    loadId: string
    /** setlistId:bus:uid, no revision: the bridge runs each key once ever, so a re-finalize does not reload. */
    loadKey: string
    bus: number
    uid: string
    targets: SendTarget[]
    /** Epoch ms window the bridge may apply it in: grant start to service start. */
    notBefore: number
    notAfter: number
    /** Inputs new this week, left off ("3 inputs new this week are off in your wedge"). */
    newOff: number
    clamped: number
}

export interface DeskPlanContent {
    setlistId: string
    planRevision: number
    serviceStartMs: number
    /** Desk writes stop here (service start). */
    freezeAtMs: number
    /** When the service ends (start + 2 h); the bridge unfreezes after it. */
    serviceEndMs?: number
    channels: DeskChannel[]
    buses: DeskBus[]
    loads: DeskLoad[]
}

type RoomLike = Pick<StageRoom, "canvas" | "patch">

/** X32 input channels a strip name or colour can be written to. */
export const DESK_CHANNEL_MIN = 1
export const DESK_CHANNEL_MAX = 32

/**
 * Printable ASCII only (the bridge refuses to write anything else): accents
 * are dropped ("José" -> "Jose"), any other non-ASCII character removed.
 */
export function asciiName(raw: string): string {
    return raw
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^\x20-\x7e]/g, "")
        .replace(/\s+/g, " ")
        .trim()
}

function firstName(name: string): string {
    return asciiName(name).split(/\s+/)[0] ?? ""
}

/** A short instrument word: "Vocal 1" -> "Vox", "acoustic guitar" -> "Gtr"; "" when nothing fits. */
export function shortInstrumentWord(raw: string | undefined): string {
    const canon = canonicalInstrument(raw)
    if (!canon) return ""
    if (SHORT_WORD[canon]) return SHORT_WORD[canon]
    const w = canon.split(" ")[0] ?? ""
    return w ? (w[0].toUpperCase() + w.slice(1)).slice(0, 5) : ""
}

/** "Daniel Gtr", at most 12 characters; the instrument word is kept and the first name cut to fit. */
export function consoleStripName(personName: string, word: string): string {
    const first = firstName(personName)
    if (!word) return first.slice(0, CONSOLE_NAME_MAX)
    if (!first) return word.slice(0, CONSOLE_NAME_MAX)
    const room = CONSOLE_NAME_MAX - word.length - 1
    return room > 0 ? `${first.slice(0, room)} ${word}` : word.slice(0, CONSOLE_NAME_MAX)
}

function unique(name: string, used: Set<string>): string {
    if (!used.has(name)) return name
    for (let n = 2; n < 100; n++) {
        const suffix = ` ${n}`
        const candidate = `${name.slice(0, CONSOLE_NAME_MAX - suffix.length).trimEnd()}${suffix}`
        if (!used.has(candidate)) return candidate
    }
    return name
}

export interface DeskPlanOptions {
    setlistId: string
    planRevision: number
    serviceStartMs: number
    /** Service end, when known: written as `serviceEndMs`. */
    serviceEndMs?: number
    /** `config/monitor.monitorBuses`: only these buses are named, coloured or loaded (the bridge rejects any other). */
    monitorBuses: readonly number[]
}

/**
 * The desk plan for one final plan.
 *
 * - Channel names for inputs in use this week: `PatchInput.consoleName` when
 *   set, else the person's first name and a short instrument word (from the
 *   input's source, else the position's instrument or role), 12 characters at
 *   most. An input in use with nobody named at it keeps its patch source name.
 *   Inputs not in use are left off the plan (the desk keeps what it has).
 * - Each wedge bus with someone at it is named after its people and gets one
 *   colour; their channels share it. Every other channel in use is white.
 *   Buses not on the map are left alone.
 * - One usual-mix load per bus with exactly one granted person who has a usual
 *   mix. A shared wedge loads nothing.
 */
export function deriveDeskPlan(
    room: RoomLike,
    snap: StagePlanSnapshot,
    grants: Map<number, BusAssignment[]>,
    usualMixes: Map<string, UsualMix>,
    ceilings: unknown,
    opts: DeskPlanOptions,
): DeskPlanContent {
    const outputs = new Map((room.patch?.outputs ?? []).map((o) => [o.id, o]))
    const inputs = new Map<string, PatchInput>()
    for (const i of room.patch?.inputs ?? []) inputs.set(i.id, i)
    for (const i of snap.extraInputs ?? []) inputs.set(i.id, i)

    // Wedge item id -> bus, for wedges whose output is a wedge bus 1-5.
    const wedgeBus = new Map<string, number>()
    const buses: DeskBus[] = []
    for (const row of monitorList(room, snap)) {
        const out = outputs.get(row.outputId)
        const bus = out?.bus
        if (!out || out.kind !== "wedge" || typeof bus !== "number" || bus < WEDGE_BUS_MIN || bus > WEDGE_BUS_MAX) continue
        if (!opts.monitorBuses.includes(bus)) continue
        wedgeBus.set(row.wedgeItemId, bus)
        const names = [...new Set(row.positions.map((p) => snap.people?.[p.itemId]?.name).filter((n): n is string => !!n).map(firstName).filter(Boolean))]
        if (names.length === 0 || buses.some((b) => b.bus === bus)) continue
        buses.push({ bus, name: names.join(" & ").slice(0, CONSOLE_NAME_MAX).trimEnd(), color: WEDGE_COLOUR_BY_BUS[bus] ?? X32_COLOUR.white })
    }

    // Input id -> the first named position using it (and that position's wedge colour).
    const channels: DeskChannel[] = []
    const used = new Set<string>()
    const users = new Map<string, { position?: PositionItem; gearLabel?: string }>()
    for (const item of snap.items) {
        if (item.kind !== "position" && item.kind !== "gear") continue
        for (const id of item.inputIds ?? []) {
            const was = users.get(id)
            if (item.kind === "position") {
                const named = !!snap.people?.[item.id]?.name
                if (!was?.position || (named && !snap.people?.[was.position.id]?.name)) users.set(id, { position: item })
            } else if (!was) {
                users.set(id, { gearLabel: item.label })
            }
        }
    }
    const rows = [...users.entries()]
        .map(([id, u]) => ({ input: inputs.get(id), ...u }))
        .filter((r): r is { input: PatchInput; position?: PositionItem; gearLabel?: string } => !!r.input && typeof r.input.channel === "number")
        .sort((a, b) => (a.input.channel as number) - (b.input.channel as number))
    const seenCh = new Set<number>()
    for (const r of rows) {
        const ch = r.input.channel as number
        if (seenCh.has(ch) || ch < DESK_CHANNEL_MIN || ch > DESK_CHANNEL_MAX) continue
        seenCh.add(ch)
        const person = r.position ? snap.people?.[r.position.id] : undefined
        let name: string
        const fixed = r.input.consoleName ? asciiName(r.input.consoleName).slice(0, CONSOLE_NAME_MAX).trimEnd() : ""
        if (fixed) name = fixed
        else if (person?.name) {
            const word = shortInstrumentWord(r.input.source) || shortInstrumentWord(r.position?.instrument) || shortInstrumentWord(r.position?.role)
            name = consoleStripName(person.name, word)
        } else name = asciiName(r.input.source).slice(0, CONSOLE_NAME_MAX).trimEnd()
        if (!name) name = `Ch ${ch}`
        name = unique(name, used)
        used.add(name)
        const bus = person?.name && r.position?.wedgeId ? wedgeBus.get(r.position.wedgeId) : undefined
        const color = bus !== undefined && buses.some((b) => b.bus === bus) ? (WEDGE_COLOUR_BY_BUS[bus] ?? X32_COLOUR.white) : X32_COLOUR.white
        channels.push({ ch, name, color })
    }

    const loads: DeskLoad[] = []
    for (const [bus, occupants] of [...grants.entries()].sort((a, b) => a[0] - b[0])) {
        if (occupants.length !== 1 || !opts.monitorBuses.includes(bus)) continue
        const g = occupants[0]
        const mix = usualMixes.get(g.userId)
        if (!mix) continue
        const r = resolveUsualMix(mix, room, snap, bus, ceilings)
        loads.push({
            loadId: `${opts.setlistId}:${opts.planRevision}:${bus}:${g.userId}`,
            loadKey: `${opts.setlistId}:${bus}:${g.userId}`,
            bus,
            uid: g.userId,
            targets: r.targets.filter((t) => t.ch >= DESK_CHANNEL_MIN && t.ch <= DESK_CHANNEL_MAX),
            notBefore: g.startsAt ?? 0,
            notAfter: opts.serviceStartMs,
            newOff: r.newSources,
            clamped: r.clamped,
        })
    }

    return {
        setlistId: opts.setlistId,
        planRevision: opts.planRevision,
        serviceStartMs: opts.serviceStartMs,
        freezeAtMs: opts.serviceStartMs,
        ...(typeof opts.serviceEndMs === "number" ? { serviceEndMs: opts.serviceEndMs } : {}),
        channels,
        buses: buses.sort((a, b) => a.bus - b.bus),
        loads,
    }
}

/**
 * Every problem that would make the bridge reject the whole desk plan (PR #105
 * contract): a malformed channel, bus, load or target, or a bus or load outside
 * `monitorBuses`. Empty = safe to publish.
 */
export function deskPlanProblems(plan: DeskPlanContent, monitorBuses: readonly number[]): string[] {
    const out: string[] = []
    const isInt = (n: unknown, lo: number, hi: number) => typeof n === "number" && Number.isInteger(n) && n >= lo && n <= hi
    const okName = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= CONSOLE_NAME_MAX && /^[\x20-\x7e]+$/.test(s)
    const isMs = (n: unknown) => typeof n === "number" && Number.isFinite(n)
    if (!isMs(plan.serviceStartMs) || !isMs(plan.freezeAtMs)) out.push("service start")
    if (plan.serviceEndMs !== undefined && (!isMs(plan.serviceEndMs) || !(plan.serviceEndMs > plan.freezeAtMs))) out.push("service end")
    plan.channels.forEach((c, i) => {
        if (!isInt(c.ch, DESK_CHANNEL_MIN, DESK_CHANNEL_MAX) || !okName(c.name) || !isInt(c.color, 0, 15)) out.push(`channels[${i}]`)
    })
    plan.buses.forEach((b, i) => {
        if (!isInt(b.bus, 1, 16) || !monitorBuses.includes(b.bus) || !okName(b.name) || !isInt(b.color, 0, 15)) out.push(`buses[${i}]`)
    })
    const loadIds = new Set<string>()
    plan.loads.forEach((l, i) => {
        const dup = typeof l.loadId === "string" && loadIds.has(l.loadId)
        if (typeof l.loadId === "string") loadIds.add(l.loadId)
        if (
            typeof l.loadId !== "string" ||
            !l.loadId ||
            typeof l.loadKey !== "string" ||
            !l.loadKey ||
            dup ||
            typeof l.uid !== "string" ||
            !l.uid ||
            !isInt(l.bus, 1, 16) ||
            !monitorBuses.includes(l.bus) ||
            !isMs(l.notBefore) ||
            !isMs(l.notAfter) ||
            !(l.notBefore <= l.notAfter) ||
            !Array.isArray(l.targets)
        ) {
            out.push(`loads[${i}]`)
            return
        }
        l.targets.forEach((t, j) => {
            if (!isInt(t.ch, DESK_CHANNEL_MIN, DESK_CHANNEL_MAX) || typeof t.level !== "number" || !(t.level >= 0 && t.level <= 1) || typeof t.on !== "boolean") out.push(`loads[${i}].targets[${j}]`)
        })
    })
    return out
}
