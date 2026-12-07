"use client"

import { useEffect, useState } from "react"
import { useT } from "@/i18n/client"
import { useFormat } from "@/i18n/format-client"
import { useDeskSync } from "@/hooks/use-desk-sync"
import { DESK_STATUS_KEYS, deskDifferences, deskSyncStatus, loadBusOf, type DeskSyncStatus } from "@/lib/monitor/desk-sync-status"
import { firestoreDateToMillis } from "@/lib/monitor/state-freshness"
import type { BridgeStatus } from "@/types/monitor"

/**
 * Whether the stage plan is on the console, in plain words (DESIGN-MONITORS.md
 * 3.5): one status line, the differences the bridge found ("ch 7 shows 'Gtr 2',
 * plan says 'Sarah Vox'"), what happened to each person's usual-mix load, and
 * the bridge's error when it refused the plan. Shown on the engineer console.
 * Read only.
 */

const LOAD_KEYS: Record<string, string> = {
    started: "monitor.deskLoadStarted",
    applied: "monitor.deskLoadApplied",
    "skipped-touched": "monitor.deskLoadTouched",
    "skipped-late": "monitor.deskLoadLate",
    failed: "monitor.deskLoadFailed",
}

const WARN: ReadonlySet<DeskSyncStatus> = new Set(["differences", "interrupted", "console_not_answering", "waiting_for_bridge"])

export function DeskSyncPanel({ bridge }: { bridge: Partial<BridgeStatus> | undefined }) {
    const t = useT()
    const fmt = useFormat()
    const { plan, sync, loading } = useDeskSync()
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const id = setInterval(() => setNow(Date.now()), 10_000)
        return () => clearInterval(id)
    }, [])

    const seen = firestoreDateToMillis(bridge?.lastSeen)
    const status = deskSyncStatus(
        plan,
        sync,
        { lastSeenAgeS: seen == null ? null : Math.max(0, Math.round((now - seen) / 1000)), socketAlive: typeof bridge?.socketAlive === "boolean" ? bridge.socketAlive : null },
        now,
    )
    const at = typeof sync?.at === "number" ? sync.at : null
    const time = at == null ? "" : fmt.date(new Date(at), { hour: "numeric", minute: "2-digit" })
    const diffs = deskDifferences(sync?.items)
    const loads = Array.isArray(sync?.loads) ? (sync!.loads as Array<{ loadId?: unknown; status?: unknown; clamped?: unknown }>) : []
    const error = typeof sync?.error === "string" && sync.error ? sync.error : null

    return (
        <section data-testid="desk-sync-panel" className="bg-card border border-border rounded-[10px] p-4">
            <div className="flex items-center justify-between gap-3">
                <h2 className="text-sm font-bold uppercase tracking-[0.08em] text-muted-foreground">{t("monitor.deskTitle")}</h2>
            </div>
            <p data-testid="desk-sync-status" data-status={loading ? "loading" : status} className={`mt-2 text-sm font-medium ${WARN.has(status) ? "text-caution" : "text-foreground"}`}>
                {loading ? t("monitor.recallLoading") : t(DESK_STATUS_KEYS[status], { time })}
            </p>
            {error && (
                <p data-testid="desk-sync-error" role="alert" className="mt-1 text-sm text-destructive">
                    {t("monitor.deskError", { error })}
                </p>
            )}
            {diffs.length > 0 && (
                <ul data-testid="desk-sync-differences" className="mt-2 space-y-1 text-sm text-muted-foreground">
                    {diffs.map((d) => (
                        <li key={`${d.kind}-${d.n}-${d.field}`}>
                            {t(d.unconfirmed ? "monitor.deskDiffUnread" : "monitor.deskDiff", {
                                where: t(d.kind === "ch" ? "monitor.deskWhereCh" : "monitor.deskWhereBus", { n: d.n }),
                                field: d.field === "color" ? t("monitor.deskFieldColor") : d.field === "name" ? t("monitor.deskFieldName") : d.field,
                                got: d.got,
                                want: d.want,
                            })}
                        </li>
                    ))}
                </ul>
            )}
            {loads.length > 0 && (
                <div className="mt-3">
                    <h3 className="text-xs font-bold uppercase tracking-[0.08em] text-muted-foreground">{t("monitor.deskLoadsTitle")}</h3>
                    <ul data-testid="desk-sync-loads" className="mt-1 space-y-1 text-sm">
                        {loads.map((l, i) => {
                            const bus = loadBusOf(l.loadId)
                            const key = typeof l.status === "string" ? LOAD_KEYS[l.status] : undefined
                            return (
                                <li key={`${String(l.loadId)}-${i}`} data-status={String(l.status)} className="flex justify-between gap-2">
                                    <span>{bus == null ? t("monitor.deskLoadUnknownBus") : t("monitor.mixNumber", { bus })}</span>
                                    <span className="text-muted-foreground">{key ? t(key) : String(l.status)}</span>
                                </li>
                            )
                        })}
                    </ul>
                </div>
            )}
        </section>
    )
}
