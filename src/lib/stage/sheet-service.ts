import { isRenderFailure } from "@/lib/chart-render/render-client"
import { logger } from "@/lib/logger"
import type { OrgId } from "@/lib/org/types"
import { eventWord } from "@/lib/org/vocab"
import { buildPageView, shareUrlFor, tenantClock } from "./page-data"
import { renderStageSheetPdf, sheetViews, storeStageSheet, type PdfRenderFn, type SheetView, type StoredSheet } from "./sheet"
import * as store from "./store"

/**
 * Stage maps — make the printable sheet for a setlist's plan and hand back a
 * 10-minute signed link. Shared by generate_stage_sheet and the plan page's
 * Download button; the caller checks who may ask.
 */

type DB = FirebaseFirestore.Firestore

export type SheetOutcome =
    | ({ ok: true; view: SheetView; pageCount: number; sizeBytes: number; revision: number; status: "draft" | "final" } & StoredSheet)
    | { ok: false; code: "not_found" | "room_missing" | "render_failed" | "storage_failed"; message: string }

export interface SheetDeps {
    render?: PdfRenderFn
    store?: (org: string, setlistId: string, bytes: Buffer, meta: Record<string, string>) => Promise<StoredSheet>
}

export async function generateStageSheetFor(db: DB, org: OrgId, uid: string, setlistId: string, view: SheetView, deps: SheetDeps = {}): Promise<SheetOutcome> {
    const plan = await store.getPlan(db, org, setlistId)
    if (!plan) return { ok: false, code: "not_found", message: `Setlist '${setlistId}' has no stage plan here.` }
    const [room, setlist, clock] = await Promise.all([store.getRoom(db, org, plan.roomId), store.loadSetlistBrief(db, org, setlistId), tenantClock(org)])
    if (!room) return { ok: false, code: "room_missing", message: `The plan's room '${plan.roomId}' is gone.` }
    const page = buildPageView(plan, room, setlist, clock)
    const rendered = await renderStageSheetPdf(page, sheetViews(view), { shareUrl: shareUrlFor(plan.shareId, clock), eventWord: eventWord(org), render: deps.render })
    if (isRenderFailure(rendered)) return { ok: false, code: "render_failed", message: `The sheet could not be drawn (${rendered.machineCode}). Try again in a minute.` }
    try {
        const stored = await (deps.store ?? storeStageSheet)(org, setlistId, rendered.bytes, {
            setlistId,
            view,
            revision: String(plan.revision ?? 0),
            generatedBy: uid,
            generatedAt: new Date().toISOString(),
        })
        return { ok: true, view, pageCount: rendered.pageCount, sizeBytes: rendered.bytes.byteLength, revision: plan.revision ?? 0, status: plan.status, ...stored }
    } catch (err) {
        logger.warn("[stage] sheet storage failed", { setlistId, err: err instanceof Error ? err.message : String(err) })
        return { ok: false, code: "storage_failed", message: "The sheet was drawn but could not be saved. Try again." }
    }
}

/**
 * The gig packet's stage page: the sound view and its input list, when the
 * setlist has a plan; null (and nothing rendered) when it has none.
 */
export async function stagePageForPacket(db: DB, org: OrgId, setlistId: string, deps: Pick<SheetDeps, "render"> = {}): Promise<Buffer | null> {
    const plan = await store.getPlan(db, org, setlistId)
    if (!plan) return null
    const [room, setlist, clock] = await Promise.all([store.getRoom(db, org, plan.roomId), store.loadSetlistBrief(db, org, setlistId), tenantClock(org)])
    if (!room) return null
    const rendered = await renderStageSheetPdf(buildPageView(plan, room, setlist, clock), ["sound"], { shareUrl: shareUrlFor(plan.shareId, clock), eventWord: eventWord(org), render: deps.render })
    return isRenderFailure(rendered) ? null : rendered.bytes
}
