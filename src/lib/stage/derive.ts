import type {
    PatchInput,
    PatchOutput,
    PositionItem,
    SeatingItem,
    StageItem,
    StagePerson,
    StagePlanNotes,
    StageRoom,
    StageView,
} from "@/types/stage"

/**
 * Stage maps — derived lists and warnings (DESIGN.md §4 "Derivations").
 * Pure functions: no Firestore, no DOM, no clock. They run on the server, in
 * tests and in the browser alike.
 */

/** Anything that holds items: a layout, a plan, or a plan snapshot. */
export interface ItemsHolder {
    items: StageItem[]
    people?: Record<string, StagePerson>
    extraInputs?: PatchInput[]
    /** A plan's notes by reader; a layout's single note is a string (ignored by planDiff). */
    notes?: StagePlanNotes | string
}

type RoomLike = Pick<StageRoom, "canvas" | "patch">

// ── helpers ─────────────────────────────────────────────────────────────────

export function positionLabel(p: PositionItem): string {
    return p.instrument && p.instrument.toLowerCase() !== p.role.toLowerCase() ? `${p.role} (${p.instrument})` : p.role
}

/** Most chairs one seating block may hold, and one map in all (schema.ts enforces; render.ts stops drawing past them). */
export const MAX_CHAIRS_PER_SEATING = 2000
export const MAX_CHAIRS_TOTAL = 5000

/** Chairs in each row (rows) or band (arc, ring) of a seating block, front/inner first. */
export function chairsPerRow(s: Pick<SeatingItem, "rows" | "chairs">): number[] {
    const count = s.rows > 0 ? s.rows : s.chairs.length
    const out: number[] = []
    for (let i = 0; i < count; i++) {
        const n = s.chairs[i] ?? s.chairs[s.chairs.length - 1] ?? 0
        out.push(Math.max(0, Math.floor(n)))
    }
    return out
}

export function seatingTotal(s: Pick<SeatingItem, "rows" | "chairs">): number {
    return chairsPerRow(s).reduce((a, b) => a + b, 0)
}

/** Every input a holder can reference: the house patch plus this week's extras. */
function inputIndex(room: RoomLike, holder: ItemsHolder): Map<string, { input: PatchInput; extra: boolean }> {
    const m = new Map<string, { input: PatchInput; extra: boolean }>()
    for (const i of room.patch?.inputs ?? []) m.set(i.id, { input: i, extra: false })
    for (const i of holder.extraInputs ?? []) m.set(i.id, { input: i, extra: true })
    return m
}

function byChannel(a: { channel?: number; source: string }, b: { channel?: number; source: string }): number {
    const ca = a.channel ?? Number.POSITIVE_INFINITY
    const cb = b.channel ?? Number.POSITIVE_INFINITY
    if (ca !== cb) return ca - cb
    return a.source.localeCompare(b.source)
}

// ── inputList ───────────────────────────────────────────────────────────────

export interface InputUser {
    itemId: string
    kind: "position" | "gear"
    /** Position role, or gear label. */
    label: string
    person?: string
}

export interface InputRow {
    inputId: string
    channel?: number
    source: string
    mic?: string
    di?: boolean
    stand?: string
    phantom?: boolean
    notes?: string
    /** One-off input this week, not in the house patch. */
    extra: boolean
    usedBy: InputUser[]
}

export interface InputListResult {
    /** Inputs in use this week, ordered by channel. */
    inUse: InputRow[]
    /** House inputs no placed item references: "not in use this week". */
    notInUse: InputRow[]
}

export function inputList(room: RoomLike, holder: ItemsHolder): InputListResult {
    const index = inputIndex(room, holder)
    const users = new Map<string, InputUser[]>()
    for (const item of holder.items) {
        if (item.kind !== "position" && item.kind !== "gear") continue
        for (const id of item.inputIds ?? []) {
            const user: InputUser =
                item.kind === "position"
                    ? { itemId: item.id, kind: "position", label: positionLabel(item), ...(holder.people?.[item.id]?.name ? { person: holder.people[item.id].name } : {}) }
                    : { itemId: item.id, kind: "gear", label: item.label }
            const list = users.get(id) ?? []
            list.push(user)
            users.set(id, list)
        }
    }
    const row = (input: PatchInput, extra: boolean): InputRow => {
        const r: InputRow = { inputId: input.id, source: input.source, extra, usedBy: users.get(input.id) ?? [] }
        if (input.channel !== undefined) r.channel = input.channel
        if (input.mic) r.mic = input.mic
        if (input.di !== undefined) r.di = input.di
        if (input.stand) r.stand = input.stand
        if (input.phantom !== undefined) r.phantom = input.phantom
        if (input.notes) r.notes = input.notes
        return r
    }
    const inUse: InputRow[] = []
    const notInUse: InputRow[] = []
    for (const { input, extra } of index.values()) {
        if (extra || users.has(input.id)) inUse.push(row(input, extra))
        else notInUse.push(row(input, false))
    }
    inUse.sort(byChannel)
    notInUse.sort(byChannel)
    return { inUse, notInUse }
}

// ── monitorList ─────────────────────────────────────────────────────────────

export interface MonitorRow {
    wedgeItemId: string
    outputId: string
    /** The output's label, or the output id when the room has no such output. */
    label: string
    bus?: number
    /** false when the wedge points at an output the room's patch lacks. */
    outputKnown: boolean
    positions: Array<{ itemId: string; label: string; person?: string }>
}

export function monitorList(room: RoomLike, holder: ItemsHolder): MonitorRow[] {
    const outputs = new Map<string, PatchOutput>((room.patch?.outputs ?? []).map((o) => [o.id, o]))
    const rows: MonitorRow[] = []
    for (const item of holder.items) {
        if (item.kind !== "wedge") continue
        const out = outputs.get(item.outputId)
        const positions = holder.items
            .filter((p): p is PositionItem => p.kind === "position" && p.wedgeId === item.id)
            .map((p) => ({
                itemId: p.id,
                label: positionLabel(p),
                ...(holder.people?.[p.id]?.name ? { person: holder.people[p.id].name } : {}),
            }))
        rows.push({
            wedgeItemId: item.id,
            outputId: item.outputId,
            label: out?.label ?? item.outputId,
            ...(out?.bus !== undefined ? { bus: out.bus } : {}),
            outputKnown: !!out,
            positions,
        })
    }
    return rows.sort((a, b) => (a.bus ?? Number.POSITIVE_INFINITY) - (b.bus ?? Number.POSITIVE_INFINITY) || a.label.localeCompare(b.label))
}

// ── seatingSummary ──────────────────────────────────────────────────────────

export interface SeatingSummary {
    blocks: Array<{ itemId: string; label: string; shape: SeatingItem["shape"]; rows: number; chairs: number }>
    total: number
}

export function seatingSummary(holder: Pick<ItemsHolder, "items">): SeatingSummary {
    const blocks = holder.items
        .filter((i): i is SeatingItem => i.kind === "seating")
        .map((s) => ({
            itemId: s.id,
            label: s.label || "Seating",
            shape: s.shape,
            rows: chairsPerRow(s).length,
            chairs: seatingTotal(s),
        }))
    return { blocks, total: blocks.reduce((a, b) => a + b.chairs, 0) }
}

// ── validate ────────────────────────────────────────────────────────────────

export type StageWarningCode =
    | "duplicate_item_id"
    | "input_shared"
    | "position_no_input"
    | "unknown_input"
    | "wedge_no_output"
    | "unknown_wedge"
    | "outside_canvas"
    | "role_unfilled"
    | "seating_rows_mismatch"
    | "cable_crosses_walkway"

export interface StageWarning {
    code: StageWarningCode
    message: string
    itemId?: string
}

function itemName(item: StageItem): string {
    switch (item.kind) {
        case "position":
            return positionLabel(item)
        case "wedge":
            return `wedge ${item.id}`
        case "seating":
            return item.label || "seating block"
        case "furniture":
        case "gear":
            return item.label
        case "power":
            return item.label || "power"
        case "cable":
            return item.label || "cable"
        case "label":
            return `label "${item.text}"`
    }
}

function itemPoints(item: StageItem): Array<[number, number]> {
    if (item.kind === "cable") return item.points
    return [[item.x, item.y]]
}

/**
 * Warnings, never refusals: an input used twice, a position with no input, a
 * wedge with no output, an item outside the canvas, a role left unfilled
 * (only for a holder with `people`, i.e. a plan).
 */
export function validate(room: RoomLike, holder: ItemsHolder, opts: { checkPeople?: boolean } = {}): StageWarning[] {
    const warnings: StageWarning[] = []
    const index = inputIndex(room, holder)
    const outputs = new Set((room.patch?.outputs ?? []).map((o) => o.id))
    const wedgeIds = new Set(holder.items.filter((i) => i.kind === "wedge").map((i) => i.id))
    const width = room.canvas?.width ?? 1000
    const height = room.canvas?.height ?? 600

    const seen = new Set<string>()
    for (const item of holder.items) {
        if (seen.has(item.id)) warnings.push({ code: "duplicate_item_id", message: `Two items share the id '${item.id}'.`, itemId: item.id })
        seen.add(item.id)
    }

    const usage = new Map<string, string[]>()
    for (const item of holder.items) {
        if (item.kind === "position" || item.kind === "gear") {
            for (const id of item.inputIds ?? []) {
                if (!index.has(id)) {
                    warnings.push({ code: "unknown_input", message: `${itemName(item)} uses input '${id}', which is not in the room's patch or this week's extra inputs.`, itemId: item.id })
                }
                usage.set(id, [...(usage.get(id) ?? []), item.id])
            }
        }
        if (item.kind === "position") {
            if (!item.inputIds || item.inputIds.length === 0) {
                warnings.push({ code: "position_no_input", message: `${itemName(item)} has no input.`, itemId: item.id })
            }
            if (item.wedgeId && !wedgeIds.has(item.wedgeId)) {
                warnings.push({ code: "unknown_wedge", message: `${itemName(item)} points at wedge '${item.wedgeId}', which is not on the map.`, itemId: item.id })
            }
            if (opts.checkPeople ?? holder.people !== undefined) {
                if (!holder.people?.[item.id]?.name) {
                    warnings.push({ code: "role_unfilled", message: `No one is set for ${itemName(item)}.`, itemId: item.id })
                }
            }
        }
        if (item.kind === "wedge" && (!item.outputId || !outputs.has(item.outputId))) {
            warnings.push({
                code: "wedge_no_output",
                message: item.outputId ? `Wedge '${item.id}' feeds '${item.outputId}', which is not an output in the room's patch.` : `Wedge '${item.id}' has no output.`,
                itemId: item.id,
            })
        }
        if (item.kind === "seating") {
            if (item.rows > 0 && item.chairs.length !== item.rows && item.chairs.length !== 1) {
                warnings.push({
                    code: "seating_rows_mismatch",
                    message: `${itemName(item)} has ${item.rows} rows but ${item.chairs.length} chair counts; the last count fills the rest.`,
                    itemId: item.id,
                })
            }
        }
        if (item.kind === "cable" && item.crossesWalkway) {
            warnings.push({ code: "cable_crosses_walkway", message: `${itemName(item)} crosses a walkway: tape it down or cover it.`, itemId: item.id })
        }
        if (itemPoints(item).some(([x, y]) => x < 0 || y < 0 || x > width || y > height)) {
            warnings.push({ code: "outside_canvas", message: `${itemName(item)} is outside the room's drawing.`, itemId: item.id })
        }
    }
    for (const [id, users] of usage) {
        if (users.length > 1) {
            const names = users.map((u) => itemName(holder.items.find((i) => i.id === u)!))
            warnings.push({ code: "input_shared", message: `Input '${index.get(id)?.input.source ?? id}' is used by ${names.join(" and ")}.` })
        }
    }
    return warnings
}

export interface RoomWarning {
    code: "duplicate_id" | "duplicate_channel" | "unknown_device"
    message: string
}

/** Warnings about a room's own patch: repeated ids or channels, links to devices that are not listed. */
export function validateRoom(room: Pick<StageRoom, "patch" | "base">): RoomWarning[] {
    const out: RoomWarning[] = []
    const patch = room.patch ?? { inputs: [], outputs: [], devices: [], links: [] }
    const dupes = (label: string, ids: string[]) => {
        const seen = new Set<string>()
        for (const id of ids) {
            if (seen.has(id)) out.push({ code: "duplicate_id", message: `Two ${label} share the id '${id}'.` })
            seen.add(id)
        }
    }
    dupes("inputs", patch.inputs.map((i) => i.id))
    dupes("outputs", patch.outputs.map((o) => o.id))
    dupes("devices", patch.devices.map((d) => d.id))
    dupes("links", patch.links.map((l) => l.id))
    dupes("base shapes", (room.base ?? []).map((b) => b.id))
    const channels = new Map<number, string[]>()
    for (const i of patch.inputs) if (i.channel !== undefined) channels.set(i.channel, [...(channels.get(i.channel) ?? []), i.source])
    for (const [ch, srcs] of channels) if (srcs.length > 1) out.push({ code: "duplicate_channel", message: `Channel ${ch} is given to ${srcs.join(" and ")}.` })
    const devices = new Set(patch.devices.map((d) => d.id))
    for (const l of patch.links) {
        for (const end of [l.from.device, l.to.device]) if (!devices.has(end)) out.push({ code: "unknown_device", message: `Link '${l.id}' names device '${end}', which is not listed.` })
    }
    for (const x of [...patch.inputs, ...patch.outputs]) {
        if (x.device && !devices.has(x.device)) out.push({ code: "unknown_device", message: `'${x.id}' is on device '${x.device}', which is not listed.` })
    }
    return out
}

// ── planDiff ────────────────────────────────────────────────────────────────

const FACILITIES_KINDS = new Set<StageItem["kind"]>(["position", "seating", "furniture", "power", "label"])
const SOUND_KINDS = new Set<StageItem["kind"]>(["position", "wedge", "gear", "power", "cable", "label"])

function relevant(kind: StageItem["kind"], view: StageView): boolean {
    if (view === "facilities") return FACILITIES_KINDS.has(kind)
    if (view === "sound") return SOUND_KINDS.has(kind)
    return true
}

function describe(item: StageItem, room?: RoomLike): string {
    switch (item.kind) {
        case "position":
            return `position ${positionLabel(item)}`
        case "wedge": {
            const out = room?.patch?.outputs.find((o) => o.id === item.outputId)
            return `wedge for ${out?.label ?? item.outputId}`
        }
        case "seating":
            return `seating ${item.label || item.id}`
        case "furniture":
            return `${item.type} "${item.label}"`
        case "gear":
            return `${item.type} "${item.label}"`
        case "power":
            return `power ${item.label || item.id}`
        case "cable":
            return `cable ${item.label || item.id}`
        case "label":
            return `label "${item.text}"`
    }
}

const MOVE_EPSILON = 5

const rotOf = (i: StageItem): number => ("rot" in i && typeof i.rot === "number" ? i.rot : 0)

function moved(a: StageItem, b: StageItem): boolean {
    if (a.kind === "cable" || b.kind === "cable") return JSON.stringify(itemPoints(a)) !== JSON.stringify(itemPoints(b))
    return Math.abs(a.x - b.x) > MOVE_EPSILON || Math.abs(a.y - b.y) > MOVE_EPSILON || rotOf(a) !== rotOf(b)
}

function stripPlacement(item: StageItem): Record<string, unknown> {
    const { x: _x, y: _y, rot: _r, ...rest } = item as StageItem & { x?: number; y?: number; rot?: number }
    return rest
}

/**
 * A plain-language list of what changed between two versions of a plan
 * (a: before, b: after), filtered to what a facilities or sound reader cares
 * about. `a` undefined (first finalize) yields an empty list.
 */
export function planDiff(a: ItemsHolder | undefined, b: ItemsHolder, view: StageView = "full", room?: RoomLike): string[] {
    if (!a) return []
    const out: string[] = []
    const before = new Map(a.items.map((i) => [i.id, i]))
    const after = new Map(b.items.map((i) => [i.id, i]))

    for (const item of b.items) {
        if (!relevant(item.kind, view)) continue
        const was = before.get(item.id)
        if (!was) {
            out.push(`Added ${describe(item, room)}.`)
            continue
        }
        if (item.kind === "seating" && was.kind === "seating") {
            const now = seatingTotal(item)
            const then = seatingTotal(was)
            if (now !== then) out.push(`${item.label || "Seating"}: ${now} chairs, was ${then}.`)
            else if (JSON.stringify(stripPlacement(item)) !== JSON.stringify(stripPlacement(was))) out.push(`Changed the arrangement of ${describe(item, room)}.`)
        } else if (JSON.stringify(stripPlacement(item)) !== JSON.stringify(stripPlacement(was))) {
            if (item.kind === "position" && was.kind === "position") {
                if (view !== "facilities" && JSON.stringify(item.inputIds ?? []) !== JSON.stringify(was.inputIds ?? [])) out.push(`${positionLabel(item)}: inputs changed.`)
                if (view !== "facilities" && (item.wedgeId ?? "") !== (was.wedgeId ?? "")) out.push(`${positionLabel(item)}: now on a different wedge.`)
                if (item.role !== was.role || item.instrument !== was.instrument) out.push(`${positionLabel(was)} is now ${positionLabel(item)}.`)
                if ((item.seated ?? false) !== (was.seated ?? false)) out.push(`${positionLabel(item)}: ${item.seated ? "now seated" : "now standing"}.`)
            } else {
                out.push(`Changed ${describe(item, room)}.`)
            }
        }
        if (moved(item, was)) out.push(`Moved ${describe(item, room)}.`)
    }
    for (const item of a.items) {
        if (!relevant(item.kind, view)) continue
        if (!after.has(item.id)) out.push(`Removed ${describe(item, room)}.`)
    }

    // People: who stands where matters to sound (and names on the facilities map).
    for (const item of b.items) {
        if (item.kind !== "position") continue
        const now = b.people?.[item.id]?.name
        const then = a.people?.[item.id]?.name
        if (now === then) continue
        if (now && then) out.push(`${positionLabel(item)}: ${now}, was ${then}.`)
        else if (now) out.push(`${positionLabel(item)}: ${now}.`)
        else if (then) out.push(`${positionLabel(item)}: no one set (was ${then}).`)
    }

    if (view !== "facilities") {
        const xa = new Map((a.extraInputs ?? []).map((i) => [i.id, i]))
        const xb = new Map((b.extraInputs ?? []).map((i) => [i.id, i]))
        for (const [id, i] of xb) if (!xa.has(id)) out.push(`Extra input: ${i.source}${i.channel !== undefined ? ` (ch ${i.channel})` : ""}.`)
        for (const [id, i] of xa) if (!xb.has(id)) out.push(`Extra input removed: ${i.source}.`)
    }

    const noteOf = (h: ItemsHolder, key: keyof StagePlanNotes) => (h.notes && typeof h.notes === "object" ? (h.notes[key] ?? "") : "")
    const note = (key: keyof StagePlanNotes, label: string) => {
        if (noteOf(a, key) !== noteOf(b, key)) out.push(`${label} changed.`)
    }
    note("general", "General note")
    if (view !== "sound") note("facilities", "Room set-up note")
    if (view !== "facilities") note("sound", "Sound note")
    return out
}
