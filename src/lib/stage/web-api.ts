import { z } from "zod"
import type { OrgId } from "@/lib/org/types"
import type { PlanOp } from "./ops"
import { finalizeAndNotify, finalizeContext, type FinalizeDeps } from "./finalize"
import { loadStagePlanPage, type StagePlanPageData } from "./page-data"
import { PlanOpSchema, StageItemsSchema } from "./schema"
import { generateStageSheetFor, type SheetDeps } from "./sheet-service"
import type { SheetView } from "./sheet"
import * as store from "./store"

/**
 * Stage maps — the web routes' logic (src/app/api/stage/plans/[setlistId]/*).
 * The routes authenticate (createApiHandler: a Firebase ID token, the role in
 * the HOST tenant) and check the feature; these functions resolve everything
 * in that tenant and call the same store functions the MCP tools call, with
 * the caller's `expectedRev`. Answers carry machine codes only; the page
 * words them.
 *
 * Who: any member reads; admins and band leaders write (as the MCP write
 * tools and the stage_* Firestore rules).
 */

type DB = FirebaseFirestore.Firestore

export interface StageCaller {
    uid: string
    orgId: OrgId
    /** Admin or band leader in orgId. */
    isBandLeader: boolean
}

export type StageApiResult = { status: number; body: Record<string, unknown> }

const reply = (status: number, body: Record<string, unknown>): StageApiResult => ({ status, body })

function fromStore(e: store.StoreError): StageApiResult {
    switch (e.code) {
        case "not_found":
        case "setlist_not_found":
            return reply(404, { ok: false, error: "not_found" })
        case "stale_version":
            return reply(409, { ok: false, error: "stale_version", currentRev: e.currentRev })
        case "changed_since_preview":
            return reply(409, { ok: false, error: "stale_version" })
        case "invalid":
            return reply(400, { ok: false, error: "invalid", ...(e.index !== undefined ? { opIndex: e.index } : {}) })
        case "too_large":
            return reply(400, { ok: false, error: "too_large" })
        case "in_use":
            return reply(409, { ok: false, error: "in_use" })
    }
}

const forbidden = () => reply(403, { ok: false, error: "forbidden" })

async function freshPage(db: DB, caller: StageCaller, setlistId: string): Promise<StagePlanPageData | null> {
    return loadStagePlanPage(db, caller.orgId, setlistId)
}

export async function getStagePlanPage(db: DB, caller: StageCaller, setlistId: string): Promise<StageApiResult> {
    const page = await freshPage(db, caller, setlistId)
    if (!page) return reply(404, { ok: false, error: "not_found" })
    return reply(200, { ok: true, page, canEdit: caller.isBandLeader })
}

export const ChooseLayoutBody = z.object({
    layoutId: z.string().min(1).max(200),
    expectedRev: z.number().int().min(0).optional(),
})

export async function chooseStageLayout(db: DB, caller: StageCaller, setlistId: string, body: z.infer<typeof ChooseLayoutBody>): Promise<StageApiResult> {
    if (!caller.isBandLeader) return forbidden()
    const out = await store.setPlan(db, caller.orgId, caller.uid, { setlistId, layoutId: body.layoutId }, { expectedRev: body.expectedRev, commit: true })
    if (!out.ok) return fromStore(out)
    return reply(200, { ok: true, fill: out.fill, page: await freshPage(db, caller, setlistId) })
}

export const EditPlanBody = z.object({
    ops: z.array(PlanOpSchema).min(1).max(100),
    expectedRev: z.number().int().min(0),
})

function checkItems(items: unknown): string | null {
    return StageItemsSchema.safeParse(items).success ? null : "invalid"
}

export async function editStagePlanWeb(db: DB, caller: StageCaller, setlistId: string, body: z.infer<typeof EditPlanBody>): Promise<StageApiResult> {
    if (!caller.isBandLeader) return forbidden()
    const out = await store.editPlan(db, caller.orgId, caller.uid, setlistId, body.ops as PlanOp[], { expectedRev: body.expectedRev, commit: true, validateItems: checkItems })
    if (!out.ok) return fromStore(out)
    return reply(200, { ok: true, applied: out.summary, page: await freshPage(db, caller, setlistId) })
}

export const FinalizeBody = z.object({ expectedRev: z.number().int().min(0) })

export async function finalizeStagePlanWeb(db: DB, caller: StageCaller, setlistId: string, body: z.infer<typeof FinalizeBody>, deps: FinalizeDeps = {}): Promise<StageApiResult> {
    if (!caller.isBandLeader) return forbidden()
    const ctx = await finalizeContext(db, caller.orgId, setlistId)
    if ("ok" in ctx) return fromStore(ctx)
    if (ctx.plan.rev !== body.expectedRev) return reply(409, { ok: false, error: "stale_version", currentRev: ctx.plan.rev })
    const out = await finalizeAndNotify(db, caller.orgId, caller.uid, setlistId, body.expectedRev, ctx, deps)
    if (!out.ok) return fromStore(out)
    const e = out.emails
    return reply(200, {
        ok: true,
        revision: out.plan.revision,
        changes: out.changes,
        // With emails off: who WOULD have been emailed (names and views only; no addresses).
        emails: {
            enabled: e.enabled,
            sent: e.sent.length,
            failed: e.enabled ? e.failed.length : 0,
            wouldSend: e.wouldSend.map((m) => ({ name: m.to.name, view: m.view })),
        },
        wedges: out.wedges.status,
        page: await freshPage(db, caller, setlistId),
    })
}

export const SheetBody = z.object({ view: z.enum(["facilities", "sound", "both"]).default("both") })

export async function stageSheetWeb(db: DB, caller: StageCaller, setlistId: string, body: { view: SheetView }, deps: SheetDeps = {}): Promise<StageApiResult> {
    if (!(await store.loadSetlistBrief(db, caller.orgId, setlistId))) return reply(404, { ok: false, error: "not_found" })
    const out = await generateStageSheetFor(db, caller.orgId, caller.uid, setlistId, body.view, deps)
    if (!out.ok) return reply(out.code === "not_found" || out.code === "room_missing" ? 404 : 502, { ok: false, error: out.code })
    return reply(200, { ok: true, downloadUrl: out.downloadUrl, expiresAt: out.expiresAt, pageCount: out.pageCount })
}
