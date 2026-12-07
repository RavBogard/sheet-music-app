"use client"

import { useState } from "react"
import { History, Loader2, Save } from "lucide-react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { useT } from "@/i18n/client"
import { formatDb } from "@/lib/monitor/limits"
import { loadUsualMix, previewUsualMix, saveUsualMix, useMyWedges, type UsualPreview } from "@/hooks/use-usual-mix"

/**
 * The musician's own wedge, named by its place on the stage plan ("Guitar ·
 * Wedge 3 · Mix 3"), with two actions: "Load my usual mix" (shows what would
 * change, then sends it as the musician's own ramped move) and "Save this as my
 * usual mix". Both are the musician's own, on a wedge from the plan; a wedge the
 * engineer assigned by hand has no plan behind it, so it shows only the name.
 */

const CODE_KEYS: Record<string, string> = {
    usual_mix_none: "monitor.usualNone",
    usual_mix_shared_wedge: "monitor.usualSharedWedge",
    usual_mix_no_grant: "monitor.usualNoGrant",
    usual_mix_no_plan: "monitor.usualNoGrant",
}

export function WedgeBar({ busIndex, disabled = false }: { busIndex: number; disabled?: boolean }) {
    const t = useT()
    const { loaded, wedgeFor, usual, reload } = useMyWedges(true, String(busIndex))
    const wedge = wedgeFor(busIndex)
    const [open, setOpen] = useState(false)
    const [preview, setPreview] = useState<UsualPreview | null>(null)
    const [busy, setBusy] = useState<"preview" | "load" | "save" | null>(null)

    const fail = (code: string, fallback: string) => toast.error(t(CODE_KEYS[code] ?? fallback))

    const openLoad = async () => {
        setPreview(null)
        setBusy("preview")
        const r = await previewUsualMix(busIndex)
        setBusy(null)
        if (!r.ok) return fail(r.code, "monitor.usualLoadFailed")
        setPreview(r.preview)
        setOpen(true)
    }

    const confirmLoad = async () => {
        setBusy("load")
        const r = await loadUsualMix(busIndex)
        setBusy(null)
        if (!r.ok) return fail(r.code, "monitor.usualLoadFailed")
        if (r.partial) return toast.error(t("monitor.recallPartial"))
        toast.success(t("monitor.usualLoaded"))
        setOpen(false)
    }

    const save = async () => {
        setBusy("save")
        const r = await saveUsualMix(busIndex)
        setBusy(null)
        if (!r.ok) return fail(r.code, "monitor.usualSaveFailed")
        toast.success(t("monitor.usualSaved"))
        void reload()
    }

    const heading = [wedge?.position, wedge?.wedge, t("monitor.mixNumber", { bus: busIndex })].filter(Boolean).join(" · ")
    const planned = !!wedge?.fromPlan
    const hasUsual = !!usual
    const levelText = (on: boolean, level: number) => (on ? formatDb(level) : t("monitor.recallMuted"))

    return (
        <section aria-label={t("monitor.wedgeBarLabel")} data-testid="wedge-bar" className="rounded-[10px] border border-border bg-card p-3 space-y-3">
            <h2 data-testid="wedge-heading" className="text-base font-bold leading-tight">
                {heading}
            </h2>
            {loaded && planned && (
                <>
                    <div className="flex flex-wrap items-center gap-2">
                        <Button variant="outline" className="min-h-[44px]" onClick={() => void openLoad()} disabled={disabled || !hasUsual || busy !== null} data-testid="usual-load">
                            {busy === "preview" ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : <History aria-hidden />}
                            {t("monitor.usualLoad")}
                        </Button>
                        <Button variant="outline" className="min-h-[44px]" onClick={() => void save()} disabled={disabled || !!wedge?.shared || busy !== null} data-testid="usual-save">
                            {busy === "save" ? <Loader2 aria-hidden className="animate-spin motion-reduce:animate-none" /> : <Save aria-hidden />}
                            {t("monitor.usualSave")}
                        </Button>
                    </div>
                    {!hasUsual && (
                        <p data-testid="usual-none-hint" className="text-sm text-muted-foreground">
                            {t("monitor.usualNone")}
                        </p>
                    )}
                    {wedge?.shared && (
                        <p data-testid="usual-shared-hint" className="text-sm text-muted-foreground">
                            {t("monitor.usualSharedWedge")}
                        </p>
                    )}
                </>
            )}

            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent data-testid="usual-load-dialog">
                    <DialogHeader>
                        <DialogTitle>{t("monitor.usualLoad")}</DialogTitle>
                        <DialogDescription>{preview && preview.changes.length === 0 ? t("monitor.usualNothing") : t("monitor.usualLoadHint")}</DialogDescription>
                    </DialogHeader>
                    {preview && preview.changes.length > 0 && (
                        <div className="space-y-2">
                            <p className="text-sm font-semibold">{t("monitor.recallChanges", { count: preview.changes.length })}</p>
                            <ul className="max-h-[40vh] overflow-y-auto rounded-[10px] border border-border divide-y divide-border text-sm">
                                {preview.changes.map((c) => (
                                    <li key={`${c.target}-${c.channelIndex ?? "m"}`} className="flex items-center justify-between gap-3 px-4 py-2.5">
                                        <span className="truncate font-medium">{c.target === "master" ? t("monitor.recallMaster") : c.channelName}</span>
                                        <span className="tabular-nums text-muted-foreground shrink-0">
                                            {levelText(c.before.on, c.before.level)}
                                            {" → "}
                                            <span className="text-foreground font-semibold">{levelText(c.after.on, c.after.level)}</span>
                                            {c.heldAtLimit && <span className="ms-2 text-caution">{t("monitor.recallHeld")}</span>}
                                        </span>
                                    </li>
                                ))}
                            </ul>
                            {preview.newSourcesOff > 0 && (
                                <p data-testid="usual-new-off" className="text-sm text-caution">
                                    {t("monitor.usualNewOff", { count: preview.newSourcesOff })}
                                </p>
                            )}
                        </div>
                    )}
                    <DialogFooter>
                        <Button variant="outline" className="min-h-[44px]" onClick={() => setOpen(false)}>
                            {t("monitor.cancel")}
                        </Button>
                        <Button className="min-h-[44px]" onClick={() => void confirmLoad()} disabled={busy === "load" || !preview || preview.changes.length === 0} data-testid="usual-load-confirm">
                            {busy === "load" ? t("monitor.recallSending") : t("monitor.usualLoadConfirm")}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </section>
    )
}
