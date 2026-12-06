import { z } from "zod"
import { uidFrom } from "@/lib/mcp/request-auth"
import type { McpServer } from "@/lib/mcp/sdk"
import { orgFrom, type AuthExtra } from "@/lib/mcp/org-context"
import { serializeTimestamps } from "@/lib/mcp/serialize-timestamps"
import { CONFIRM_TOKEN_MAX_LENGTH } from "@/lib/mcp/confirm-token"
import { StageRecipientSchema } from "@/lib/stage/settings"
import {
    BaseShapeSchema,
    HousePatchSchema,
    PlanOpSchema,
    StageItemsSchema,
    StageViewSchema,
} from "@/lib/stage/schema"
import type { PlanOp } from "@/lib/stage/ops"
import type { BaseShape, HousePatch, StageItem, StageRecipient } from "@/types/stage"
import { isErrorEnvelope } from "./result-iserror"
import {
    deleteStageLayout,
    editStagePlan,
    enableStageEmails,
    finalizeStagePlan,
    generateStageSheet,
    getStageLayout,
    getStagePlan,
    getStageRoom,
    listStageLayouts,
    listStageRooms,
    previewStageMap,
    saveStageLayout,
    saveStageRoom,
    setStagePlan,
    setStageRecipients,
} from "./stage-maps"

/**
 * Stage maps — MCP registration (feature `stageMaps`, tenant-tools.ts).
 * Logic lives in stage-maps.ts.
 */

function jsonResult(data: unknown) {
    return {
        content: [{ type: "text" as const, text: JSON.stringify(serializeTimestamps(data), null, 2) }],
        ...(isErrorEnvelope(data) ? { isError: true as const } : {}),
    }
}

/** preview_stage_map: the picture as an image block, the lists as text. */
export function previewResult(data: unknown) {
    if (data && typeof data === "object" && (data as { ok?: unknown }).ok === true && "imagePng" in data) {
        const { imagePng, ...rest } = data as { imagePng: Buffer } & Record<string, unknown>
        return {
            content: [
                { type: "image" as const, data: imagePng.toString("base64"), mimeType: "image/png" },
                { type: "text" as const, text: JSON.stringify(serializeTimestamps(rest), null, 2) },
            ],
        }
    }
    return jsonResult(data)
}

const ctx = (extra: unknown) => ({ uid: uidFrom(extra as AuthExtra), org: orgFrom(extra as AuthExtra) })

const dryRun = z.boolean().optional().describe("Default true: run every check and return the full report (warnings included); nothing is written.")
const force = z.boolean().optional().describe("Required (with dryRun:false) for a real write.")
const expectedRev = z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("The rev you last read. Required to replace a document that exists; a stale rev is refused.")
const confirmToken = z
    .string()
    .min(1)
    .max(CONFIRM_TOKEN_MAX_LENGTH)
    .optional()
    .describe("Only on the second call: the token from the first call's preview, after the person said yes.")

const TWO_STEP =
    " TWO STEPS, enforced by the server: the first call (without confirmToken) changes nothing and returns a preview plus a confirmToken (10 minutes). Show the person the preview and ask. Only after they say yes, call again with the same arguments plus confirmToken."

export function registerStageMapTools(server: McpServer): void {
    // ── reads ─────────────────────────────────────────────────────────────
    server.registerTool(
        "list_stage_rooms",
        {
            description: "List this organization's stage-map rooms (a room is a space and its permanent sound system: walls, bima, floor boxes, the house patch). Returns id, name and patch counts.",
            inputSchema: {},
        },
        async (_args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await listStageRooms(uid, {}, org))
        },
    )

    server.registerTool(
        "get_stage_room",
        {
            description: "Get one stage-map room in full: its base drawing and its house patch (inputs with channels, outputs/mixes, devices, links), plus warnings about the patch.",
            inputSchema: { roomId: z.string().min(1) },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await getStageRoom(uid, args, org))
        },
    )

    server.registerTool(
        "list_stage_layouts",
        {
            description: "List saved stage layouts (reusable arrangements of a room: band positions, wedges, chairs, furniture), optionally for one room.",
            inputSchema: { roomId: z.string().min(1).optional() },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await listStageLayouts(uid, args, org))
        },
    )

    server.registerTool(
        "get_stage_layout",
        {
            description: "Get one stage layout with its items and the lists derived from it: input list by channel, wedge/monitor list, chair counts, and warnings.",
            inputSchema: { layoutId: z.string().min(1) },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await getStageLayout(uid, args, org))
        },
    )

    server.registerTool(
        "get_stage_plan",
        {
            description:
                "Get a setlist's stage plan (the week's map: a layout snapshot with who stands where). Returns the plan, the input list, monitor list, chair counts, warnings, status (draft/final), revision, what changed since the last finalize, and the share link. With no plan yet, suggests layouts for the setlist's service type.",
            inputSchema: { setlistId: z.string().min(1) },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await getStagePlan(uid, args, org))
        },
    )

    server.registerTool(
        "preview_stage_map",
        {
            description:
                "Show a stage map as a picture in this chat: a setlist's plan (setlistId), a layout (layoutId) or a bare room (roomId), in a view: 'full' (everything), 'facilities' (room set-up: chairs with counts, furniture, power, positions) or 'sound' (people, channels, wedges and mixes, gear, cables). Also returns the derived lists and warnings. Changes nothing. Use after every draft or edit, and read the warnings back.",
            inputSchema: {
                setlistId: z.string().min(1).optional(),
                layoutId: z.string().min(1).optional(),
                roomId: z.string().min(1).optional(),
                view: StageViewSchema.optional().describe("Default 'full'."),
                signalFlow: z.boolean().optional().describe("Also draw the room's signal-flow diagram below the map."),
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return previewResult(await previewStageMap(uid, args, org))
        },
    )

    // ── writes ────────────────────────────────────────────────────────────
    server.registerTool(
        "save_stage_room",
        {
            description:
                "Create or replace a stage-map room: its base drawing (walls, platforms, doors, booth, floor boxes, outlets, labels on a 1000-wide canvas, y toward the audience) and its house patch (inputs, outputs, devices, links). Omit roomId to create; pass roomId and expectedRev to replace the whole room. Dry run by default: returns the room as it would be saved and warnings; save with dryRun:false, force:true. Admins and band leaders.",
            inputSchema: {
                roomId: z.string().min(1).optional(),
                name: z.string().min(1).max(120),
                venue: z.string().max(120).optional(),
                notes: z.string().max(2000).optional(),
                canvasHeight: z.number().int().min(200).max(3000).optional().describe("Canvas height in the same units (width is always 1000). Default 600."),
                base: z.array(BaseShapeSchema).max(400).optional(),
                patch: HousePatchSchema.optional(),
                consoleLinked: z.boolean().optional(),
                expectedRev,
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await saveStageRoom(uid, { ...args, base: args.base as BaseShape[] | undefined, patch: args.patch as HousePatch | undefined }, org))
        },
    )

    server.registerTool(
        "save_stage_layout",
        {
            description:
                "Create or replace a stage layout in a room: items placed by their centre (position: role, instrument, inputIds, wedgeId; wedge: outputId; seating: rows/arc/ring with chairs per row; furniture; gear; power; cable; label). Omit layoutId to create; pass layoutId and expectedRev to replace it. Dry run by default: returns the layout with its input list, monitor list, chair counts and warnings; save with dryRun:false, force:true. Plans already made from a layout keep their own copy. Admins and band leaders.",
            inputSchema: {
                layoutId: z.string().min(1).optional(),
                roomId: z.string().min(1),
                name: z.string().min(1).max(120),
                serviceTypes: z.array(z.string().min(1).max(60)).max(20).optional().describe("Service types this layout is suggested for."),
                items: StageItemsSchema,
                notes: z.string().max(2000).optional(),
                expectedRev,
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await saveStageLayout(uid, { ...args, items: args.items as StageItem[] }, org))
        },
    )

    server.registerTool(
        "delete_stage_layout",
        {
            description:
                "Delete a stage layout. Refused while a draft plan was made from it, unless ignoreDraftPlans is true (the plans keep their own copy of the map). Dry run by default; delete with dryRun:false, force:true and the layout's expectedRev. Admins and band leaders.",
            inputSchema: {
                layoutId: z.string().min(1),
                ignoreDraftPlans: z.boolean().optional(),
                expectedRev: expectedRev.describe("The layout's current rev (from get_stage_layout)."),
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await deleteStageLayout(uid, args, org))
        },
    )

    server.registerTool(
        "set_stage_plan",
        {
            description:
                "Make (or remake) a setlist's stage plan from a layout: snapshots the layout and fills who stands where from the setlist's musicians and scheduling assignments by matching instrument/role. A position is filled only on exactly one match; the rest come back as unfilled or ambiguous (with candidates) for the person to decide; never guess. People already set on positions are kept. Dry run by default: read back placed / unfilled / ambiguous and the warnings; save with dryRun:false, force:true (expectedRev when a plan exists). Admins and band leaders.",
            inputSchema: {
                setlistId: z.string().min(1),
                layoutId: z.string().min(1),
                expectedRev: expectedRev.describe("The plan's current rev, when the setlist already has a plan."),
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await setStagePlan(uid, args, org))
        },
    )

    server.registerTool(
        "edit_stage_plan",
        {
            description:
                "Edit this week's stage plan with ops applied in order: add_item, move_item (x/y/rot, or points for a cable), update_item (patch fields; null removes one), remove_item, set_person (a position's person, or null), set_note (general/facilities/sound), add_extra_input / remove_extra_input (one-off inputs not in the house patch). One bad op refuses the batch. Any edit returns the plan to draft. Dry run by default; apply with dryRun:false, force:true and expectedRev. Admins and band leaders.",
            inputSchema: {
                setlistId: z.string().min(1),
                ops: z.array(PlanOpSchema).min(1).max(100),
                expectedRev: expectedRev.describe("The plan's current rev (from get_stage_plan)."),
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await editStagePlan(uid, { ...args, ops: args.ops as PlanOp[] }, org))
        },
    )

    server.registerTool(
        "finalize_stage_plan",
        {
            description:
                "Mark a setlist's stage plan final: bumps its revision and records what was sent. The preview says what changed since the last final (for room set-up and for sound), the warnings, and exactly who would be emailed; stage emails are off unless an admin switched them on." +
                TWO_STEP +
                " Never finalize unless the person asked to. Admins and band leaders.",
            inputSchema: { setlistId: z.string().min(1), confirmToken },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await finalizeStagePlan(uid, args, org))
        },
    )

    server.registerTool(
        "set_stage_recipients",
        {
            description:
                "Set who receives stage-plan emails, each with the view they get ('facilities' for room set-up, 'sound'). Replaces the whole list. Never switches emails on (that is enable_stage_emails). Dry run by default; save with dryRun:false, force:true. Admins only.",
            inputSchema: {
                recipients: z.array(StageRecipientSchema).max(30),
                dryRun,
                force,
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await setStageRecipients(uid, { ...args, recipients: args.recipients as StageRecipient[] }, org))
        },
    )

    server.registerTool(
        "enable_stage_emails",
        {
            description:
                "Switch stage-plan emails on or off for this organization (enabled: true or false). While on, each finalize_stage_plan emails the recipients set with set_stage_recipients." +
                TWO_STEP +
                " Admins only.",
            inputSchema: { enabled: z.boolean(), confirmToken },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await enableStageEmails(uid, args, org))
        },
    )

    // ── printable sheet (registered last, after slice A's tools) ─────────
    server.registerTool(
        "generate_stage_sheet",
        {
            description:
                "Make the printable stage sheet (PDF) for a setlist's plan: the drawing on page 1 (one page per view), the lists on the last page (input list and monitor mixes for sound; chair counts, furniture and power for room set-up), with a QR code to the live share page. view: 'facilities' (room set-up), 'sound', or 'both' (default). Returns a 10-minute signed download URL (`downloadUrl`, `expiresAt`, `pageCount`, `storagePath`). A draft prints as DRAFT. Any member.",
            inputSchema: {
                setlistId: z.string().min(1),
                view: z.enum(["facilities", "sound", "both"]).optional().describe("Default 'both'."),
            },
        },
        async (args, extra) => {
            const { uid, org } = ctx(extra)
            return jsonResult(await generateStageSheet(uid, args, org))
        },
    )
}
