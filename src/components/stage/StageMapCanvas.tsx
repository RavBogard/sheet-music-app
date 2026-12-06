"use client"

import { useRef } from "react"
import type { StageItem } from "@/types/stage"

/**
 * Stage maps — the drawing, and in edit mode the pointer editor. The SVG is
 * the shared renderer's string (src/lib/stage/render.ts), so the page, the
 * share link and the PDF draw the same thing.
 *
 * Touch first (11" iPads): pointer events on the container, which holds the
 * pointer capture while the SVG underneath is redrawn. A press picks the
 * nearest item within a 22 px radius (a 44 px target) or the item's own size,
 * whichever is larger; dragging past a few pixels moves it, a press without
 * movement is a tap (the property sheet). Cables move by their points and are
 * not dragged here.
 */

export interface CanvasPoint {
    x: number
    y: number
}

const TAP_SLOP_PX = 6
const TARGET_RADIUS_PX = 22

type Draggable = Exclude<StageItem, { kind: "cable" }>

function isDraggable(i: StageItem): i is Draggable {
    return i.kind !== "cable"
}

/** The item's own reach in canvas units (big blocks are easier to grab). */
function reach(item: Draggable): number {
    switch (item.kind) {
        case "seating":
            return 60
        case "furniture":
            return Math.max(item.w ?? 60, item.h ?? 30) / 2
        case "position":
            return 18
        default:
            return 16
    }
}

interface Geometry {
    left: number
    top: number
    /** Canvas units per CSS pixel. */
    scale: number
    offsetX: number
    offsetY: number
}

function geometry(container: HTMLElement): Geometry | null {
    const svg = container.querySelector("svg")
    if (!svg) return null
    const rect = svg.getBoundingClientRect()
    const vb = (svg.getAttribute("viewBox") ?? "").split(/\s+/).map(Number)
    const vbW = vb[2]
    if (!rect.width || !vbW) return null
    const m = /translate\(([-\d.]+)[ ,]+([-\d.]+)\)/.exec(svg.querySelector("#canvas")?.getAttribute("transform") ?? "")
    return { left: rect.left, top: rect.top, scale: vbW / rect.width, offsetX: m ? Number(m[1]) : 0, offsetY: m ? Number(m[2]) : 0 }
}

function toCanvas(g: Geometry, clientX: number, clientY: number): CanvasPoint {
    return { x: (clientX - g.left) * g.scale - g.offsetX, y: (clientY - g.top) * g.scale - g.offsetY }
}

export function hitTest(items: StageItem[], p: CanvasPoint, unitsPerPx: number): Draggable | null {
    let best: Draggable | null = null
    let bestD = Infinity
    for (const item of items) {
        if (!isDraggable(item)) continue
        const d = Math.hypot(item.x - p.x, item.y - p.y)
        const r = Math.max(TARGET_RADIUS_PX * unitsPerPx, reach(item))
        if (d <= r && d < bestD) {
            best = item
            bestD = d
        }
    }
    return best
}

export interface StageMapCanvasProps {
    svg: string
    items: StageItem[]
    editing: boolean
    label: string
    /** Live position while dragging (the parent redraws). */
    onDrag?: (itemId: string, at: CanvasPoint) => void
    /** The drop: the parent saves a move_item. */
    onMove?: (itemId: string, at: CanvasPoint) => void
    onTap?: (itemId: string) => void
}

export function StageMapCanvas({ svg, items, editing, label, onDrag, onMove, onTap }: StageMapCanvasProps) {
    const ref = useRef<HTMLDivElement>(null)
    const drag = useRef<{ id: string; pointerId: number; g: Geometry; startX: number; startY: number; from: CanvasPoint; grab: CanvasPoint; moved: boolean; at: CanvasPoint } | null>(null)

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (!editing || !ref.current) return
        const g = geometry(ref.current)
        if (!g) return
        const p = toCanvas(g, e.clientX, e.clientY)
        const item = hitTest(items, p, g.scale)
        if (!item) return
        e.preventDefault()
        try {
            ref.current.setPointerCapture(e.pointerId)
        } catch {
            /* capture is a nicety (jsdom, old Safari) */
        }
        drag.current = { id: item.id, pointerId: e.pointerId, g, startX: e.clientX, startY: e.clientY, from: { x: item.x, y: item.y }, grab: p, moved: false, at: { x: item.x, y: item.y } }
    }

    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const d = drag.current
        if (!d || e.pointerId !== d.pointerId) return
        if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < TAP_SLOP_PX) return
        d.moved = true
        const p = toCanvas(d.g, e.clientX, e.clientY)
        d.at = { x: Math.round(d.from.x + p.x - d.grab.x), y: Math.round(d.from.y + p.y - d.grab.y) }
        onDrag?.(d.id, d.at)
    }

    const finish = (e: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
        const d = drag.current
        if (!d || e.pointerId !== d.pointerId) return
        drag.current = null
        try {
            ref.current?.releasePointerCapture(e.pointerId)
        } catch {
            /* see above */
        }
        if (cancelled) return
        if (d.moved) onMove?.(d.id, d.at)
        else onTap?.(d.id)
    }

    return (
        <div
            ref={ref}
            data-testid="stage-map"
            data-editing={editing ? "true" : "false"}
            role="img"
            aria-label={label}
            className={`stage-map w-full select-none overflow-hidden rounded-[10px] border border-border bg-white [&_svg]:block [&_svg]:h-auto [&_svg]:w-full ${editing ? "cursor-grab touch-none" : ""}`}
            onPointerDown={onPointerDown}
            onPointerMove={onPointerMove}
            onPointerUp={(e) => finish(e, false)}
            onPointerCancel={(e) => finish(e, true)}
            dangerouslySetInnerHTML={{ __html: svg }}
        />
    )
}
