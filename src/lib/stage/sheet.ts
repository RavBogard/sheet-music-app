import crypto from "node:crypto"
import { logger } from "@/lib/logger"
import { getStorage } from "firebase-admin/storage"
import { renderViaRoute, type RenderFailure, type RenderedChart } from "@/lib/chart-render/render-client"
import { inputList, monitorList, seatingSummary } from "./derive"
import { esc, eventDateLabel, renderStageSvg, type EventWord } from "./render"
import { qrSvg } from "./qr"
import type { StagePageView } from "./view"

/**
 * Stage maps — the printed sheet (generate_stage_sheet, the plan page's
 * Download button, and the stage page in a gig packet). One HTML document,
 * Letter landscape, rendered to PDF by the app's Chromium route: the drawing
 * on its own page per view, then a page of lists, with a QR code back to the
 * share page. Black on white; the drawing is the same SVG the pages show.
 */

export type SheetView = "facilities" | "sound" | "both"

export function sheetViews(view: SheetView): Array<"facilities" | "sound"> {
    return view === "both" ? ["facilities", "sound"] : [view]
}

const CSS =
    `@page{size:Letter landscape;margin:0.35in}` +
    `body{margin:0;font-family:"DejaVu Sans",Arial,sans-serif;color:#18202E;font-size:10.5px}` +
    `.page{page-break-after:always;break-after:page;position:relative}` +
    `.page:last-child{page-break-after:auto;break-after:auto}` +
    `.drawing svg{display:block;width:100%;height:auto;max-height:7.3in}` +
    `.qr{position:absolute;right:0;bottom:0;text-align:center;font-size:8px;color:#556072}` +
    `.qr svg{display:block;width:0.9in;height:0.9in}` +
    `h1{font-size:15px;margin:0 0 2px 0}.meta{color:#556072;margin:0 0 10px 0}` +
    `h2{font-size:11px;text-transform:uppercase;letter-spacing:.08em;margin:12px 0 4px 0;border-bottom:1.5px solid #18202E;padding-bottom:2px}` +
    `table{border-collapse:collapse;width:100%}td,th{text-align:left;padding:3px 6px;border-bottom:1px solid #C9D2EA;vertical-align:top}` +
    `th{font-size:9px;text-transform:uppercase;letter-spacing:.06em;color:#556072}td.n{font-variant-numeric:tabular-nums;width:3em}` +
    `.cols{display:flex;gap:24px}.cols>div{flex:1}.note{white-space:pre-wrap}`

function metaLine(view: StagePageView, word?: EventWord): string {
    return [
        view.room.name,
        view.plan.layoutName,
        view.setlist.serviceDate ? eventDateLabel(view.setlist.serviceDate, word) : "",
        `Revision ${view.plan.revision}`,
        view.plan.status === "draft" ? "DRAFT" : "",
        view.asOf ? `As of ${view.asOf}` : "",
    ]
        .filter(Boolean)
        .join(" · ")
}

function inputTable(view: StagePageView): string {
    const rows = inputList(view.room, view.plan).inUse
    if (!rows.length) return `<p>No inputs.</p>`
    return (
        `<table><thead><tr><th>Ch</th><th>Source</th><th>Mic / DI</th><th>Stand</th><th>Who</th></tr></thead><tbody>` +
        rows
            .map(
                (r) =>
                    `<tr><td class="n">${esc(r.channel ?? "")}</td><td>${esc(r.source)}${r.extra ? " (this week)" : ""}</td>` +
                    `<td>${esc([r.mic, r.di ? "DI" : "", r.phantom ? "48V" : ""].filter(Boolean).join(", "))}</td>` +
                    `<td>${esc(r.stand ?? "")}</td><td>${esc(r.usedBy.map((u) => (u.person ? `${u.person} (${u.label})` : u.label)).join("; "))}</td></tr>`,
            )
            .join("") +
        `</tbody></table>`
    )
}

function monitorTable(view: StagePageView): string {
    const rows = monitorList(view.room, view.plan)
    if (!rows.length) return `<p>No wedges.</p>`
    return (
        `<table><thead><tr><th>Mix</th><th>Wedge</th><th>For</th></tr></thead><tbody>` +
        rows
            .map((r) => `<tr><td class="n">${esc(r.bus ?? "")}</td><td>${esc(r.label)}</td><td>${esc(r.positions.map((p) => p.person ?? p.label).join(", "))}</td></tr>`)
            .join("") +
        `</tbody></table>`
    )
}

function facilitiesTables(view: StagePageView): string {
    const seating = seatingSummary(view.plan)
    const furniture = view.plan.items.filter((i) => i.kind === "furniture")
    const power = view.plan.items.filter((i) => i.kind === "power")
    return (
        `<h2>Chairs: ${seating.total}</h2>` +
        (seating.blocks.length
            ? `<table><thead><tr><th>Block</th><th>Rows</th><th>Chairs</th></tr></thead><tbody>${seating.blocks.map((b) => `<tr><td>${esc(b.label)}</td><td class="n">${b.rows}</td><td class="n">${b.chairs}</td></tr>`).join("")}</tbody></table>`
            : `<p>No chairs.</p>`) +
        (furniture.length ? `<h2>Furniture</h2><p>${furniture.map((f) => esc(f.kind === "furniture" ? f.label : "")).join(", ")}</p>` : "") +
        (power.length ? `<h2>Power</h2><p>${power.map((p) => esc((p.kind === "power" && p.label) || "Power")).join(", ")}</p>` : "")
    )
}

function notesBlock(view: StagePageView, which: Array<"facilities" | "sound">): string {
    const parts: string[] = []
    if (view.plan.notes.general) parts.push(`<h2>Notes</h2><p class="note">${esc(view.plan.notes.general)}</p>`)
    for (const k of which) {
        const text = view.plan.notes[k]
        if (text) parts.push(`<h2>${k === "facilities" ? "Room set-up notes" : "Sound notes"}</h2><p class="note">${esc(text)}</p>`)
    }
    return parts.join("")
}

/** The sheet's HTML: a drawing page per view, then the lists. */
export function stageSheetHtml(view: StagePageView, which: Array<"facilities" | "sound">, opts: { shareUrl?: string | null; eventWord?: EventWord } = {}): string {
    const meta = {
        layoutName: view.plan.layoutName,
        serviceDate: view.setlist.serviceDate,
        eventWord: opts.eventWord,
        revision: view.plan.revision,
        status: view.plan.status,
        asOf: view.asOf,
    }
    let qr = ""
    if (opts.shareUrl) {
        try {
            qr = `<div class="qr">${qrSvg(opts.shareUrl, 86)}<div>Live map</div></div>`
        } catch {
            qr = ""
        }
    }
    const drawings = which
        .map((v) => `<section class="page"><div class="drawing">${renderStageSvg(view.room, view.plan, { view: v, meta })}</div>${qr}</section>`)
        .join("")
    const sound = which.includes("sound")
    const facilities = which.includes("facilities")
    const lists =
        `<section class="page"><h1>${esc(view.setlist.name || "Stage plan")}</h1><p class="meta">${esc(metaLine(view, opts.eventWord))}</p>` +
        `<div class="cols">` +
        (sound ? `<div><h2>Input list</h2>${inputTable(view)}<h2>Monitor mixes</h2>${monitorTable(view)}</div>` : "") +
        (facilities ? `<div>${facilitiesTables(view)}</div>` : "") +
        `</div>${notesBlock(view, which)}${qr}</section>`
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(view.setlist.name || "Stage plan")}</title><style>${CSS}</style></head><body>${drawings}${lists}</body></html>`
}

export type PdfRenderFn = (html: string) => Promise<RenderedChart | RenderFailure>

const defaultRender: PdfRenderFn = (html) => renderViaRoute(html, "pdf")

export async function renderStageSheetPdf(view: StagePageView, which: Array<"facilities" | "sound">, opts: { shareUrl?: string | null; eventWord?: EventWord; render?: PdfRenderFn } = {}) {
    return (opts.render ?? defaultRender)(stageSheetHtml(view, which, opts))
}

// ── storage ─────────────────────────────────────────────────────────────────

export const STAGE_SHEET_PREFIX = "stage-sheets"
export const STAGE_SHEET_URL_TTL_MS = 10 * 60 * 1000

function bucket() {
    const name =
        process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
    return getStorage().bucket(name)
}

/** The slice of a storage bucket the sheet store uses (a mock in tests). */
export interface SheetBucket {
    file(path: string): {
        save(data: Buffer, opts: object): Promise<unknown>
        getSignedUrl(opts: object): Promise<[string]>
    }
    getFiles(opts: { prefix: string }): Promise<[Array<{ name: string; delete(): Promise<unknown> }>, ...unknown[]]>
}

/** `stage-sheets/<orgId>/<planId>/` — one folder per plan, so a plan's old sheets go by prefix. */
export function stageSheetPrefix(org: string, setlistId: string): string {
    return `${STAGE_SHEET_PREFIX}/${org}/${setlistId}/`
}

/** A sheet is named `<written-at-ms>-<id>.pdf`. One still inside its download link's lifetime is
 * kept, so drawing a second view does not break the link just handed out for the first. */
function isPastDownloadWindow(fileName: string, now = Date.now()): boolean {
    const writtenAt = Number(fileName.split("-")[0])
    return !Number.isFinite(writtenAt) || now - writtenAt > STAGE_SHEET_URL_TTL_MS
}

/** Removes the plan's earlier sheets once their download links have run out. Best effort: a failure is logged, never thrown. */
export async function deleteOldStageSheets(b: SheetBucket, org: string, setlistId: string): Promise<void> {
    const prefix = stageSheetPrefix(org, setlistId)
    try {
        const [files] = await b.getFiles({ prefix })
        await Promise.all(
            files
                .filter((f) => f.name.startsWith(prefix) && isPastDownloadWindow(f.name.slice(prefix.length)))
                .map((f) => f.delete().catch((err) => logger.warn("[stage] old sheet delete failed", { name: f.name, err: err instanceof Error ? err.message : String(err) }))),
        )
    } catch (err) {
        logger.warn("[stage] listing old sheets failed", { prefix, err: err instanceof Error ? err.message : String(err) })
    }
}

export interface StoredSheet {
    downloadUrl: string
    storagePath: string
    expiresAt: string
}

/** Writes the PDF and mints a 10-minute v4 signed read URL (the gig packet's pattern). */
export async function storeStageSheet(org: string, setlistId: string, bytes: Buffer, meta: Record<string, string>, bucketOverride?: SheetBucket): Promise<StoredSheet> {
    const b = bucketOverride ?? bucket()
    await deleteOldStageSheets(b, org, setlistId)
    const path = `${stageSheetPrefix(org, setlistId)}${Date.now()}-${crypto.randomUUID().slice(0, 8)}.pdf`
    const file = b.file(path)
    await file.save(bytes, { contentType: "application/pdf", metadata: { contentType: "application/pdf", metadata: meta } })
    const expires = Date.now() + STAGE_SHEET_URL_TTL_MS
    const [url] = await file.getSignedUrl({ action: "read", version: "v4", expires })
    return { downloadUrl: url, storagePath: path, expiresAt: new Date(expires).toISOString() }
}
