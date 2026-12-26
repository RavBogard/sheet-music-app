import type {
    BaseShape,
    HousePatch,
    PatchDevice,
    PatchInput,
    SeatingItem,
    StageItem,
    StageRoom,
    StageView,
} from "@/types/stage"
import { chairsPerRow, MAX_CHAIRS_PER_SEATING, MAX_CHAIRS_TOTAL, positionLabel, seatingTotal, type ItemsHolder } from "./derive"

/**
 * Stage maps — the drawing (DESIGN.md §5). Pure string building: no DOM, no
 * React, no browser APIs, so the same function runs on the server (PDF and the
 * MCP preview), in tests and in the browser.
 *
 * Conventions: the audience is at the bottom and labelled; stage left and
 * stage right are labelled from the performer's view (the performer faces the
 * audience, so stage left is on the reader's right); a title strip carries the
 * room, layout, service date, revision and "as of". It prints in black on
 * white: colour is only ever a second cue (a warning cable is also dashed and
 * labelled).
 *
 * Geometry: base shapes with w/h are placed by their top-left corner (they are
 * the room's fabric); items are placed by their centre (they get dragged).
 * Every element carries an id: `base-<id>`, `item-<id>`, `device-<id>`,
 * `link-<id>`, so tests and the web editor can find them.
 */

const INK = "#18202E"
const QUIET = "#556072"
const HAIRLINE = "#C9D2EA"
const TAG = "#EEF1F7"
const WARN = "#8E2E3B"
const FONT = "DejaVu Sans, Assistant, Arial, sans-serif"

const MARGIN_X = 60
const TITLE_H = 72
const AUDIENCE_H = 56

export type EventWord = "service" | "show"

/** "Service Dec 12", or "Show Dec 12" for a band. */
export function eventDateLabel(date: string, word: EventWord = "service"): string {
    return `${word === "show" ? "Show" : "Service"} ${date}`
}

export interface StageRenderMeta {
    layoutName?: string
    serviceDate?: string
    /** What the date is of; "service" unless the tenant says otherwise (vocab.ts eventWord). */
    eventWord?: EventWord
    revision?: number
    /** Human "as of" text; the caller formats it in the tenant's time zone. */
    asOf?: string
    status?: string
}

export interface StageRenderOptions {
    view: StageView
    meta?: StageRenderMeta
}

const VIEW_TITLE: Record<StageView, string> = { full: "Everything", facilities: "Room set-up", sound: "Sound" }

export function esc(s: unknown): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;")
}

const n = (v: number) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : 0)

function text(x: number, y: number, s: string, opts: { size?: number; weight?: number; anchor?: "start" | "middle" | "end"; fill?: string; cls?: string; transform?: string } = {}): string {
    const attrs = [
        `x="${n(x)}"`,
        `y="${n(y)}"`,
        `font-size="${opts.size ?? 12}"`,
        `text-anchor="${opts.anchor ?? "middle"}"`,
        `fill="${opts.fill ?? INK}"`,
    ]
    if (opts.weight) attrs.push(`font-weight="${opts.weight}"`)
    if (opts.cls) attrs.push(`class="${opts.cls}"`)
    if (opts.transform) attrs.push(`transform="${opts.transform}"`)
    return `<text ${attrs.join(" ")}>${esc(s)}</text>`
}

function place(x: number, y: number, rot?: number): string {
    return `translate(${n(x)} ${n(y)})${rot ? ` rotate(${n(rot)})` : ""}`
}

// ── base ────────────────────────────────────────────────────────────────────

function renderBase(shape: BaseShape): string {
    const id = `base-${esc(shape.id)}`
    const label = shape.label ? text((shape.x ?? 0) + (shape.w ?? 0) / 2, (shape.y ?? 0) + (shape.h ?? 0) / 2 + 4, shape.label, { size: 11, fill: QUIET }) : ""
    const rot = shape.rot ? ` transform="rotate(${n(shape.rot)} ${n(shape.x + (shape.w ?? 0) / 2)} ${n(shape.y + (shape.h ?? 0) / 2)})"` : ""
    switch (shape.kind) {
        case "wall": {
            const pts = shape.points?.length ? shape.points : [[shape.x, shape.y], [shape.x + (shape.w ?? 0), shape.y + (shape.h ?? 0)]]
            return `<g id="${id}" data-kind="wall"><polyline points="${pts.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")}" fill="none" stroke="${INK}" stroke-width="5" stroke-linecap="square"/></g>`
        }
        case "area":
        case "platform":
        case "booth": {
            const fill = shape.kind === "platform" ? TAG : "none"
            const dash = shape.kind === "area" ? ` stroke-dasharray="6 4"` : ""
            return `<g id="${id}" data-kind="${shape.kind}"${rot}><rect x="${n(shape.x)}" y="${n(shape.y)}" width="${n(shape.w ?? 80)}" height="${n(shape.h ?? 60)}" fill="${fill}" stroke="${INK}" stroke-width="1.5"${dash}/>${label}</g>`
        }
        case "door": {
            const w = shape.w ?? 40
            return `<g id="${id}" data-kind="door" transform="${place(shape.x, shape.y, shape.rot)}"><line x1="0" y1="0" x2="${n(w)}" y2="0" stroke="#fff" stroke-width="6"/><path d="M0 0 L0 ${n(-w)} A${n(w)} ${n(w)} 0 0 1 ${n(w)} 0" fill="none" stroke="${INK}" stroke-width="1"/>${shape.label ? text(w / 2, 14, shape.label, { size: 10, fill: QUIET }) : ""}</g>`
        }
        case "floorbox":
            return `<g id="${id}" data-kind="floorbox" transform="${place(shape.x, shape.y, shape.rot)}"><rect x="-9" y="-9" width="18" height="18" fill="#fff" stroke="${INK}" stroke-width="1.5"/>${text(0, 4, "FB", { size: 8, weight: 700 })}${shape.label ? text(0, 22, shape.label, { size: 10, fill: QUIET }) : ""}</g>`
        case "outlet":
            return `<g id="${id}" data-kind="outlet" transform="${place(shape.x, shape.y, shape.rot)}"><circle r="7" fill="#fff" stroke="${INK}" stroke-width="1.5"/><line x1="-3" y1="-3" x2="-3" y2="3" stroke="${INK}"/><line x1="3" y1="-3" x2="3" y2="3" stroke="${INK}"/>${shape.label ? text(0, 19, shape.label, { size: 10, fill: QUIET }) : ""}</g>`
        case "label":
            return `<g id="${id}" data-kind="label">${text(shape.x, shape.y, shape.label ?? "", { size: 13, fill: QUIET, weight: 600 })}</g>`
    }
}

// ── items ───────────────────────────────────────────────────────────────────

interface Ctx {
    view: StageView
    holder: ItemsHolder
    inputs: Map<string, PatchInput>
    outputs: Map<string, { label: string; bus?: number }>
    /** Chairs still allowed to be drawn in this render (MAX_CHAIRS_TOTAL to start). */
    chairBudget: { left: number }
}

function channelText(ids: string[] | undefined, ctx: Ctx): string {
    const parts = (ids ?? []).map((id) => {
        const i = ctx.inputs.get(id)
        if (!i) return id
        return i.channel !== undefined ? String(i.channel) : i.source
    })
    return parts.length ? `Ch ${parts.join(", ")}` : ""
}

function seatPositions(s: SeatingItem): Array<{ x: number; y: number; a: number }> {
    const rows = chairsPerRow(s)
    const gap = s.rowGap ?? 28
    const seats: Array<{ x: number; y: number; a: number }> = []
    if (s.shape === "rows") {
        const pitch = 22
        const aisleW = 30
        const aisles = Math.max(0, Math.floor(s.aisles ?? 0))
        const top = -((rows.length - 1) * gap) / 2
        rows.forEach((count, r) => {
            const sections = aisles + 1
            const perSection = Math.ceil(count / sections)
            const width = (count - 1) * pitch + aisles * aisleW
            for (let k = 0; k < count; k++) {
                const section = Math.floor(k / Math.max(1, perSection))
                seats.push({ x: -width / 2 + k * pitch + section * aisleW, y: top + r * gap, a: 0 })
            }
        })
        return seats
    }
    const r0 = s.radius ?? 120
    const span = s.shape === "ring" ? 360 : Math.min(360, Math.max(10, s.spanDeg ?? 120))
    rows.forEach((count, i) => {
        const r = r0 + i * gap
        for (let k = 0; k < count; k++) {
            const t = s.shape === "ring" ? k / Math.max(1, count) : count === 1 ? 0.5 : k / (count - 1)
            // 0deg points toward the audience (+y); the arc is centred on it.
            const deg = -span / 2 + t * span
            const rad = (deg * Math.PI) / 180
            seats.push({ x: r * Math.sin(rad), y: r * Math.cos(rad), a: -deg })
        }
    })
    return seats
}

function renderSeating(s: SeatingItem, budget: { left: number }): string {
    const total = seatingTotal(s)
    // Defensive even though the schema caps chairs: a block over the cap, or past
    // the whole map's budget, is drawn as an outline with its count, not chair by chair.
    if (total > MAX_CHAIRS_PER_SEATING || total > budget.left) {
        const caption = `${s.label ? `${s.label}: ` : ""}${total} chairs (not drawn)`
        return `<g id="item-${esc(s.id)}" data-kind="seating" data-chairs="${total}" data-drawn="false" transform="${place(s.x, s.y, s.rot)}"><rect x="-80" y="-30" width="160" height="60" fill="#fff" stroke="${INK}" stroke-width="1" stroke-dasharray="4 3"/>${text(0, 4, caption, { size: 12, weight: 700, cls: "chair-count" })}</g>`
    }
    budget.left -= total
    const seats = seatPositions(s)
        .map((p) => `<rect x="${n(p.x - 7)}" y="${n(p.y - 6)}" width="14" height="12" rx="2" fill="#fff" stroke="${INK}" stroke-width="1"${p.a ? ` transform="rotate(${n(p.a)} ${n(p.x)} ${n(p.y)})"` : ""}/>`)
        .join("")
    const caption = `${s.label ? `${s.label}: ` : ""}${total} chair${total === 1 ? "" : "s"}`
    const rows = chairsPerRow(s)
    const labelY = s.shape === "rows" ? ((rows.length - 1) * (s.rowGap ?? 28)) / 2 + 22 : 0
    return `<g id="item-${esc(s.id)}" data-kind="seating" data-chairs="${total}" transform="${place(s.x, s.y, s.rot)}">${seats}${text(0, labelY + 4, caption, { size: 12, weight: 700, cls: "chair-count" })}</g>`
}

function renderItem(item: StageItem, ctx: Ctx): string {
    const { view } = ctx
    const id = esc(item.id)
    switch (item.kind) {
        case "position": {
            const person = ctx.holder.people?.[item.id]?.name
            const lines: string[] = []
            if (view === "facilities") {
                lines.push(text(0, 30, positionLabel(item), { size: 10, fill: QUIET }))
                if (person) lines.push(text(0, 42, person, { size: 10, fill: QUIET }))
            } else {
                if (person) lines.push(text(0, 31, person, { size: 12, weight: 700, cls: "person" }))
                lines.push(text(0, person ? 44 : 31, positionLabel(item), { size: 10, fill: QUIET, cls: "role" }))
                const ch = channelText(item.inputIds, ctx)
                if (ch) lines.push(text(0, person ? 56 : 43, ch, { size: 10, cls: "channels" }))
            }
            const marker = item.seated
                ? `<rect x="-14" y="-14" width="28" height="28" rx="6" fill="#fff" stroke="${INK}" stroke-width="2"/>`
                : `<circle r="15" fill="#fff" stroke="${INK}" stroke-width="2"/>`
            const initial = (item.instrument || item.role || "?").trim().charAt(0).toUpperCase()
            return `<g id="item-${id}" data-kind="position">${`<g transform="${place(item.x, item.y, item.rot)}">${marker}${text(0, 4, initial, { size: 12, weight: 700 })}</g>`}<g transform="${place(item.x, item.y)}">${lines.join("")}</g></g>`
        }
        case "wedge": {
            if (view === "facilities") return ""
            const out = ctx.outputs.get(item.outputId)
            const mix = out ? (out.bus !== undefined ? `Mix ${out.bus}` : out.label) : `? ${item.outputId}`
            return `<g id="item-${id}" data-kind="wedge"><g transform="${place(item.x, item.y, item.rot)}"><path d="M-16 -8 L16 -8 L11 8 L-11 8 Z" fill="${TAG}" stroke="${out ? INK : WARN}" stroke-width="1.5"/></g>${text(item.x, item.y + 22, mix, { size: 10, weight: 700, cls: "mix" })}</g>`
        }
        case "seating":
            if (view === "sound") return ""
            return renderSeating(item, ctx.chairBudget)
        case "furniture": {
            if (view === "sound") return ""
            const w = item.w ?? 60
            const h = item.h ?? 30
            return `<g id="item-${id}" data-kind="furniture" transform="${place(item.x, item.y, item.rot)}"><rect x="${n(-w / 2)}" y="${n(-h / 2)}" width="${n(w)}" height="${n(h)}" fill="${TAG}" stroke="${INK}" stroke-width="1.5"/>${text(0, 4, item.label, { size: 10 })}</g>`
        }
        case "gear": {
            if (view === "facilities") return ""
            const ch = channelText(item.inputIds, ctx)
            return `<g id="item-${id}" data-kind="gear" transform="${place(item.x, item.y, item.rot)}"><rect x="-18" y="-11" width="36" height="22" rx="3" fill="#fff" stroke="${INK}" stroke-width="1.2"/>${text(0, 4, item.type.slice(0, 5), { size: 8 })}${text(0, 24, item.label, { size: 9, fill: QUIET })}${ch ? text(0, 35, ch, { size: 9 }) : ""}</g>`
        }
        case "power":
            return `<g id="item-${id}" data-kind="power" transform="${place(item.x, item.y)}"><rect x="-8" y="-8" width="16" height="16" fill="${INK}"/>${text(0, 4, "P", { size: 10, weight: 700, fill: "#fff" })}${item.label ? text(0, 20, item.label, { size: 9, fill: QUIET }) : ""}</g>`
        case "cable": {
            if (view === "facilities" || item.points.length < 2) return ""
            const pts = item.points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ")
            const color = item.crossesWalkway ? WARN : QUIET
            const [mx, my] = item.points[Math.floor(item.points.length / 2)]
            const caption = [item.label, item.crossesWalkway ? "crosses walkway" : ""].filter(Boolean).join(" · ")
            return `<g id="item-${id}" data-kind="cable"${item.crossesWalkway ? ` data-walkway="true"` : ""}><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="${item.crossesWalkway ? 3 : 1.5}" stroke-dasharray="${item.crossesWalkway ? "8 3" : "4 3"}"/>${caption ? text(mx, my - 6, caption, { size: 9, fill: color }) : ""}</g>`
        }
        case "label":
            return `<g id="item-${id}" data-kind="label">${text(item.x, item.y, item.text, { size: 12, weight: 600 })}</g>`
    }
}

/** Items drawn underneath others (seating and furniture first, people last). */
const LAYER: Record<StageItem["kind"], number> = { seating: 0, furniture: 1, cable: 2, power: 3, gear: 4, wedge: 5, position: 6, label: 7 }

/**
 * The stage map as an SVG string, in one of three views:
 *  - full: everything;
 *  - facilities: base, seating with counts, furniture, power, positions as plain markers;
 *  - sound: base (faint), positions with name, role and channel numbers, wedges
 *    with mix numbers, gear, power and cables.
 */
export function renderStageSvg(room: Pick<StageRoom, "name" | "canvas" | "base" | "patch">, holder: ItemsHolder, opts: StageRenderOptions): string {
    const view = opts.view
    const W = room.canvas?.width ?? 1000
    const H = room.canvas?.height ?? 600
    const totalW = W + MARGIN_X * 2
    const totalH = TITLE_H + H + AUDIENCE_H
    const ctx: Ctx = {
        view,
        holder,
        inputs: new Map([...(room.patch?.inputs ?? []), ...(holder.extraInputs ?? [])].map((i) => [i.id, i])),
        chairBudget: { left: MAX_CHAIRS_TOTAL },
        outputs: new Map((room.patch?.outputs ?? []).map((o) => [o.id, { label: o.label, ...(o.bus !== undefined ? { bus: o.bus } : {}) }])),
    }
    const meta = opts.meta ?? {}

    const titleLeft = [room.name, meta.layoutName].filter(Boolean).join(" · ")
    const titleRight = [
        meta.serviceDate ? eventDateLabel(meta.serviceDate, meta.eventWord) : "",
        meta.revision !== undefined ? `Revision ${meta.revision}` : "",
        meta.status === "draft" ? "DRAFT" : "",
        meta.asOf ? `As of ${meta.asOf}` : "",
    ]
        .filter(Boolean)
        .join(" · ")
    const title =
        `<g id="title-strip">` +
        `<rect x="0" y="0" width="${totalW}" height="${TITLE_H - 12}" fill="#fff" stroke="${INK}" stroke-width="1.5"/>` +
        text(16, 26, titleLeft, { size: 18, weight: 800, anchor: "start", cls: "title-room" }) +
        text(16, 47, VIEW_TITLE[view], { size: 13, weight: 600, anchor: "start", fill: QUIET, cls: "title-view" }) +
        text(totalW - 16, 26, titleRight, { size: 12, anchor: "end", cls: "title-meta" }) +
        `</g>`

    const baseOpacity = view === "sound" ? 0.35 : 1
    const base = `<g id="base" opacity="${baseOpacity}"><rect x="0" y="0" width="${W}" height="${H}" fill="none" stroke="${HAIRLINE}" stroke-width="1"/>${(room.base ?? []).map(renderBase).join("")}</g>`
    const items = [...holder.items]
        .sort((a, b) => LAYER[a.kind] - LAYER[b.kind])
        .map((i) => renderItem(i, ctx))
        .join("")

    const sideY = TITLE_H + H / 2
    const sides =
        text(MARGIN_X / 2, sideY, "STAGE RIGHT", { size: 12, weight: 700, fill: QUIET, transform: `rotate(-90 ${MARGIN_X / 2} ${n(sideY)})`, cls: "stage-right" }) +
        text(totalW - MARGIN_X / 2, sideY, "STAGE LEFT", { size: 12, weight: 700, fill: QUIET, transform: `rotate(90 ${totalW - MARGIN_X / 2} ${n(sideY)})`, cls: "stage-left" })
    const audienceY = TITLE_H + H + 14
    const audience =
        `<g id="audience">` +
        `<line x1="${MARGIN_X}" y1="${audienceY}" x2="${totalW - MARGIN_X}" y2="${audienceY}" stroke="${INK}" stroke-width="1" stroke-dasharray="2 4"/>` +
        text(totalW / 2, audienceY + 26, "AUDIENCE", { size: 14, weight: 800, cls: "audience-label" }) +
        `</g>`

    return (
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="${totalW}" height="${totalH}" font-family="${FONT}" data-view="${view}" role="img" aria-label="${esc(`${titleLeft} — ${VIEW_TITLE[view]}`)}">` +
        `<rect width="${totalW}" height="${totalH}" fill="#fff"/>` +
        title +
        sides +
        `<g id="canvas" transform="translate(${MARGIN_X} ${TITLE_H})">${base}<g id="items">${items}</g></g>` +
        audience +
        `</svg>`
    )
}

// ── signal flow ─────────────────────────────────────────────────────────────

const KIND_ORDER: Record<PatchDevice["kind"], number> = { stagebox: 0, snake: 1, console: 2, processor: 3, network: 3, amp: 4, speaker: 5, other: 6 }

/** Column of each device: the longest chain of links into it (kind order breaks cycles and isolates). */
function levels(patch: HousePatch): Map<string, number> {
    const ids = new Set(patch.devices.map((d) => d.id))
    const preds = new Map<string, string[]>()
    for (const l of patch.links) {
        if (!ids.has(l.from.device) || !ids.has(l.to.device) || l.from.device === l.to.device) continue
        preds.set(l.to.device, [...(preds.get(l.to.device) ?? []), l.from.device])
    }
    const memo = new Map<string, number>()
    const visiting = new Set<string>()
    const level = (id: string): number => {
        if (memo.has(id)) return memo.get(id)!
        if (visiting.has(id)) return 0
        visiting.add(id)
        const ps = preds.get(id) ?? []
        const v = ps.length ? Math.max(...ps.map((p) => level(p) + 1)) : 0
        visiting.delete(id)
        memo.set(id, v)
        return v
    }
    const out = new Map<string, number>()
    const linked = new Set(patch.links.flatMap((l) => [l.from.device, l.to.device]))
    for (const d of patch.devices) out.set(d.id, linked.has(d.id) ? level(d.id) : KIND_ORDER[d.kind] ?? 6)
    return out
}

/** A left-to-right block diagram of the house patch's devices and links. */
export function renderSignalFlowSvg(patch: HousePatch, opts: { title?: string } = {}): string {
    const BOX_W = 170
    const BOX_H = 54
    const COL_GAP = 170
    const ROW_GAP = 26
    const TOP = opts.title ? 50 : 16
    const lv = levels(patch)
    const columns = new Map<number, PatchDevice[]>()
    for (const d of patch.devices) {
        const c = lv.get(d.id) ?? 0
        columns.set(c, [...(columns.get(c) ?? []), d])
    }
    const colKeys = [...columns.keys()].sort((a, b) => a - b)
    const pos = new Map<string, { x: number; y: number }>()
    colKeys.forEach((c, ci) => {
        const ds = columns.get(c)!.sort((a, b) => (KIND_ORDER[a.kind] ?? 6) - (KIND_ORDER[b.kind] ?? 6) || a.label.localeCompare(b.label))
        ds.forEach((d, ri) => pos.set(d.id, { x: 16 + ci * (BOX_W + COL_GAP), y: TOP + ri * (BOX_H + ROW_GAP) }))
    })
    const maxRows = Math.max(1, ...[...columns.values()].map((v) => v.length))
    const width = 32 + Math.max(1, colKeys.length) * BOX_W + Math.max(0, colKeys.length - 1) * COL_GAP
    const height = TOP + maxRows * (BOX_H + ROW_GAP) + 10

    const boxes = patch.devices
        .map((d) => {
            const p = pos.get(d.id)!
            const sub = [d.model, d.location].filter(Boolean).join(" · ")
            return (
                `<g id="device-${esc(d.id)}" data-kind="${d.kind}">` +
                `<rect x="${p.x}" y="${p.y}" width="${BOX_W}" height="${BOX_H}" rx="4" fill="#fff" stroke="${INK}" stroke-width="${d.kind === "console" ? 2.5 : 1.5}"/>` +
                text(p.x + BOX_W / 2, p.y + 22, d.label, { size: 12, weight: 700 }) +
                text(p.x + BOX_W / 2, p.y + 38, sub || d.kind, { size: 9, fill: QUIET }) +
                `</g>`
            )
        })
        .join("")
    const links = patch.links
        .map((l) => {
            const a = pos.get(l.from.device)
            const b = pos.get(l.to.device)
            if (!a || !b) return ""
            const x1 = a.x + BOX_W
            const y1 = a.y + BOX_H / 2
            const x2 = b.x
            const y2 = b.y + BOX_H / 2
            const mx = (x1 + x2) / 2
            const caption = [l.from.socket && l.to.socket ? `${l.from.socket} → ${l.to.socket}` : l.from.socket || l.to.socket || "", l.cable || l.label || ""]
                .filter(Boolean)
                .join(" · ")
            return (
                `<g id="link-${esc(l.id)}">` +
                `<path d="M${n(x1)} ${n(y1)} C${n(mx)} ${n(y1)} ${n(mx)} ${n(y2)} ${n(x2)} ${n(y2)}" fill="none" stroke="${INK}" stroke-width="1.3" marker-end="url(#arrow)"/>` +
                (caption ? text(mx, (y1 + y2) / 2 - 5, caption, { size: 9, fill: QUIET }) : "") +
                `</g>`
            )
        })
        .join("")
    return (
        `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" font-family="${FONT}" role="img" aria-label="${esc(opts.title ?? "Signal flow")}">` +
        `<defs><marker id="arrow" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0 L10 5 L0 10 Z" fill="${INK}"/></marker></defs>` +
        `<rect width="${width}" height="${height}" fill="#fff"/>` +
        (opts.title ? text(16, 30, opts.title, { size: 16, weight: 800, anchor: "start" }) : "") +
        links +
        boxes +
        `</svg>`
    )
}
