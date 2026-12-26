"use client"

import { useMemo, useState } from "react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import {
    AlertDialog,
    AlertDialogAction,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { useT } from "@/i18n/client"
import { eventWord } from "@/lib/org/vocab"
import { useOrg } from "@/lib/org/org-context"
import { useFormat } from "@/i18n/format-client"
import { DESK_STATUS_KEYS } from "@/lib/monitor/desk-sync-status"
import { apiFetch } from "@/lib/api-client"
import { applyPlanOps, type PlanOp } from "@/lib/stage/ops"
import type { StagePlanPageData } from "@/lib/stage/page-data"
import { renderStageSvg } from "@/lib/stage/render"
import type { StageView } from "@/types/stage"
import { ItemSheet, KIND_KEY, itemDisplayName } from "./ItemSheet"
import { StageLists } from "./StageLists"
import { StageMapCanvas, type CanvasPoint } from "./StageMapCanvas"

/**
 * Stage maps — the plan page (/stage/[setlistId]). Members read; admins and
 * band leaders also choose the layout, edit (drag, tap for the property
 * sheet), mark final. Every save goes through /api/stage/plans/<id>/* with the
 * plan's rev; a rev conflict reloads the plan and says so.
 */

const VIEWS: Array<{ value: StageView; key: string }> = [
    { value: "full", key: "stage.viewFull" },
    { value: "facilities", key: "stage.viewFacilities" },
    { value: "sound", key: "stage.viewSound" },
]

const CHIP =
    "touch-hit inline-flex h-8 items-center rounded-md border px-3 text-[13px] font-semibold whitespace-nowrap cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

type ApiBody = { ok: boolean; error?: string; page?: StagePlanPageData; downloadUrl?: string; revision?: number; emails?: { enabled: boolean; sent: number; wouldSend: unknown[] } }

export function StagePlanClient({ initial, canEdit }: { initial: StagePlanPageData; canEdit: boolean }) {
    const t = useT()
    const fmt = useFormat()
    const word = eventWord(useOrg())
    const [page, setPage] = useState(initial)
    const [view, setView] = useState<StageView>("full")
    const [editing, setEditing] = useState(false)
    const [busy, setBusy] = useState(false)
    const [drag, setDrag] = useState<{ id: string; at: CanvasPoint } | null>(null)
    const [selected, setSelected] = useState<string | null>(null)
    const [confirmFinal, setConfirmFinal] = useState(false)

    const pv = page.view
    const setlistId = page.setlist.id
    const base = `/api/stage/plans/${encodeURIComponent(setlistId)}`

    const drawnPlan = useMemo(() => {
        if (!pv || !drag) return pv?.plan ?? null
        return { ...pv.plan, items: pv.plan.items.map((i) => (i.id === drag.id && i.kind !== "cable" ? { ...i, x: drag.at.x, y: drag.at.y } : i)) }
    }, [pv, drag])

    const svg = useMemo(() => {
        if (!pv || !drawnPlan) return ""
        return renderStageSvg(pv.room, drawnPlan, {
            view,
            meta: { layoutName: pv.plan.layoutName, serviceDate: pv.setlist.serviceDate, eventWord: word, revision: pv.plan.revision, status: pv.plan.status, asOf: pv.asOf },
        })
    }, [pv, drawnPlan, view, word])

    async function reload() {
        const res = await apiFetch(base)
        const body = (await res.json().catch(() => ({}))) as ApiBody
        if (res.ok && body.page) setPage(body.page)
    }

    async function send(path: string, payload: unknown): Promise<ApiBody | null> {
        setBusy(true)
        try {
            const res = await apiFetch(`${base}${path}`, { method: "POST", body: JSON.stringify(payload), timeout: path === "/sheet" ? 65_000 : 30_000 })
            const body = (await res.json().catch(() => ({}))) as ApiBody
            if (res.ok && body.ok) {
                if (body.page) setPage(body.page)
                return body
            }
            if (res.status === 409) {
                await reload()
                toast.error(t("stage.conflict"))
            } else if (res.status === 403) {
                toast.error(t("stage.forbidden"))
            } else {
                toast.error(path === "/sheet" ? t("stage.downloadFailed") : t("stage.saveFailed"))
                if (path !== "/sheet") await reload()
            }
            return null
        } catch {
            toast.error(path === "/sheet" ? t("stage.downloadFailed") : t("stage.saveFailed"))
            return null
        } finally {
            setBusy(false)
        }
    }

    async function applyOps(ops: PlanOp[]) {
        if (!pv) return
        // Show the change at once; the server's answer replaces it.
        const local = applyPlanOps({ items: pv.plan.items, people: pv.plan.people, extraInputs: pv.plan.extraInputs, notes: pv.plan.notes }, ops)
        if (local.ok) {
            setPage({ ...page, view: { ...pv, plan: { ...pv.plan, items: local.next.items, people: local.next.people as Record<string, { name: string }> } } })
        }
        await send("/edit", { ops, expectedRev: pv.plan.rev })
    }

    async function chooseLayout(layoutId: string) {
        if (!layoutId) return
        await send("/layout", { layoutId, ...(pv ? { expectedRev: pv.plan.rev } : {}) })
    }

    async function finalize() {
        if (!pv) return
        setConfirmFinal(false)
        const body = await send("/finalize", { expectedRev: pv.plan.rev })
        if (!body) return
        toast.success(t("stage.finalDone", { n: body.revision ?? pv.plan.revision + 1 }), {
            description: body.emails?.enabled ? t("stage.finalEmailed", { count: body.emails.sent }) : t("stage.finalEmailsOff"),
        })
    }

    async function copyLink() {
        if (!page.shareUrl) return
        try {
            await navigator.clipboard.writeText(page.shareUrl)
            toast.success(t("stage.linkCopied"))
        } catch {
            toast.message(page.shareUrl)
        }
    }

    async function download() {
        const sheetView = view === "full" ? "both" : view
        const body = await send("/sheet", { view: sheetView })
        if (body?.downloadUrl) window.open(body.downloadUrl, "_blank", "noopener")
    }

    const unsignedIds = useMemo(() => new Set((page.sound?.unsigned ?? []).map((u) => u.positionId)), [page.sound])
    const desk = page.sound?.desk
    const deskLine = desk && desk.status !== "no_plan" && desk.status !== "not_reported" ? t(DESK_STATUS_KEYS[desk.status], { time: desk.at == null ? "" : fmt.date(new Date(desk.at), { hour: "numeric", minute: "2-digit" }) }) : undefined

    const selectedItem = pv && selected ? pv.plan.items.find((i) => i.id === selected) ?? null : null
    const meta = pv
        ? [
              page.setlist.name,
              page.setlist.serviceDate,
              t("stage.metaRevision", { n: pv.plan.revision }),
              pv.plan.status === "final" ? t("stage.statusFinal") : t("stage.statusDraft"),
              pv.asOf ? t("stage.metaAsOf", { time: pv.asOf }) : "",
          ]
        : [page.setlist.name, page.setlist.serviceDate]

    const layoutPicker = canEdit && page.layouts.length > 0 && (
        <label className="flex items-center gap-2 text-[13px] font-semibold text-muted-foreground">
            {t("stage.layoutLabel")}
            <select
                data-testid="stage-layout-picker"
                className="h-8 touch-hit rounded-md border border-input bg-card px-2 text-[13px] text-foreground"
                value={pv?.plan.layoutId ?? ""}
                disabled={busy}
                onChange={(e) => chooseLayout(e.target.value)}
            >
                {!pv && <option value="">{t("stage.layoutPick")}</option>}
                {page.layouts.map((l) => (
                    <option key={l.id} value={l.id}>
                        {l.suggested ? t("stage.layoutSuggested", { name: `${l.roomName} · ${l.name}` }) : `${l.roomName} · ${l.name}`}
                    </option>
                ))}
            </select>
        </label>
    )

    return (
        <div className="mx-auto w-full max-w-[1400px] px-4 py-3" data-testid="stage-plan-page">
            <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <h1 className="text-base font-extrabold leading-tight">{t("stage.title")}</h1>
                    <p className="tnum truncate text-[12px] font-medium text-muted-foreground" data-testid="stage-meta">
                        {meta.filter(Boolean).join(" · ")}
                    </p>
                </div>
                {pv && (
                    <div className="flex flex-wrap items-center gap-2">
                        <Button size="sm" variant="outline" onClick={copyLink} disabled={!page.shareUrl} data-testid="stage-copy-link">
                            {page.shareUrl ? t("stage.copyLink") : t("stage.linkNone")}
                        </Button>
                        <Button size="sm" variant="outline" onClick={download} disabled={busy} data-testid="stage-download">
                            {t("stage.download")}
                        </Button>
                        {canEdit && (
                            <Button size="sm" onClick={() => setConfirmFinal(true)} disabled={busy} data-testid="stage-mark-final">
                                {t("stage.markFinal")}
                            </Button>
                        )}
                    </div>
                )}
            </header>

            {!pv ? (
                <section className="rounded-[10px] border border-border bg-card p-4" data-testid="stage-empty">
                    <h2 className="text-[15px] font-bold">{page.roomMissing ? t("stage.roomMissing") : t("stage.emptyTitle")}</h2>
                    <p className="mt-1 text-[13px] text-muted-foreground">{page.layouts.length ? (canEdit ? t("stage.emptyBody") : t("stage.emptyReadOnly")) : t("stage.noLayouts")}</p>
                    <div className="mt-3">{layoutPicker}</div>
                </section>
            ) : (
                <>
                    <div className="mb-3 flex flex-wrap items-center gap-2">
                        <div role="tablist" aria-label={t("stage.viewsLabel")} className="flex flex-wrap gap-2">
                            {VIEWS.map((v) => (
                                <button
                                    key={v.value}
                                    type="button"
                                    role="tab"
                                    aria-selected={view === v.value}
                                    data-testid={`stage-view-${v.value}`}
                                    data-state={view === v.value ? "active" : "inactive"}
                                    className={`${CHIP} ${view === v.value ? "border-brand bg-accent text-foreground" : "border-border bg-card text-muted-foreground hover:text-foreground"}`}
                                    onClick={() => setView(v.value)}
                                >
                                    {t(v.key)}
                                </button>
                            ))}
                        </div>
                        <div className="ms-auto flex flex-wrap items-center gap-3">
                            {layoutPicker}
                            {canEdit && (
                                <Button size="sm" variant={editing ? "secondary" : "outline"} aria-pressed={editing} onClick={() => setEditing(!editing)} data-testid="stage-edit-toggle">
                                    {editing ? t("stage.doneEditing") : t("stage.edit")}
                                </Button>
                            )}
                        </div>
                    </div>
                    {editing && <p className="mb-2 text-[12px] text-muted-foreground">{t("stage.editHint")}</p>}
                    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
                        <div>
                            <StageMapCanvas
                                svg={svg}
                                items={pv.plan.items}
                                editing={editing && !busy}
                                label={t("stage.mapLabel")}
                                onDrag={(id, at) => setDrag({ id, at })}
                                onMove={async (id, at) => {
                                    await applyOps([{ op: "move_item", itemId: id, x: at.x, y: at.y }])
                                    setDrag(null)
                                }}
                                onTap={(id) => setSelected(id)}
                            />
                            {editing && (
                                <section className="mt-3" data-testid="stage-item-list">
                                    <h2 className="mb-1 text-[12px] font-bold uppercase tracking-[0.08em] text-muted-foreground">{t("stage.itemsTitle")}</h2>
                                    <ul className="divide-y divide-border rounded-[10px] border border-border bg-card">
                                        {pv.plan.items.map((i) => (
                                            <li key={i.id}>
                                                <button
                                                    type="button"
                                                    className="flex min-h-11 w-full cursor-pointer items-center justify-between px-4 py-2 text-start text-[14px] hover:bg-accent"
                                                    onClick={() => setSelected(i.id)}
                                                    data-testid={`stage-item-${i.id}`}
                                                >
                                                    <span className="truncate">{itemDisplayName(i, pv)}</span>
                                                    <span className="text-[12px] text-muted-foreground">{t(KIND_KEY[i.kind])}</span>
                                                </button>
                                            </li>
                                        ))}
                                    </ul>
                                </section>
                            )}
                        </div>
                        <aside>
                            <StageLists view={pv} which={view} t={t} unsignedIds={unsignedIds} deskLine={deskLine} />
                        </aside>
                    </div>
                    <ItemSheet
                        item={selectedItem}
                        view={pv}
                        busy={busy}
                        onClose={() => setSelected(null)}
                        onSave={async (ops) => {
                            setSelected(null)
                            await applyOps(ops)
                        }}
                    />
                    <AlertDialog open={confirmFinal} onOpenChange={setConfirmFinal}>
                        <AlertDialogContent data-testid="stage-final-dialog">
                            <AlertDialogHeader>
                                <AlertDialogTitle>{t("stage.finalConfirmTitle")}</AlertDialogTitle>
                                <AlertDialogDescription>{t("stage.finalConfirmBody", { n: pv.plan.revision + 1 })}</AlertDialogDescription>
                            </AlertDialogHeader>
                            <AlertDialogFooter>
                                <AlertDialogCancel>{t("stage.cancel")}</AlertDialogCancel>
                                <AlertDialogAction onClick={finalize} data-testid="stage-final-confirm">
                                    {t("stage.markFinal")}
                                </AlertDialogAction>
                            </AlertDialogFooter>
                        </AlertDialogContent>
                    </AlertDialog>
                </>
            )}
        </div>
    )
}
