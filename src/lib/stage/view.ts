import type { PatchInput, StageItem, StagePlan, StagePlanNotes, StageRoom } from "@/types/stage"

/**
 * Stage maps — what a page, the share link and the printed sheet see of a
 * plan: its content and nothing else. Pure and client-safe. No ids of people
 * (uids, contact ids), no orgId, no who-finalized, no finalized copy, no
 * email settings: the public share page renders exactly this, so whatever is
 * not copied here cannot leak through it.
 */

export interface StageRoomView {
    id: string
    name: string
    venue?: string
    canvas: StageRoom["canvas"]
    base: StageRoom["base"]
    patch: StageRoom["patch"]
}

export interface StagePlanContentView {
    setlistId: string
    roomId: string
    layoutId: string
    layoutName: string
    items: StageItem[]
    /** Keyed by position item id; names only. */
    people: Record<string, { name: string }>
    extraInputs: PatchInput[]
    notes: StagePlanNotes
    status: "draft" | "final"
    revision: number
    /** Optimistic-concurrency counter, echoed back as expectedRev on a save. */
    rev: number
}

export interface StagePageView {
    setlist: { id: string; name: string; serviceDate?: string }
    room: StageRoomView
    plan: StagePlanContentView
    /** "as of": the plan's last change, formatted in the tenant's time zone. */
    asOf?: string
    /** When it was last marked final, formatted likewise. */
    finalAt?: string
}

export function roomView(room: StageRoom): StageRoomView {
    return {
        id: room.id,
        name: room.name,
        ...(room.venue ? { venue: room.venue } : {}),
        canvas: room.canvas ?? { width: 1000, height: 600 },
        base: room.base ?? [],
        patch: {
            inputs: room.patch?.inputs ?? [],
            outputs: room.patch?.outputs ?? [],
            devices: room.patch?.devices ?? [],
            links: room.patch?.links ?? [],
        },
    }
}

export function planContentView(plan: StagePlan): StagePlanContentView {
    const people: Record<string, { name: string }> = {}
    for (const [k, v] of Object.entries(plan.people ?? {})) if (v && typeof v.name === "string") people[k] = { name: v.name }
    const notes: StagePlanNotes = {}
    for (const k of ["general", "facilities", "sound"] as const) if (typeof plan.notes?.[k] === "string" && plan.notes[k]) notes[k] = plan.notes[k]
    return {
        setlistId: plan.setlistId,
        roomId: plan.roomId,
        layoutId: plan.layoutId,
        layoutName: plan.layoutName,
        items: structuredClone(plan.items ?? []),
        people,
        extraInputs: structuredClone(plan.extraInputs ?? []),
        notes,
        status: plan.status === "final" ? "final" : "draft",
        revision: plan.revision ?? 0,
        rev: plan.rev ?? 0,
    }
}

// ── dates ───────────────────────────────────────────────────────────────────

export function toDate(v: unknown): Date | null {
    if (!v) return null
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v
    if (typeof v === "string" || typeof v === "number") {
        const d = new Date(v)
        return Number.isNaN(d.getTime()) ? null : d
    }
    if (typeof v === "object") {
        const o = v as { toDate?: () => Date; seconds?: number; _seconds?: number }
        if (typeof o.toDate === "function") return o.toDate()
        const s = o.seconds ?? o._seconds
        if (typeof s === "number") return new Date(s * 1000)
    }
    return null
}

export function formatStageDate(v: unknown, timeZone: string, withTime: boolean): string | undefined {
    const d = toDate(v)
    if (!d) return undefined
    return new Intl.DateTimeFormat("en-US", {
        timeZone,
        month: "short",
        day: "numeric",
        year: "numeric",
        ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
    }).format(d)
}
