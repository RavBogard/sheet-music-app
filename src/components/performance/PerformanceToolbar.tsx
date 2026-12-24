"use client"

import { useState, useMemo, useCallback, useEffect, useRef } from "react"
import { useParams, useRouter } from "next/navigation"
import { useAuth } from "@/lib/auth-context"
import { useMusicStore } from "@/lib/store"
import { Button } from "@/components/ui/button"
import { Sparkles, Loader2, Speaker, ZoomIn, ZoomOut, X, List, Printer, StretchHorizontal, Scan } from "lucide-react"
import { TransposerMenu } from "../music/TransposerMenu"
import { ChordEditBar } from "../music/ChordEditBar"
import { estimateKey, transposeChord } from "@/lib/music-math"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { SetlistDrawer } from "@/components/performance/SetlistDrawer"
import { KeepAwakeToggle } from "@/components/performance/KeepAwakeToggle"
import type { WakeLockError } from "@/hooks/use-wake-lock"
import { MetronomeControl } from "./MetronomeControl"
import { SongNavigation } from "./SongNavigation"
import { TapZonesToggle } from "./TapZonesToggle"
import { LiveViewToggle } from "./LiveViewToggle"
import { QuickMonitorPanel } from "@/components/monitor/QuickMonitorPanel"
import { useMonitorAccess } from "@/hooks/use-monitor-access"
import { useMonitorConnection } from "@/hooks/use-monitor-connection"
import { useFeature } from "@/lib/org/use-feature"
import { cn } from "@/lib/utils"
import { useT } from "@/i18n/client"
import { useChartContentDir } from "@/components/i18n/ChartContent"

/** Wake-lock controls threaded from the parent Perform surface so the
 *  in-chart toolbar can arm "Keep screen on" without exiting back to the
 *  setlist header (C10I1-003 — a deep-linked chart entry left the band with
 *  no reachable wake-lock toggle: the header KeepAwakeToggle is z-stacked
 *  behind this fullscreen overlay. This is the Yizkor screen-timeout
 *  regression class — see use-wake-lock.ts). Sharing the parent's state
 *  keeps the in-chart toggle in sync with the header one. */
export interface PerformanceToolbarWakeLock {
    isActive: boolean
    isSupported: boolean
    onRequest: () => void | Promise<void>
    onRelease: () => void | Promise<void>
    /** M3-001 (cycle-11, 2026-05-28): reactive failure verdict so the
     *  in-chart KeepAwakeToggle can surface its inline alert pill. Optional
     *  — older call sites that don't thread it through fall back to the
     *  prior silent-fail behavior. */
    lastError?: WakeLockError
}

interface PerformanceToolbarProps {
    onHome: () => void
    onMenuOpenChange?: (open: boolean) => void
    onPrint?: () => void
    /**
     * "Print this chart" — desktop-only (Perform mode's iPad target has no
     * use for it; the control renders only in the `lg:` single-row desktop
     * layout below, never the two-row touch layout). Prints ONLY the chart
     * currently open in PDFOverlay, unlike `onPrint` (the whole-setlist
     * `PrintModal`). Absent when the current viewer kind can't be printed
     * (`audio`/`unknown`) — the control simply doesn't render. Rejecting
     * surfaces a visible inline error; never fails silently. See
     * `print-current-chart.ts` for the per-kind routing.
     */
    onPrintChart?: () => Promise<void>
    wakeLock?: PerformanceToolbarWakeLock
}

export function PerformanceToolbar({ onHome, onMenuOpenChange, onPrint, onPrintChart, wakeLock }: PerformanceToolbarProps) {
    const t = useT()
    // Musical key labels ("G#m → A#m +2") are chart content: they keep
    // left-to-right order on a right-to-left page (no attribute on ltr).
    const musicalDir = useChartContentDir()
    const {
        aiState, setAiEnabled, capoFret, transposition, zoom, setZoom, musicXmlKey,
        fitMode, setFitMode
    } = useMusicStore()
    // v70-01-01 Task 3: image-typed charts have no extractable chord data,
    // so transposition + AI-chord editing are unavailable. Disable the
    // transposer popover trigger entirely (it gates both the transpose UI
    // AND the "Edit Chords" entry point inside TransposerMenu) and surface
    // a tooltip explaining why. Constraint #11: keep the control VISIBLE so
    // Daniel can see the option exists.
    const currentType = useMusicStore((s) => s.playbackQueue[s.queueIndex]?.type)
    const isImageChart = currentType === 'image'
    // WS-14: fit-page is PDF-only (text/MusicXML/image viewers ignore fitMode),
    // so the fit-mode toggle is shown only when the current chart is a PDF.
    const isPdfChart = currentType === 'pdf'
    const transposeDisabledReason = t("perform.toolbar.transposeUnavailableImage")
    const { hasAccess: hasMonitorAccess } = useMonitorAccess()
    // Multi-tenant phase 6: the monitor button is the mixer's (crc only).
    const mixerOn = useFeature("mixer")
    const { isBandLeader, isAdmin, isMusician } = useAuth()
    const params = useParams()
    const router = useRouter()
    
    const setlistId = params?.id as string | undefined

    // Establish WebSocket connection immediately so the bridge is
    // ready *before* the user opens the Audio popover (zero latency).
    useMonitorConnection({ enabled: mixerOn })

    // Track which popovers are open to keep bars visible
    const [openPopovers, setOpenPopovers] = useState<Set<string>>(new Set())
    // Separate state for mobile vs desktop transposer — sharing one controlled
    // state across two Radix Popovers causes their dismiss layers to conflict
    // (the hidden breakpoint's portal fires onOpenChange(false) immediately)
    const [transposerOpenMobile, setTransposerOpenMobile] = useState(false)
    const [transposerOpenDesktop, setTransposerOpenDesktop] = useState(false)
    // 2026-05-26 monitor-popup-fullbottom-redesign: monitor popovers now controlled so
    // the in-panel close (×) button can programmatically dismiss. Same dual-state
    // shape as transposer (one per breakpoint) to avoid the hidden-portal dismiss-layer
    // race documented above.
    const [monitorOpenMobile, setMonitorOpenMobile] = useState(false)
    const [monitorOpenDesktop, setMonitorOpenDesktop] = useState(false)

    // "Print this chart" — busy while the render/fetch is in flight (a
    // server-transposed or text/chordpro render can take several seconds),
    // and a visible error on failure. Cleared at the start of every attempt
    // so a stale error doesn't linger next to a successful retry.
    const [isPrintingChart, setIsPrintingChart] = useState(false)
    const [printChartError, setPrintChartError] = useState<string | null>(null)
    const handlePrintChart = useCallback(async () => {
        if (!onPrintChart || isPrintingChart) return
        setPrintChartError(null)
        setIsPrintingChart(true)
        try {
            await onPrintChart()
        } catch (err) {
            setPrintChartError(err instanceof Error ? err.message : t("perform.toolbar.printChartFailed"))
        } finally {
            setIsPrintingChart(false)
        }
    }, [onPrintChart, isPrintingChart, t])

    const trackPopover = useCallback((id: string, open: boolean) => {
        setOpenPopovers(prev => {
            const next = new Set(prev)
            if (open) next.add(id)
            else next.delete(id)
            return next
        })
    }, [])

    // Notify parent of menu state
    useEffect(() => {
        onMenuOpenChange?.(openPopovers.size > 0)
    }, [openPopovers.size, onMenuOpenChange])

    // Detected key for button display. PDF AI-chord path stays authoritative
    // when populated; MusicXML's native first-measure key is the fallback so
    // the toolbar label + capo badge light up for MusicXML charts that have
    // no AI overlay. (Parallel of TransposerMenu's detectedKey fallback —
    // both surfaces feed off this same store slot.)
    const detectedKey = useMemo(() => {
        const chords = Object.values(aiState.pageData).flatMap(
            p => p.chords.map((c: { originalText?: string; text: string }) => c.originalText || c.text)
        )
        const aiEstimate = chords.length === 0 ? null : estimateKey(chords)
        return aiEstimate ?? musicXmlKey ?? null
    }, [aiState.pageData, musicXmlKey])

    // Transposer button label.
    // M3-004 (cycle-11, 2026-05-28): the label now ALWAYS surfaces the
    // current transposition offset as a signed token (`+0` / `+2` / `-3`)
    // so a musician can read state from the button without opening the
    // popover. Prior format showed only the key delta (`G#m → A#m`) which
    // hid whether the chart was at +0 or still at +2 from a prior song.
    // Acceptance criteria: transpose=0 → text contains "+0"; transpose=+2
    // from G#m → text contains "+2" AND the delta.
    const signedOffset = useMemo(
        () => `${transposition >= 0 ? "+" : ""}${transposition}`,
        [transposition],
    )
    // `compact` is the touch-layout label; `caps` the desktop one (written in
    // capitals). UI words come from the catalogue in both cases; only the
    // musical part (key names + offset, data — never translated) is
    // upper-cased in code, exactly as before.
    const buttonLabel = useMemo((): { compact: string; caps: string; musical: boolean } => {
        if (aiState.scanningPages.length > 0) {
            return { compact: t("perform.toolbar.scan"), caps: t("perform.toolbar.scanCaps"), musical: false }
        }
        if (capoFret !== null && capoFret > 0 && detectedKey) {
            return {
                compact: t("perform.capo", { fret: capoFret }),
                caps: t("perform.toolbar.capoCaps", { fret: capoFret }),
                musical: false,
            }
        }
        let musical = signedOffset
        if (transposition !== 0 && detectedKey) {
            musical = `${detectedKey} → ${transposeChord(detectedKey, transposition)} ${signedOffset}`
        } else if (transposition === 0 && detectedKey) {
            musical = `${detectedKey} ${signedOffset}`
        }
        return { compact: musical, caps: musical.toUpperCase(), musical: true }
    }, [aiState.scanningPages.length, capoFret, transposition, detectedKey, signedOffset, t])

    // M3-004 peripheral cue: when the chart is transposed away from +0 the
    // button gets a stronger primary-tinted pill accent so the band can
    // read the active-transposition state from peripheral vision (vs the
    // prior aiState-only highlight which lit up just from opening the menu).
    const isTransposed = transposition !== 0

    // ── Shared sub-components ──

    // ── Shared sub-components ──

    const zoomControls = (compact = false) => (
        <div className={cn(
            // C10I1-001: container holds the ≥44px (h-11) zoom buttons + p-1 on
            // both branches now, so h-12 unified (was h-11 non-compact → clipped
            // the bumped buttons).
            "flex items-center bg-muted/50 border border-border/10 rounded-xl p-1 gap-1 h-12"
        )}>
            <Button
                variant="ghost" size="icon"
                onClick={() => setZoom(Math.max(0.5, zoom - 0.1))}
                className={cn(
                    // C10I1-001: ≥44px (h-11 w-11) on all viewports — was h-10
                    // (40px) on the non-compact/desktop+iPad-landscape branch.
                    "text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg h-11 w-11"
                )}
                aria-label={t("perform.toolbar.zoomOut")}
            >
                <ZoomOut className="h-5 w-5" />
            </Button>
            {/* v11.5-02-04 (H1): the zoom-% readout doubles as a reset —
                tapping snaps the current chart back to its active fit baseline
                (setZoom(1), which clears this chart's per-device calibration).
                ≥44px touch target (h-11/min-w-11) + ghost hover so it reads as
                tappable without shifting layout.
                v11.6-02-05 (WS-18): the percentage is now ALWAYS visible (was
                `hidden md:inline`, which collapsed to a bare "/" on iPad so the
                band couldn't read the current zoom). `tabular-nums` + fixed-width
                span keeps the layout stable across 90%/100%/110%.
                v11.6-02-05 (WS-26): honest aria-label/title — this resets to 100%;
                the width↔page FIT choice is the separate toggle beside it. */}
            <Button
                variant="ghost"
                onClick={() => setZoom(1)}
                aria-label={t("perform.toolbar.resetZoomAria")}
                title={t("perform.toolbar.resetZoomTitle")}
                className={cn(
                    "font-medium text-foreground text-center flex items-center justify-center cursor-pointer rounded-lg hover:bg-muted hover:text-foreground h-11 min-w-11 px-1 text-xs"
                )}
            >
                <span className="tabular-nums w-11 text-center">{Math.round(zoom * 100)}%</span>
            </Button>
            <Button
                variant="ghost" size="icon"
                // WAVE1 Bug 4: never DECREASE on a zoom-in tap. TextScoreViewer's
                // own control bar reaches 3.0 (its 11-15px font clamp needs the
                // headroom) and writes the same store slot, so a bare
                // Math.min(2.0, ...) would snap 2.5 down to 2.0 — a "+" button
                // that shrinks the chart. Zoom out still steps down normally.
                onClick={() => setZoom(Math.max(zoom, Math.min(2.0, zoom + 0.1)))}
                className={cn(
                    // C10I1-001: ≥44px (h-11 w-11) on all viewports.
                    "text-muted-foreground hover:text-foreground hover:bg-muted rounded-lg h-11 w-11"
                )}
                aria-label={t("perform.toolbar.zoomIn")}
            >
                <ZoomIn className="h-5 w-5" />
            </Button>
            {/* WS-14 / WS-26: fit-mode toggle (PDF only). 'width' fills the
                container width (portrait pages overflow below the fold in
                landscape); 'page' fits the whole page in the viewport height so
                a portrait chart is fully readable in landscape. The icon shows
                the ACTIVE mode; the aria-label states the ACTION. A primary tint
                in 'page' mode is the peripheral cue that fit-page is engaged
                (mirrors the transpose button's active-state pattern). */}
            {isPdfChart && (
                <Button
                    variant="ghost" size="icon"
                    onClick={() => setFitMode(fitMode === 'width' ? 'page' : 'width')}
                    aria-label={fitMode === 'width' ? t("perform.toolbar.fitPageAria") : t("perform.toolbar.fitWidthAria")}
                    title={fitMode === 'width' ? t("perform.toolbar.fitPageTitle") : t("perform.toolbar.fitWidthTitle")}
                    className={cn(
                        "rounded-lg h-11 w-11",
                        fitMode === 'page'
                            ? "text-primary bg-primary/15 hover:bg-primary/25"
                            : "text-muted-foreground hover:text-foreground hover:bg-muted"
                    )}
                >
                    {fitMode === 'width'
                        ? <StretchHorizontal className="h-5 w-5" />
                        : <Scan className="h-5 w-5" />}
                </Button>
            )}
        </div>
    )



    const monitorPopover = (
        id: string,
        openState: boolean,
        setOpenState: (open: boolean) => void,
        compact = false,
        side: "top" | "left" = "top"
    ) => (
        <Popover open={openState} onOpenChange={(open) => { setOpenState(open); trackPopover(id, open) }}>
            <PopoverTrigger asChild>
                <Button variant="ghost" className={cn(
                    "rounded-xl fluid-interaction glass-card text-foreground/80 hover:text-foreground flex items-center justify-center",
                    compact ? "h-11 w-11 md:w-auto md:px-3 overflow-hidden text-xs font-semibold gap-1.5" : "h-11 px-4 text-xs font-bold gap-2 group"
                )} aria-label={t("perform.toolbar.monitorAria")}>
                    <Speaker className={compact ? "h-4 w-4 md:h-3.5 md:w-3.5 shrink-0" : "h-3.5 w-3.5 shrink-0"} />
                    <span className="hidden md:inline">{compact ? t("perform.toolbar.monitor") : t("perform.toolbar.monitorCaps")}</span>
                </Button>
            </PopoverTrigger>
            {/* 2026-05-26 monitor-popup-fullbottom-redesign (coder-5): popup spans the FULL
                bottom-third of the chart viewport (w-screen + h-[33vh]) so faders get real
                horizontal room on iPad portrait (820×1180). align="center" + collisionPadding=0
                lets Radix Floating UI clamp the 100vw content to left:0 inside the viewport. */}
            <PopoverContent
                className="w-screen max-w-[100vw] h-[33vh] min-h-[280px] max-h-[420px] p-0 bg-popover border-x border-t border-b-0 border-border rounded-t-2xl rounded-b-none"
                align={side === "left" ? "start" : "center"}
                side={side}
                sideOffset={4}
                collisionPadding={0}
            >
                {hasMonitorAccess ? (
                    <QuickMonitorPanel onClose={() => setOpenState(false)} />
                ) : (
                    <div className="flex h-full items-center justify-center text-xs text-muted-foreground/60 px-4 py-6">{t("perform.toolbar.noMonitor")}</div>
                )}
            </PopoverContent>
        </Popover>
    )

    const transposerPopover = (
        openState: boolean,
        setOpenState: (open: boolean) => void,
        id: string,
        compact = false,
        side: "top" | "left" = "top"
    ) => {
        // v70-01-01 Task 3: when current chart is an image, render the
        // trigger as a disabled, tooltip-bearing button outside the Popover
        // entirely. Wrapping inside the Popover with onOpenChange-suppression
        // would still allow Radix to enter the open state momentarily; this
        // is cleaner and guarantees no popover menu can ever appear for
        // image charts. Native `title=` is the iPad long-press / hover
        // floor (the project does not yet have a shadcn Tooltip primitive
        // installed; carry-forward note in the SUMMARY).
        if (isImageChart) {
            return (
                <Button
                    variant="ghost"
                    type="button"
                    aria-disabled="true"
                    aria-label={transposeDisabledReason}
                    title={transposeDisabledReason}
                    onClick={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                    }}
                    className={cn(
                        "rounded-xl font-semibold flex items-center select-none",
                        compact
                            ? "h-11 px-3 text-xs gap-1.5"
                            : "h-11 px-4 text-xs font-bold gap-2 min-w-[100px] justify-center",
                        "glass-card text-foreground/80 opacity-50 cursor-not-allowed",
                        "hover:bg-transparent hover:text-foreground/80",
                    )}
                >
                    <Sparkles
                        className={cn("shrink-0", compact ? "h-4 w-4" : "h-3.5 w-3.5")}
                        aria-hidden="true"
                    />
                    <span className="truncate">
                        {compact ? t("perform.toolbar.transpose") : t("perform.toolbar.transposeCaps")}
                    </span>
                </Button>
            )
        }
        return (
            <Popover open={openState} onOpenChange={(open) => {
                setOpenState(open)
                trackPopover(id, open)
                if (open && !aiState.isEnabled) setTimeout(() => setAiEnabled(true), 0)
            }}>
                <PopoverTrigger asChild>
                    <Button
                        variant="ghost"
                        data-testid={compact ? "transpose-trigger-mobile" : "transpose-trigger-desktop"}
                        data-transposed={isTransposed ? "true" : "false"}
                        className={cn(
                            "rounded-xl font-semibold fluid-interaction flex items-center",
                            compact
                                ? "h-11 px-3 text-xs gap-1.5"
                                : "h-11 px-4 text-xs font-bold gap-2 min-w-[100px] justify-center",
                            // M3-004 peripheral cue priority: an active
                            // transposition (`+N != 0`) wins over the
                            // aiState-enabled tint, since transposition
                            // changes carry musical state the band MUST
                            // read at a glance. Falls back to the AI-on
                            // brand tint, then to the idle glass-card.
                            isTransposed
                                ? "bg-primary text-primary-foreground border border-primary shadow-lg shadow-primary/30"
                                : aiState.isEnabled
                                ? "bg-brand border border-brand/50 text-foreground shadow-lg shadow-brand/20"
                                : "glass-card text-foreground/80 hover:text-foreground"
                        )}
                    >
                        {aiState.scanningPages.length > 0 ? (
                            <Loader2 className={cn("animate-spin shrink-0", compact ? "h-4 w-4" : "h-3.5 w-3.5")} />
                        ) : (
                            <Sparkles className={cn("shrink-0", compact ? "h-4 w-4" : "h-3.5 w-3.5")} />
                        )}
                        <span className="truncate" {...(buttonLabel.musical ? musicalDir : {})}>
                            {compact ? buttonLabel.compact : buttonLabel.caps}
                        </span>
                    </Button>
                </PopoverTrigger>
                <PopoverContent className="w-80 max-w-[85vw] p-0 bg-popover border-border" align={side === "left" ? "start" : "end"} side={side}>
                    <TransposerMenu onRequestClose={() => setOpenState(false)} />
                </PopoverContent>
            </Popover>
        )
    }

    // ── BOTTOM BAR LAYOUT (all viewports) ──
    return (
        <div className="material-thick border-t-0 shrink-0 pb-safe shadow-2xl">

            {/* ── TOUCH DEVICES (Mobile & Tablet): Two-row layout (< lg) ── */}
            <div className="lg:hidden w-full">

                {/* Row 1 (top): Evenly Spaced - Zoom | BPM | Transpose | Monitor */}
                <div className="w-full h-14 flex items-center justify-between px-3 border-b border-brand/10">
                    {zoomControls(true)}
                    <MetronomeControl />
                    {transposerPopover(transposerOpenMobile, setTransposerOpenMobile, 'transposer', true, 'top')}
                    {mixerOn && monitorPopover('tools', monitorOpenMobile, setMonitorOpenMobile, true)}
                    {/* PERF-05: per-device "Tap edges to turn pages" switch. */}
                    <TapZonesToggle />
                    <LiveViewToggle />
                    {/* C10I1-003: in-chart "Keep screen on" — reachable on the
                        iPad-portrait two-row toolbar (the header toggle is
                        z-stacked behind this overlay on a deep-linked entry). */}
                    {wakeLock && (
                        <KeepAwakeToggle
                            isActive={wakeLock.isActive}
                            isSupported={wakeLock.isSupported}
                            onRequest={wakeLock.onRequest}
                            onRelease={wakeLock.onRelease}
                            lastError={wakeLock.lastError}
                        />
                    )}
                </div>

                {/* Row 2 (bottom): Home | Song Navigation (flex-center, never covered) | Setlist */}
                {/* v45-emergency: swapped absolute-center for flex-based layout. Absolute
                    positioning meant LEFT/RIGHT blocks could visually overlap the centered
                    SongNavigation when content exceeded expected widths, covering the
                    chart prev/next arrows. flex + min-w-0 + shrink-0 prevents overlap. */}
                <div className="w-full h-14 flex items-center gap-2 px-2">
                    {/* Far Left: Exit X */}
                    <div className="shrink-0">
                        <Button variant="ghost" onClick={onHome} aria-label={t("perform.toolbar.exit")} title={t("perform.toolbar.exitTitle")} data-testid="perform-exit-mobile" className="h-12 min-w-12 px-4 glass-card text-foreground/80 hover:text-foreground fluid-interaction rounded-xl flex items-center gap-2">
                            <X className="h-5 w-5" aria-hidden="true" />
                            <span className="text-xs font-bold uppercase tracking-wider hidden sm:inline">{t("perform.toolbar.exit")}</span>
                        </Button>
                    </div>

                    {/* Center: Song Navigation — flex-1 + min-w-0 so it shrinks rather than overlaps */}
                    <div className="flex-1 flex justify-center min-w-0">
                        <SongNavigation />
                    </div>

                    {/* Far Right: Setlist Drawer */}
                    <div className="shrink-0 flex items-center gap-1">
                        <SetlistDrawer />
                    </div>
                </div>
            </div>

            {/* ── DESKTOP: Single row (≥ lg) ── */}
            {/* v45-emergency: LEFT/RIGHT were pinned to w-1/4 (~341px on 1366, ~256px on
                1024) but actual content (~380-400px each) overflowed into the absolute-
                centered SongNavigation, visually covering chart prev/next. Switched to
                flex-based: LEFT/RIGHT shrink-0 (content width), CENTER flex-1 min-w-0
                (takes remaining, shrinks SongNavigation title before chevrons). */}
            <div className="hidden lg:flex w-full h-16 items-center gap-4 px-6">

                {/* LEFT: System & Navigation */}
                <div className="flex items-center gap-3 shrink-0">
                    <Button variant="ghost" onClick={onHome} className="h-11 px-4 glass-card text-foreground/80 hover:text-foreground fluid-interaction rounded-xl flex items-center gap-2" title={t("perform.toolbar.exitTitle")}>
                        <X className="h-5 w-5" />
                        <span className="text-xs font-bold uppercase tracking-wider">{t("perform.toolbar.exit")}</span>
                    </Button>

                    {/* Scale Controls */}
                    {zoomControls(false)}

                    {/* "Print this chart" — desktop-only (this whole row is
                        `hidden lg:flex`), next to the zoom controls it shares
                        a visual home with. Rendered only when PDFOverlay
                        determined the current chart's viewer kind can print
                        (excludes audio/unknown). */}
                    {onPrintChart && (
                        <div className="relative inline-flex">
                            <Button
                                variant="ghost" size="icon"
                                onClick={handlePrintChart}
                                disabled={isPrintingChart}
                                aria-label={isPrintingChart ? t("perform.toolbar.printingChart") : t("perform.toolbar.printChart")}
                                aria-describedby={printChartError ? "print-chart-error" : undefined}
                                title={t("perform.toolbar.printChart")}
                                className={cn(
                                    "rounded-lg h-11 w-11 cursor-pointer",
                                    "text-muted-foreground hover:text-foreground hover:bg-muted",
                                    isPrintingChart && "cursor-wait",
                                    printChartError && "text-destructive hover:text-destructive",
                                )}
                            >
                                {isPrintingChart ? (
                                    <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
                                ) : (
                                    <Printer className="h-5 w-5" aria-hidden="true" />
                                )}
                            </Button>
                            {/* Visible failure alert — spatially anchored above
                                the button (mirrors KeepAwakeToggle's M3-001
                                inline alert pill) so a failed print is never
                                silent. */}
                            {printChartError && (
                                <div
                                    id="print-chart-error"
                                    role="alert"
                                    data-testid="print-chart-error"
                                    className="absolute bottom-full start-0 mb-2 z-50 w-56 whitespace-normal rounded-md border border-destructive/40 bg-destructive/95 px-2.5 py-1.5 text-xs font-medium text-destructive-foreground shadow-lg"
                                >
                                    {printChartError}
                                </div>
                            )}
                        </div>
                    )}

                    <SetlistDrawer />
                </div>

                {/* CENTER: Song Navigation — flex-1 + min-w-0 so it shrinks, never overlaps */}
                <div className="flex-1 flex justify-center min-w-0">
                    <SongNavigation />
                </div>

                {/* RIGHT: Tools + Transposer */}
                <div className="flex items-center justify-end gap-3 shrink-0">

                    {/* C10I1-003: in-chart "Keep screen on" so a deep-linked
                        chart entry (iPad landscape ≥ lg) can arm the wake-lock
                        without exiting to the setlist header. Shares the
                        parent's wake-lock state. */}
                    {wakeLock && (
                        <KeepAwakeToggle
                            isActive={wakeLock.isActive}
                            isSupported={wakeLock.isSupported}
                            onRequest={wakeLock.onRequest}
                            onRelease={wakeLock.onRelease}
                            lastError={wakeLock.lastError}
                        />
                    )}

                    {/* PERF-05: per-device "Tap edges to turn pages" switch. */}
                    <TapZonesToggle />
                    <LiveViewToggle />

                    {/* Monitor Mix popover */}
                    {mixerOn && monitorPopover('tools-desktop', monitorOpenDesktop, setMonitorOpenDesktop, false)}

                    <div className="w-px h-8 bg-border/50" />

                    {/* Metronome — BPM input collapses first per v45-emergency AC-2 */}
                    <div className="flex items-center">
                        <MetronomeControl />
                    </div>

                    {/* Transposer */}
                    {transposerPopover(transposerOpenDesktop, setTransposerOpenDesktop, 'transposer-desktop', false)}
                </div>
            </div>

            {/* Chord edit floating bar */}
            <ChordEditBar />
        </div>
    )
}
