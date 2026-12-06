import type { PatchInput, StageItem, StagePerson, StagePlan, StagePlanNotes } from "@/types/stage"

import { MAX_CHAIRS_PER_SEATING, MAX_CHAIRS_TOTAL, seatingTotal } from "./derive"
import { MAX_EXTRA_INPUTS, StageItemSchema } from "./schema"

/**
 * Stage maps — edits to a week's plan (edit_stage_plan), as a pure function so
 * the MCP tool and the web editor apply them identically. Ops apply in order;
 * the first invalid op stops the batch and nothing is applied.
 */

export type PlanOp =
    | { op: "add_item"; item: StageItem }
    | { op: "move_item"; itemId: string; x?: number; y?: number; rot?: number; points?: [number, number][] }
    | { op: "update_item"; itemId: string; patch: Record<string, unknown> }
    | { op: "remove_item"; itemId: string }
    | { op: "set_person"; itemId: string; person: StagePerson | null }
    | { op: "set_note"; key: keyof StagePlanNotes; text: string }
    | { op: "add_extra_input"; input: PatchInput }
    | { op: "remove_extra_input"; inputId: string }

export type PlanContent = Pick<StagePlan, "items" | "people" | "extraInputs" | "notes">

export type ApplyResult = { ok: true; next: PlanContent; summary: string[] } | { ok: false; index: number; message: string }

/** Fields update_item may never change: identity and kind. */
const FROZEN = new Set(["id", "kind"])

export function applyPlanOps(plan: PlanContent, ops: PlanOp[]): ApplyResult {
    const next: PlanContent = structuredClone({
        items: plan.items ?? [],
        people: plan.people ?? {},
        extraInputs: plan.extraInputs ?? [],
        notes: plan.notes ?? {},
    })
    const summary: string[] = []
    const fail = (index: number, message: string): ApplyResult => ({ ok: false, index, message })
    const find = (id: string) => next.items.findIndex((i) => i.id === id)

    const tooManyChairs = (item: StageItem): string | null =>
        item.kind === "seating" && seatingTotal(item) > MAX_CHAIRS_PER_SEATING
            ? `A seating block holds at most ${MAX_CHAIRS_PER_SEATING} chairs ('${item.id}' would have ${seatingTotal(item)}).`
            : null

    for (let k = 0; k < ops.length; k++) {
        const o = ops[k]
        switch (o.op) {
            case "add_item": {
                if (find(o.item.id) >= 0) return fail(k, `An item with id '${o.item.id}' already exists.`)
                const chairs = tooManyChairs(o.item)
                if (chairs) return fail(k, chairs)
                next.items.push(structuredClone(o.item))
                summary.push(`added ${o.item.kind} ${o.item.id}`)
                break
            }
            case "move_item": {
                const i = find(o.itemId)
                if (i < 0) return fail(k, `No item '${o.itemId}'.`)
                const item = next.items[i]
                if (item.kind === "cable") {
                    if (!o.points || o.points.length < 2) return fail(k, `Cable '${o.itemId}' moves by its points (two or more).`)
                    item.points = o.points
                } else {
                    if (o.x === undefined && o.y === undefined && o.rot === undefined) return fail(k, "move_item needs x, y or rot.")
                    if (o.x !== undefined) item.x = o.x
                    if (o.y !== undefined) item.y = o.y
                    if (o.rot !== undefined && item.kind !== "power" && item.kind !== "label") item.rot = o.rot
                }
                summary.push(`moved ${o.itemId}`)
                break
            }
            case "update_item": {
                const i = find(o.itemId)
                if (i < 0) return fail(k, `No item '${o.itemId}'.`)
                const bad = Object.keys(o.patch).filter((f) => FROZEN.has(f))
                if (bad.length) return fail(k, `update_item cannot change ${bad.join(", ")}; remove the item and add a new one.`)
                const merged = { ...next.items[i] } as Record<string, unknown>
                for (const [f, v] of Object.entries(o.patch)) {
                    if (v === null) delete merged[f]
                    else merged[f] = v
                }
                // Store the parsed item, never the raw merge: unknown keys are refused
                // (the item schemas are strict), so nothing extra lands in the doc.
                const parsed = StageItemSchema.safeParse(merged)
                if (!parsed.success) {
                    const issue = parsed.error.issues[0]
                    return fail(k, `update_item would make '${o.itemId}' invalid (${[...issue.path].join(".") || "item"}: ${issue.message}).`)
                }
                const chairs = tooManyChairs(parsed.data as StageItem)
                if (chairs) return fail(k, chairs)
                next.items[i] = parsed.data as StageItem
                summary.push(`updated ${o.itemId}`)
                break
            }
            case "remove_item": {
                const i = find(o.itemId)
                if (i < 0) return fail(k, `No item '${o.itemId}'.`)
                next.items.splice(i, 1)
                delete next.people[o.itemId]
                // A position pointing at a removed wedge keeps no dangling reference.
                for (const it of next.items) if (it.kind === "position" && it.wedgeId === o.itemId) delete it.wedgeId
                summary.push(`removed ${o.itemId}`)
                break
            }
            case "set_person": {
                const i = find(o.itemId)
                if (i < 0 || next.items[i].kind !== "position") return fail(k, `'${o.itemId}' is not a position on this plan.`)
                if (o.person === null) delete next.people[o.itemId]
                else next.people[o.itemId] = { ...o.person }
                summary.push(o.person ? `set ${o.itemId} to ${o.person.name}` : `cleared ${o.itemId}`)
                break
            }
            case "set_note": {
                if (o.text) next.notes![o.key] = o.text
                else delete next.notes![o.key]
                summary.push(`set ${o.key} note`)
                break
            }
            case "add_extra_input": {
                if ((next.extraInputs ?? []).some((x) => x.id === o.input.id)) return fail(k, `An extra input '${o.input.id}' already exists.`)
                if (next.extraInputs!.length >= MAX_EXTRA_INPUTS) return fail(k, `A plan holds at most ${MAX_EXTRA_INPUTS} extra inputs.`)
                next.extraInputs!.push({ ...o.input })
                summary.push(`added extra input ${o.input.source}`)
                break
            }
            case "remove_extra_input": {
                const before = next.extraInputs!.length
                next.extraInputs = next.extraInputs!.filter((x) => x.id !== o.inputId)
                if (next.extraInputs.length === before) return fail(k, `No extra input '${o.inputId}'.`)
                summary.push(`removed extra input ${o.inputId}`)
                break
            }
        }
    }
    const total = next.items.reduce((a, it) => a + (it.kind === "seating" ? seatingTotal(it) : 0), 0)
    if (total > MAX_CHAIRS_TOTAL) return fail(ops.length - 1, `A map holds at most ${MAX_CHAIRS_TOTAL} chairs in all (these edits make ${total}).`)
    return { ok: true, next, summary }
}
