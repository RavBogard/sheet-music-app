import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { richError, forbiddenRoleEnvelope, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { assertEditor } from "@/lib/mcp/server-tracks-write"
import { readMembershipRole } from "@/lib/org/access"
import { getOrgConfig } from "@/lib/org/get-org-config"
import type { OrgId } from "@/lib/org/types"
import { eventWord } from "@/lib/org/vocab"
import { previewDigest } from "@/lib/mcp/confirm-token"
import { renderViaRoute, type RenderFailure, type RenderedChart } from "@/lib/chart-render/render-client"
import { confirmed, shown, freshPreviewHint, type ConfirmArgs } from "./confirm-actions"
import { inputList, monitorList, planDiff, seatingSummary, validate, validateRoom, type ItemsHolder } from "@/lib/stage/derive"
import { renderSignalFlowSvg, renderStageSvg } from "@/lib/stage/render"
import { StageItemsSchema } from "@/lib/stage/schema"
import type { PlanOp } from "@/lib/stage/ops"
import * as store from "@/lib/stage/store"
import { generateStageSheetFor, type SheetDeps } from "@/lib/stage/sheet-service"
import type { SheetView } from "@/lib/stage/sheet"
import { readStageSettings, writeStageEmailEnabled, writeStageRecipients } from "@/lib/stage/settings"
import { sendStageEmails } from "@/lib/stage/email"
import { finalizeAndNotify, finalizeContext as stageFinalizeContext, type FinalizeContext } from "@/lib/stage/finalize"
import type {
    BaseShape,
    HousePatch,
    StageItem,
    StageLayout,
    StagePlan,
    StagePlanSnapshot,
    StageRecipient,
    StageRoom,
    StageView,
} from "@/types/stage"

/**
 * Stage maps — the MCP tool family's logic (registration in
 * register-stage-maps.ts). Reads: any member of the tenant. Writes: admins and
 * band leaders, F-05 (dryRun defaults to true and returns the full report,
 * warnings included; a real write needs dryRun:false and force:true),
 * optimistic `expectedRev` wherever a document exists. finalize_stage_plan and
 * enable_stage_emails are two-call confirmed actions (confirm-actions.ts).
 * Recipients and the email switch: admins only.
 */

type DB = FirebaseFirestore.Firestore
type Envelope = RichErrorEnvelope

const READ_ROLES = ["admin", "band_leader", "musician", "member"] as const

function db(): DB {
    initAdmin()
    return getFirestore()
}

async function assertMember(d: DB, uid: string, org: OrgId): Promise<{ ok: true } | Envelope> {
    const role = await readMembershipRole(d, uid, org)
    if (role && (READ_ROLES as readonly string[]).includes(role)) return { ok: true }
    return forbiddenRoleEnvelope({ callerRole: role ?? null, requiredRoles: READ_ROLES, message: "Stage maps are for members of this organization." })
}

async function assertAdmin(d: DB, uid: string, org: OrgId): Promise<{ ok: true } | Envelope> {
    const role = await readMembershipRole(d, uid, org)
    if (role === "admin") return { ok: true }
    return forbiddenRoleEnvelope({
        callerRole: role ?? null,
        requiredRoles: ["admin"],
        message: "Stage map email settings are for admins only.",
        hint: "Ask an admin to set the recipients and switch emails on.",
    })
}

/** F-05: a real write needs dryRun:false and force:true. */
function realWrite(args: { dryRun?: boolean; force?: boolean }, tool: string): { commit: boolean } | Envelope {
    if (args.dryRun !== false) return { commit: false }
    if (args.force !== true)
        return richError(
            "force_required",
            `${tool} writes only with dryRun:false and force:true. Nothing was written.`,
            { tool },
            "Run it with dryRun (the default) first, show the person the report, then send dryRun:false, force:true.",
        )
    return { commit: true }
}

function fromStore(e: store.StoreError): Envelope {
    switch (e.code) {
        case "not_found":
            return richError("not_found", e.message, { resource: e.resource, id: e.id }, `List them with list_stage_${e.resource === "plan" ? "layouts or get_stage_plan" : e.resource + "s"}.`)
        case "setlist_not_found":
            return richError("setlist_not_found", e.message, { setlistId: e.setlistId }, "Verify the id via list_setlists.")
        case "stale_version":
            return richError("stale_version", e.message, { resource: e.resource, currentRev: e.currentRev, expectedRev: e.expectedRev }, "Read it again, then resend with expectedRev set to the current rev.")
        case "in_use":
            return richError("conflict", e.message, { setlistIds: e.setlistIds }, "Pass ignoreDraftPlans: true to delete anyway; the plans keep their own copy of the map.")
        case "invalid":
            return richError("invalid_argument", e.message, e.index !== undefined ? { opIndex: e.index } : {})
        case "changed_since_preview":
            return richError("changed_since_preview", `${e.message} Nothing was done.`, {}, freshPreviewHint("finalize_stage_plan"))
        case "too_large":
            return richError("too_large", `${e.message} Nothing was written.`, { resource: e.resource, bytes: e.bytes, limit: e.limit }, "Remove items, shorten notes or split the map, then try again.")
    }
}

const isStoreError = (v: unknown): v is store.StoreError => !!v && typeof v === "object" && (v as { ok?: unknown }).ok === false

// ── time and words ──────────────────────────────────────────────────────────

function toDate(v: unknown): Date | null {
    if (!v) return null
    if (v instanceof Date) return v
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

interface Tenant {
    timeZone: string
    host: string | null
}

async function tenant(org: OrgId): Promise<Tenant> {
    const config = await getOrgConfig(org).catch(() => null)
    return { timeZone: config?.locale?.timeZone ?? "America/Chicago", host: config?.domains?.primary ?? null }
}

function fmt(v: unknown, tz: string, withTime: boolean): string | undefined {
    const d = toDate(v)
    if (!d) return undefined
    return new Intl.DateTimeFormat("en-US", {
        timeZone: tz,
        month: "short",
        day: "numeric",
        year: "numeric",
        ...(withTime ? { hour: "numeric", minute: "2-digit" } : {}),
    }).format(d)
}

function shareOf(plan: Pick<StagePlan, "shareId">, t: Tenant) {
    return {
        shareId: plan.shareId,
        url: t.host ? `https://${t.host}/stage/s/${plan.shareId}` : null,
        live: true,
        note: "Anyone with this link can see the plan (no sign-in); it always shows the latest version.",
    }
}

function roomSummary(r: StageRoom) {
    return {
        id: r.id,
        name: r.name,
        ...(r.venue ? { venue: r.venue } : {}),
        inputs: r.patch?.inputs?.length ?? 0,
        outputs: r.patch?.outputs?.length ?? 0,
        devices: r.patch?.devices?.length ?? 0,
        rev: r.rev,
    }
}

function layoutSummary(l: StageLayout) {
    return {
        id: l.id,
        roomId: l.roomId,
        name: l.name,
        serviceTypes: l.serviceTypes ?? [],
        items: l.items?.length ?? 0,
        rev: l.rev,
    }
}

function derived(room: StageRoom, holder: ItemsHolder, checkPeople: boolean) {
    return {
        inputs: inputList(room, holder),
        monitors: monitorList(room, holder),
        seating: seatingSummary(holder),
        warnings: validate(room, holder, { checkPeople }),
    }
}

// ── reads ───────────────────────────────────────────────────────────────────

export async function listStageRooms(uid: string, _args: Record<string, never>, org: OrgId) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const rooms = await store.listRooms(d, org)
    return { ok: true, rooms: rooms.map(roomSummary) }
}

export async function getStageRoom(uid: string, args: { roomId: string }, org: OrgId) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const room = await store.getRoom(d, org, args.roomId)
    if (!room) return fromStore({ ok: false, code: "not_found", resource: "room", id: args.roomId, message: `No room '${args.roomId}' here.` })
    return { ok: true, room, warnings: validateRoom(room) }
}

export async function listStageLayouts(uid: string, args: { roomId?: string }, org: OrgId) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const layouts = await store.listLayouts(d, org, args.roomId)
    return { ok: true, layouts: layouts.map(layoutSummary) }
}

export async function getStageLayout(uid: string, args: { layoutId: string }, org: OrgId) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const layout = await store.getLayout(d, org, args.layoutId)
    if (!layout) return fromStore({ ok: false, code: "not_found", resource: "layout", id: args.layoutId, message: `No layout '${args.layoutId}' here.` })
    const room = await store.getRoom(d, org, layout.roomId)
    if (!room) return { ok: true, layout, room: null, warnings: [{ code: "room_missing", message: `The layout's room '${layout.roomId}' is gone.` }] }
    return { ok: true, layout, room: roomSummary(room), ...derived(room, layout, false) }
}

export async function getStagePlan(uid: string, args: { setlistId: string }, org: OrgId) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const setlist = await store.loadSetlistBrief(d, org, args.setlistId)
    if (!setlist) return fromStore({ ok: false, code: "setlist_not_found", setlistId: args.setlistId, message: `Setlist '${args.setlistId}' was not found.` })
    const plan = await store.getPlan(d, org, args.setlistId)
    if (!plan) {
        const layouts = await store.listLayouts(d, org)
        const suggested = setlist.serviceType ? layouts.filter((l) => l.serviceTypes?.includes(setlist.serviceType!)) : []
        return {
            ok: true,
            plan: null,
            setlist: { id: setlist.id, name: setlist.name, serviceType: setlist.serviceType },
            message: "This setlist has no stage plan yet. Make one with set_stage_plan from a layout.",
            suggestedLayouts: suggested.map(layoutSummary),
            layouts: layouts.map(layoutSummary),
        }
    }
    const room = await store.getRoom(d, org, plan.roomId)
    const t = await tenant(org)
    const changedSinceFinal = plan.finalDigest ? store.planDigest(plan) !== plan.finalDigest : null
    return {
        ok: true,
        plan,
        setlist: { id: setlist.id, name: setlist.name, serviceDate: fmt(setlist.eventDate ?? setlist.date, t.timeZone, false) },
        ...(room ? derived(room, plan, true) : { warnings: [{ code: "room_missing", message: `The plan's room '${plan.roomId}' is gone.` }] }),
        status: plan.status,
        revision: plan.revision,
        changedSinceFinal,
        ...(plan.finalSnapshot && changedSinceFinal ? { changesSinceFinal: planDiff(plan.finalSnapshot, plan, "full", room ?? undefined) } : {}),
        share: shareOf(plan, t),
    }
}

// ── preview ─────────────────────────────────────────────────────────────────

export interface PreviewArgs {
    setlistId?: string
    layoutId?: string
    roomId?: string
    view?: StageView
    signalFlow?: boolean
}

export type RenderFn = (html: string, format: "png", opts: { widthPx?: number; scale?: number }) => Promise<RenderedChart | RenderFailure>

const defaultRender: RenderFn = (html, format, opts) => renderViaRoute(html, format, opts)

export function previewHtml(svgs: string[]): string {
    return (
        `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Stage map</title>` +
        `<style>@page{size:Letter landscape;margin:0.4in}body{margin:0!important;padding:16px!important;width:auto!important;min-height:0!important;background:#fff}` +
        `svg{display:block;width:100%;height:auto;margin:0 0 24px 0}</style></head><body>` +
        svgs.join("") +
        `</body></html>`
    )
}

export async function previewStageMap(uid: string, args: PreviewArgs, org: OrgId, deps: { render?: RenderFn } = {}) {
    const given = [args.setlistId, args.layoutId, args.roomId].filter(Boolean).length
    if (given !== 1)
        return richError("invalid_argument", "Pass exactly one of setlistId (the week's plan), layoutId or roomId.", { fields: ["setlistId", "layoutId", "roomId"] })
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const view: StageView = args.view ?? "full"
    const t = await tenant(org)

    let room: StageRoom | null = null
    let holder: ItemsHolder = { items: [] }
    let meta: Parameters<typeof renderStageSvg>[2]["meta"] = {}
    let subject: Record<string, unknown> = {}
    if (args.setlistId) {
        const plan = await store.getPlan(d, org, args.setlistId)
        if (!plan) return fromStore({ ok: false, code: "not_found", resource: "plan", id: args.setlistId, message: `Setlist '${args.setlistId}' has no stage plan here.` })
        const setlist = await store.loadSetlistBrief(d, org, args.setlistId)
        room = await store.getRoom(d, org, plan.roomId)
        holder = plan
        meta = {
            layoutName: plan.layoutName,
            serviceDate: fmt(setlist?.eventDate ?? setlist?.date, t.timeZone, false),
            eventWord: eventWord(org),
            revision: plan.revision,
            status: plan.status,
            asOf: fmt(plan.updatedAt, t.timeZone, true),
        }
        subject = { setlistId: args.setlistId, status: plan.status, revision: plan.revision, rev: plan.rev }
    } else if (args.layoutId) {
        const layout = await store.getLayout(d, org, args.layoutId)
        if (!layout) return fromStore({ ok: false, code: "not_found", resource: "layout", id: args.layoutId, message: `No layout '${args.layoutId}' here.` })
        room = await store.getRoom(d, org, layout.roomId)
        holder = layout
        meta = { layoutName: layout.name, asOf: fmt(layout.updatedAt, t.timeZone, true) }
        subject = { layoutId: layout.id, rev: layout.rev }
    } else {
        room = await store.getRoom(d, org, args.roomId!)
        if (room) {
            meta = { asOf: fmt(room.updatedAt, t.timeZone, true) }
            subject = { roomId: room.id, rev: room.rev }
        }
    }
    if (!room) return fromStore({ ok: false, code: "not_found", resource: "room", id: args.roomId ?? "", message: "The room for this map was not found here." })

    const svg = renderStageSvg(room, holder, { view, meta })
    const svgs = [svg]
    if (args.signalFlow && room.patch?.devices?.length) svgs.push(renderSignalFlowSvg(room.patch, { title: `${room.name} — signal flow` }))
    const lists = derived(room, holder, !!args.setlistId)
    const base = { ok: true as const, view, ...subject, ...lists }

    const rendered = await (deps.render ?? defaultRender)(previewHtml(svgs), "png", { widthPx: 1200, scale: 1.5 })
    if ("ok" in rendered && rendered.ok === false) {
        return {
            ...base,
            image: false,
            note: `No picture this time (${rendered.machineCode}): here is the SVG instead. Describe the map from the lists; nothing was changed.`,
            svg: svgs.join("\n"),
        }
    }
    const png = rendered as RenderedChart
    return { ...base, image: true, imagePng: png.bytes, renderMs: png.renderMs }
}

// ── writes: rooms and layouts ───────────────────────────────────────────────

export interface WriteFlags {
    dryRun?: boolean
    force?: boolean
    expectedRev?: number
}

export interface SaveRoomArgs extends WriteFlags {
    roomId?: string
    name: string
    venue?: string
    notes?: string
    canvasHeight?: number
    base?: BaseShape[]
    patch?: HousePatch
    consoleLinked?: boolean
}

export async function saveStageRoom(uid: string, args: SaveRoomArgs, org: OrgId) {
    const mode = realWrite(args, "save_stage_room")
    if ("ok" in mode) return mode
    const d = db()
    const g = await assertEditor(d, uid, org)
    if (!g.ok) return g
    const patch: HousePatch = {
        inputs: args.patch?.inputs ?? [],
        outputs: args.patch?.outputs ?? [],
        devices: args.patch?.devices ?? [],
        links: args.patch?.links ?? [],
    }
    const out = await store.saveRoom(
        d,
        org,
        uid,
        { id: args.roomId, name: args.name, venue: args.venue, notes: args.notes, canvasHeight: args.canvasHeight, base: args.base ?? [], patch, consoleLinked: args.consoleLinked },
        { expectedRev: args.expectedRev, commit: mode.commit },
    )
    if (isStoreError(out)) return fromStore(out)
    return {
        ok: true,
        dryRun: !mode.commit,
        created: out.created,
        room: out.doc,
        warnings: validateRoom(out.doc),
        ...(mode.commit ? {} : { next: "Nothing was written. Show the person this report; to save, call again with dryRun:false, force:true." }),
    }
}

export interface SaveLayoutArgs extends WriteFlags {
    layoutId?: string
    roomId: string
    name: string
    serviceTypes?: string[]
    items: StageItem[]
    notes?: string
}

export async function saveStageLayout(uid: string, args: SaveLayoutArgs, org: OrgId) {
    const mode = realWrite(args, "save_stage_layout")
    if ("ok" in mode) return mode
    const d = db()
    const g = await assertEditor(d, uid, org)
    if (!g.ok) return g
    const out = await store.saveLayout(
        d,
        org,
        uid,
        { id: args.layoutId, roomId: args.roomId, name: args.name, serviceTypes: args.serviceTypes, items: args.items, notes: args.notes },
        { expectedRev: args.expectedRev, commit: mode.commit },
    )
    if (isStoreError(out)) return fromStore(out)
    return {
        ok: true,
        dryRun: !mode.commit,
        created: out.created,
        layout: out.doc,
        ...derived(out.room, out.doc, false),
        ...(mode.commit ? {} : { next: "Nothing was written. Preview it with preview_stage_map after saving, or show the person this report; to save, call again with dryRun:false, force:true." }),
    }
}

export interface DeleteLayoutArgs extends WriteFlags {
    layoutId: string
    ignoreDraftPlans?: boolean
}

export async function deleteStageLayout(uid: string, args: DeleteLayoutArgs, org: OrgId) {
    const mode = realWrite(args, "delete_stage_layout")
    if ("ok" in mode) return mode
    const d = db()
    const g = await assertEditor(d, uid, org)
    if (!g.ok) return g
    const out = await store.deleteLayout(d, org, args.layoutId, { expectedRev: args.expectedRev, force: args.ignoreDraftPlans, commit: mode.commit })
    if (isStoreError(out)) return fromStore(out)
    return {
        ok: true,
        dryRun: !mode.commit,
        deleted: mode.commit,
        layout: layoutSummary(out.layout),
        draftPlansUsingIt: out.draftPlans,
        ...(mode.commit ? {} : { next: "Nothing was deleted. To delete, call again with dryRun:false, force:true." }),
    }
}

// ── writes: plans ───────────────────────────────────────────────────────────

export interface SetPlanArgs extends WriteFlags {
    setlistId: string
    layoutId: string
}

export async function setStagePlan(uid: string, args: SetPlanArgs, org: OrgId) {
    const mode = realWrite(args, "set_stage_plan")
    if ("ok" in mode) return mode
    const d = db()
    const g = await assertEditor(d, uid, org)
    if (!g.ok) return g
    const out = await store.setPlan(d, org, uid, { setlistId: args.setlistId, layoutId: args.layoutId }, { expectedRev: args.expectedRev, commit: mode.commit })
    if (isStoreError(out)) return fromStore(out)
    return {
        ok: true,
        dryRun: !mode.commit,
        created: out.created,
        plan: out.plan,
        people: out.fill,
        ...derived(out.room, out.plan, true),
        ...(mode.commit ? {} : { next: "Nothing was written. Read back who was placed, who is unfilled or ambiguous, and the warnings; to save, call again with dryRun:false, force:true." }),
    }
}

export interface EditPlanArgs extends WriteFlags {
    setlistId: string
    ops: PlanOp[]
}

function checkItems(items: StageItem[]): string | null {
    const r = StageItemsSchema.safeParse(items)
    if (r.success) return null
    const issue = r.error.issues[0]
    return `After these edits an item is not valid (${issue.path.join(".")}: ${issue.message}).`
}

export async function editStagePlan(uid: string, args: EditPlanArgs, org: OrgId) {
    const mode = realWrite(args, "edit_stage_plan")
    if ("ok" in mode) return mode
    if (!args.ops?.length) return richError("invalid_argument", "Pass at least one op.", { fields: ["ops"] })
    const d = db()
    const g = await assertEditor(d, uid, org)
    if (!g.ok) return g
    const out = await store.editPlan(d, org, uid, args.setlistId, args.ops, { expectedRev: args.expectedRev, commit: mode.commit, validateItems: checkItems })
    if (isStoreError(out)) return fromStore(out)
    return {
        ok: true,
        dryRun: !mode.commit,
        applied: out.summary,
        plan: out.plan,
        ...derived(out.room, out.plan, true),
        ...(mode.commit ? {} : { next: "Nothing was written. To apply, call again with dryRun:false, force:true." }),
    }
}

// ── finalize ────────────────────────────────────────────────────────────────

async function finalizeContext(d: DB, org: OrgId, setlistId: string): Promise<FinalizeContext | Envelope> {
    const ctx = await stageFinalizeContext(d, org, setlistId)
    return isStoreError(ctx) ? fromStore(ctx) : ctx
}

const isEnvelope = (v: unknown): v is Envelope => !!v && typeof v === "object" && (v as { ok?: unknown }).ok === false

export async function finalizeStagePlan(uid: string, args: { setlistId: string } & ConfirmArgs, org: OrgId, deps: { send?: typeof sendStageEmails } = {}) {
    const { confirmToken, ...rest } = args
    const d = db()
    return confirmed({
        tool: "finalize_stage_plan",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "finalized and no one was emailed",
        preview: async () => {
            const g = await assertEditor(d, uid, org)
            if (!g.ok) return g
            const ctx = await finalizeContext(d, org, rest.setlistId)
            if (isEnvelope(ctx)) return ctx
            const digest = store.planDigest(ctx.plan)
            if (ctx.plan.status === "final" && ctx.plan.finalDigest === digest) {
                return {
                    noop: {
                        ok: true,
                        alreadyFinal: true,
                        confirmationRequired: false,
                        revision: ctx.plan.revision,
                        message: `This plan is already final at revision ${ctx.plan.revision} and nothing has changed since. Nothing was done.`,
                    },
                }
            }
            const warnings = ctx.room ? validate(ctx.room, ctx.plan, { checkPeople: true }) : []
            const preview = {
                setlistId: rest.setlistId,
                setlistName: ctx.setlistName,
                serviceDate: ctx.serviceDate,
                revisionWouldBe: ctx.revisionWouldBe,
                firstFinal: !ctx.plan.finalSnapshot,
                changes: ctx.changes,
                warnings,
                emails: ctx.emailEnabled ? { enabled: true, wouldSend: ctx.emails } : "off",
                ...(ctx.emailEnabled ? {} : { emailsIfSwitchedOn: ctx.emails }),
                digest: previewDigest({ plan: digest, rev: ctx.plan.rev, emails: ctx.emails, emailEnabled: ctx.emailEnabled }),
            }
            return { preview: shown(preview, "digest"), pin: { version: ctx.plan.rev, digest: preview.digest } }
        },
        changed: () =>
            richError("changed_since_preview", "The plan, or who would be emailed, changed since the preview. Nothing was finalized.", { tool: "finalize_stage_plan" }, freshPreviewHint("finalize_stage_plan")),
        execute: async (pin) => {
            const ctx = await finalizeContext(d, org, rest.setlistId)
            if (isEnvelope(ctx)) return ctx
            const out = await finalizeAndNotify(d, org, uid, rest.setlistId, pin.version ?? -1, ctx, { send: deps.send })
            if (isStoreError(out)) return fromStore(out)
            const emails = out.emails.enabled
                ? { enabled: true as const, sent: out.emails.sent, failed: out.emails.failed, wouldSend: out.emails.wouldSend, note: out.emails.sent.length ? "Sent." : "Nothing was sent." }
                : ("off" as const)
            return {
                ok: true,
                done: true,
                setlistId: rest.setlistId,
                status: out.plan.status,
                revision: out.plan.revision,
                finalDigest: out.plan.finalDigest,
                changes: out.changes,
                emails,
                ...(out.emails.enabled ? {} : { emailsIfSwitchedOn: out.emails.wouldSend }),
                wedges: out.wedges,
            }
        },
    })
}

// ── settings (admin) ────────────────────────────────────────────────────────

export async function setStageRecipients(uid: string, args: { recipients: StageRecipient[]; dryRun?: boolean; force?: boolean }, org: OrgId) {
    const mode = realWrite(args, "set_stage_recipients")
    if ("ok" in mode) return mode
    const d = db()
    const g = await assertAdmin(d, uid, org)
    if (g.ok !== true) return g
    const seen = new Set<string>()
    const recipients = args.recipients.filter((r) => {
        const key = `${r.email.toLowerCase()}|${r.view}`
        if (seen.has(key)) return false
        seen.add(key)
        return true
    })
    const current = await readStageSettings(d, org)
    const next = mode.commit ? await writeStageRecipients(d, org, recipients) : { ...current, recipients }
    return {
        ok: true,
        dryRun: !mode.commit,
        emailEnabled: next.emailEnabled,
        recipients: next.recipients,
        before: current.recipients,
        note: next.emailEnabled
            ? "Emails are on: the next finalize_stage_plan reports these people."
            : "Emails are off (enable_stage_emails is a separate admin step); finalize reports these people as who would be emailed.",
    }
}

export async function enableStageEmails(uid: string, args: { enabled: boolean } & ConfirmArgs, org: OrgId) {
    const { confirmToken, ...rest } = args
    const d = db()
    return confirmed({
        tool: "enable_stage_emails",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "changed",
        preview: async () => {
            const g = await assertAdmin(d, uid, org)
            if (g.ok !== true) return g
            const s = await readStageSettings(d, org)
            if (s.emailEnabled === rest.enabled) {
                return { noop: { ok: true, confirmationRequired: false, emailEnabled: s.emailEnabled, message: `Stage emails are already ${s.emailEnabled ? "on" : "off"}. Nothing was changed.` } }
            }
            const preview = {
                emailEnabled: { from: s.emailEnabled, to: rest.enabled },
                recipients: s.recipients,
                effect: rest.enabled
                    ? `From now on, each finalize_stage_plan emails ${s.recipients.length} recipient(s) their view of the plan.`
                    : "From now on, finalize_stage_plan emails no one.",
                digest: previewDigest({ enabled: s.emailEnabled, recipients: s.recipients }),
            }
            return { preview: shown(preview, "digest"), pin: { digest: preview.digest } }
        },
        changed: () =>
            richError("changed_since_preview", "The stage email settings changed since the preview. Nothing was changed.", { tool: "enable_stage_emails" }, freshPreviewHint("enable_stage_emails")),
        execute: async () => {
            const next = await writeStageEmailEnabled(d, org, rest.enabled)
            return { ok: true, done: true, emailEnabled: next.emailEnabled, recipients: next.recipients }
        },
    })
}


// ── printable sheet ─────────────────────────────────────────────────────────

export async function generateStageSheet(uid: string, args: { setlistId: string; view?: SheetView }, org: OrgId, deps: SheetDeps = {}) {
    const d = db()
    const g = await assertMember(d, uid, org)
    if (g.ok !== true) return g
    const view: SheetView = args.view ?? "both"
    const out = await generateStageSheetFor(d, org, uid, args.setlistId, view, deps)
    if (!out.ok) {
        switch (out.code) {
            case "not_found":
                return richError("not_found", out.message, { resource: "plan", id: args.setlistId }, "Make one with set_stage_plan first.")
            case "room_missing":
                return richError("not_found", out.message, { resource: "room" })
            case "render_failed":
                return richError("render_failed", out.message, { errorCode: 502 }, "Retry generate_stage_sheet; preview_stage_map still shows the map and lists.")
            case "storage_failed":
                return richError("storage_upload_failed", out.message, { errorCode: 502 }, "Retry generate_stage_sheet.")
        }
    }
    return { ...out, note: out.status === "draft" ? "This plan is a draft; the sheet says DRAFT." : undefined }
}
