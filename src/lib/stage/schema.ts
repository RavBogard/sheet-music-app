import { z } from "zod"

import { MAX_CHAIRS_PER_SEATING, MAX_CHAIRS_TOTAL, seatingTotal } from "./derive"

/**
 * Stage maps — zod schemas for what callers send (MCP tools now, web routes in
 * slice C). They mirror src/types/stage.ts. Coordinates are abstract units on
 * a 1000-wide canvas; `y` grows toward the audience.
 */

const id = z.string().min(1).max(80).regex(/^[A-Za-z0-9_.:-]+$/, "ids use letters, digits and _ . : - only")
const coord = z.number().min(-2000).max(5000)
const rot = z.number().min(-360).max(360).optional()
const label = z.string().max(120)
const point = z.tuple([coord, coord])

export const BaseShapeSchema = z.object({
    id,
    kind: z.enum(["wall", "area", "platform", "door", "booth", "floorbox", "outlet", "label"]),
    x: coord,
    y: coord,
    w: z.number().min(0).max(5000).optional(),
    h: z.number().min(0).max(5000).optional(),
    rot,
    points: z.array(point).max(200).optional(),
    label: label.optional(),
})

export const PatchInputSchema = z.object({
    id,
    channel: z.number().int().min(1).max(256).optional(),
    source: z.string().min(1).max(120),
    mic: label.optional(),
    di: z.boolean().optional(),
    stand: label.optional(),
    phantom: z.boolean().optional(),
    device: id.optional(),
    socket: label.optional(),
    notes: z.string().max(500).optional(),
    consoleName: z.string().min(1).max(12).optional().describe("Fixed console strip name, at most 12 characters"),
    wedgeSafe: z.boolean().optional().describe("false: never brought up when a usual mix loads (open lectern, ark, choir mics)"),
})

/** A console scene slot (1-99; slot 0 is never recalled) and the name it must carry. */
export const ConsoleSceneSchema = z.object({
    slot: z.number().int().min(1).max(99),
    name: z.string().min(1).max(32),
})

export const PatchOutputSchema = z.object({
    id,
    kind: z.enum(["wedge", "main", "sub", "fill", "matrix", "record", "stream", "other"]),
    label: z.string().min(1).max(120),
    bus: z.number().int().min(0).max(256).optional(),
    device: id.optional(),
    socket: label.optional(),
    notes: z.string().max(500).optional(),
})

export const PatchDeviceSchema = z.object({
    id,
    kind: z.enum(["console", "stagebox", "snake", "amp", "speaker", "processor", "network", "other"]),
    label: z.string().min(1).max(120),
    model: label.optional(),
    location: label.optional(),
})

export const PatchLinkSchema = z.object({
    id,
    from: z.object({ device: id, socket: label.optional() }),
    to: z.object({ device: id, socket: label.optional() }),
    cable: label.optional(),
    label: label.optional(),
})

export const HousePatchSchema = z.object({
    inputs: z.array(PatchInputSchema).max(256).default([]),
    outputs: z.array(PatchOutputSchema).max(128).default([]),
    devices: z.array(PatchDeviceSchema).max(128).default([]),
    links: z.array(PatchLinkSchema).max(256).default([]),
})

const idList = z.array(id).max(32).optional()

export const StageItemSchema = z.discriminatedUnion("kind", [
    z.object({
        id,
        kind: z.literal("position"),
        x: coord,
        y: coord,
        rot,
        role: z.string().min(1).max(80),
        instrument: z.string().max(80).optional(),
        inputIds: idList,
        wedgeId: id.optional(),
        seated: z.boolean().optional(),
        notes: z.string().max(500).optional(),
    }).strict(),
    z.object({ id, kind: z.literal("wedge"), x: coord, y: coord, rot, outputId: id }).strict(),
    z.object({
        id,
        kind: z.literal("seating"),
        x: coord,
        y: coord,
        rot,
        label: label.optional(),
        shape: z.enum(["rows", "arc", "ring"]),
        rows: z.number().int().min(0).max(60),
        chairs: z.array(z.number().int().min(0).max(200)).min(1).max(60),
        radius: z.number().min(0).max(3000).optional(),
        spanDeg: z.number().min(0).max(360).optional(),
        rowGap: z.number().min(0).max(500).optional(),
        aisles: z.number().int().min(0).max(10).optional(),
    }).strict(),
    z.object({
        id,
        kind: z.literal("furniture"),
        x: coord,
        y: coord,
        w: z.number().min(0).max(2000).optional(),
        h: z.number().min(0).max(2000).optional(),
        rot,
        type: z.string().min(1).max(60),
        label,
    }).strict(),
    z.object({ id, kind: z.literal("gear"), x: coord, y: coord, rot, type: z.string().min(1).max(60), label, inputIds: idList }).strict(),
    z.object({ id, kind: z.literal("power"), x: coord, y: coord, label: label.optional() }).strict(),
    z.object({ id, kind: z.literal("cable"), points: z.array(point).min(2).max(200), label: label.optional(), crossesWalkway: z.boolean().optional() }).strict(),
    z.object({ id, kind: z.literal("label"), x: coord, y: coord, text: z.string().min(1).max(200) }).strict(),
])

/**
 * Items of one layout or plan. Chairs are capped (per seating block and in
 * all) so a map cannot ask the renderer for millions of chairs.
 */
export const StageItemsSchema = z
    .array(StageItemSchema)
    .max(400)
    .superRefine((items, ctx) => {
        let total = 0
        items.forEach((item, i) => {
            if (item.kind !== "seating") return
            const n = seatingTotal(item)
            total += n
            if (n > MAX_CHAIRS_PER_SEATING)
                ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "chairs"], message: `A seating block holds at most ${MAX_CHAIRS_PER_SEATING} chairs (this one has ${n}).` })
        })
        if (total > MAX_CHAIRS_TOTAL)
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [], message: `A map holds at most ${MAX_CHAIRS_TOTAL} chairs in all (this one has ${total}).` })
    })

/** Extra inputs a week's plan may add on top of the room's patch. */
export const MAX_EXTRA_INPUTS = 64

export const StagePersonSchema = z.object({
    name: z.string().min(1).max(120),
    contactId: z.string().max(120).optional(),
    userId: z.string().max(128).optional(),
})

export const StageViewSchema = z.enum(["full", "facilities", "sound"])

export const PlanOpSchema = z.discriminatedUnion("op", [
    z.object({ op: z.literal("add_item"), item: StageItemSchema }),
    z.object({ op: z.literal("move_item"), itemId: id, x: coord.optional(), y: coord.optional(), rot, points: z.array(point).min(2).max(200).optional() }),
    z.object({
        op: z.literal("update_item"),
        itemId: id,
        patch: z.record(z.string(), z.unknown()).describe("Fields to change on the item (null removes an optional field). id and kind cannot change."),
    }),
    z.object({ op: z.literal("remove_item"), itemId: id }),
    z.object({ op: z.literal("set_person"), itemId: id, person: StagePersonSchema.nullable() }),
    z.object({ op: z.literal("set_note"), key: z.enum(["general", "facilities", "sound"]), text: z.string().max(2000) }),
    z.object({ op: z.literal("add_extra_input"), input: PatchInputSchema }),
    z.object({ op: z.literal("remove_extra_input"), inputId: id }),
])
