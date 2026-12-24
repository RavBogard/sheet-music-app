"use client"

import { useState, useEffect, useRef, useCallback } from "react"
import dynamic from "next/dynamic"
import { SetlistTrack } from "@/types/models"
import { PerformanceToolbar, type PerformanceToolbarWakeLock } from "./PerformanceToolbar"
import { TempoFlash } from "./TempoFlash"
import { useMusicStore, QueueItem } from "@/lib/store"
import { useLibraryStore } from "@/lib/library-store"
import { toQueueItem } from "@/lib/queue-utils"
import { SectionErrorBoundary } from "@/components/ui/SectionErrorBoundary"
import { LiveDirectorGesture } from "./LiveDirectorGesture"
import { resolveViewerKind } from "./resolveViewerKind"
import { printCurrentChart, currentDisplayedPreferFlats } from "./print-current-chart"
import { useChartContentDir } from "@/components/i18n/ChartContent"
import { useI18n, useReadingDirection } from "@/i18n/client"
import { ChartNoteStrip } from "./ChartNoteStrip"
import { useEdgeTapZones } from "./use-edge-tap-zones"
import { useDeviceTranspositionPrefs } from "@/hooks/use-musician-transposition"
import { useModalSurface } from "./use-modal-surface"
import { useChartKeyScroll } from "./use-chart-key-scroll"
import { displayChartTitle } from "@/lib/format/chart-title"
// Shared import sites with the Perform warm-up: same chunks offline (PR #48 S1).
import {
    loadAudioViewer,
    loadImageScoreViewer,
    loadPDFViewer,
    loadSmartScoreViewer,
    loadTextScoreViewer,
} from "@/lib/perform-chart-loaders"
const PrintModal = dynamic(() => import("@/components/setlist/PrintModal").then(m => m.PrintModal), { ssr: false })

// Dynamically import PDFViewer to avoid SSR worker issues (per RESEARCH.md Pitfall 1)
const PDFViewer = dynamic(
    () => loadPDFViewer().then((mod) => mod.PDFViewer),
    { ssr: false }
)

// Dynamically import SmartScoreViewer for MusicXML rendering (matching PDFViewer pattern)
const SmartScoreViewer = dynamic(
    () => loadSmartScoreViewer().then((mod) => mod.SmartScoreViewer),
    { ssr: false }
)

const TextScoreViewer = dynamic(
    () => loadTextScoreViewer().then((mod) => mod.TextScoreViewer),
    { ssr: false }
)

// v70-01: image-chart support (PNG/JPEG/HEIC).
// Disabled SSR matches the other viewer dynamic imports.
const ImageScoreViewer = dynamic(
    () => loadImageScoreViewer().then((mod) => mod.ImageScoreViewer),
    { ssr: false }
)

// audio-viewer-f7 (2026-05-24): audio-bond first-class viewer. Closes the
// "track.type:'song' + .mp3 fileId → 404 via PDFViewer" silent failure
// — see AudioViewer.tsx header for the full story.
const AudioViewer = dynamic(
    () => loadAudioViewer().then((mod) => mod.AudioViewer),
    { ssr: false }
)

export interface PDFOverlayProps {
    track: SetlistTrack
    tracks: SetlistTrack[]
    currentIndex: number
    onClose: () => void
    onNavigate: (index: number) => void
    isPublicView: boolean
    /**
     * Whether the live-director long-press gesture is active on this chart
     * surface. Mirrors `useSetlistPerformance().isLeader` (= isAdmin ||
     * isBandLeader). When `true` AND `setlistId` is known, a ~500ms hold on
     * the chart area opens the live-director action sheet
     * (change-key / swap-chart / insert-song).
     */
    isLeader?: boolean
    /** Parent setlist id — required for `isLeader` gesture to mount (insert
     *  writes need it). */
    setlistId?: string
    /** Wake-lock controls from the parent Perform surface, threaded to the
     *  toolbar so "Keep screen on" is reachable from inside the chart overlay
     *  (C10I1-003). Optional in the type, but BOTH perform routes now pass it:
     *  `/perform/[fileId]` used to omit it, which left the single-chart route
     *  with no keep-alive and no on-screen affordance at all (fixed
     *  2026-08-31 — it reads the shared lock via `useKeepAwake()`). */
    wakeLock?: PerformanceToolbarWakeLock
}

/**
 * A setlist row is queue-navigable iff it has a bound chart, REGARDLESS of
 * `type`. Prayer/reading rows (`type !== 'song'`) that carry a fileId are
 * openable charts — `SetlistRow` deliberately makes them tappable — so they
 * MUST be members of the performance queue. Excluding them (the old
 * `t.fileId && (!t.type || t.type === 'song')` filter) made `queueStart`
 * resolve to -1 → `Math.max(0,-1)=0` → the sync effect navigated the musician
 * to song 1 the instant they tapped a bonded prayer row (WS-01). The queue is
 * used only for next/prev indexing, prefetch, and TempoFlash — the chart bytes
 * always render from the `track` prop's real fileId, so a queue item's
 * synthetic `flow-N` id (toQueueItem, for fileId-less rows) is irrelevant here.
 */
const hasChart = (t: SetlistTrack) => !!t.fileId

export interface IndexedTrack {
    track: SetlistTrack
    /** Position of this row in the full setlist (NOT the queue). */
    setlistIndex: number
}

/**
 * The performance queue members: every row with a bound chart, paired with its
 * setlist index. Single source of truth shared by all three queue effects so
 * they can never diverge on membership again (the WS-01 root cause was three
 * copies of the same filter).
 */
export function performQueueMembers(tracks: SetlistTrack[]): IndexedTrack[] {
    return tracks
        .map((track, setlistIndex) => ({ track, setlistIndex }))
        .filter(({ track }) => hasChart(track))
}

/**
 * Resolve the queue start index for a (re)build. Returns the queue position of
 * the row at `currentIndex`. When that row is absent from the queue — a
 * live-director insert/swap/reorder removed or replaced the follower's current
 * row (WS-09) — return the existing `currentQueueIndex` clamped into range
 * INSTEAD of snapping to 0, so the follower is never yanked off their chart.
 */
export function resolveQueueStart(
    members: IndexedTrack[],
    currentIndex: number,
    currentQueueIndex: number,
): number {
    const queueStart = members.findIndex(({ setlistIndex }) => setlistIndex === currentIndex)
    if (queueStart >= 0) return queueStart
    return Math.min(Math.max(0, currentQueueIndex), Math.max(0, members.length - 1))
}

/**
 * Full-screen PDF takeover overlay for the performance view.
 *
 * Uses the full PerformanceToolbar (transpose, zoom, metronome, monitor) —
 * same experience as opening a chart from the library.
 *
 * PERF-05: edge tap zones turn pages on the chart scroll container (one
 * wrapper for every viewer; see `use-edge-tap-zones.ts`). PERF-11: the row's
 * note and Vocal Lead stay visible in a slim strip above the chart. PERF-14:
 * a signed-out device remembers its own transposition per chart.
 *
 * Layout: PDF stacked above bottom toolbar on all viewports.
 *
 * The setlist DOM stays mounted underneath (fixed positioning) so scroll
 * position is preserved when the overlay closes (per RESEARCH.md Pitfall 3).
 */
export function PDFOverlay({
    track,
    tracks,
    currentIndex,
    onClose,
    onNavigate,
    isPublicView,
    isLeader = false,
    setlistId: setlistIdProp,
    wakeLock,
}: PDFOverlayProps) {
    const { t, isRtl } = useI18n()
    // Phase 7: the chart area (the scroller around the viewers) keeps
    // left-to-right direction on a right-to-left page — chart pages, chord
    // lines and horizontal scroll start never flip. The toolbar below is
    // chrome and mirrors with the page. Empty object on ltr (DOM unchanged).
    const chartDir = useChartContentDir()
    const setQueue = useMusicStore(s => s.setQueue)
    const queueIndex = useMusicStore(s => s.queueIndex)
    const prevQueueIndexRef = useRef(queueIndex)
    const [showTempoFlash, setShowTempoFlash] = useState(false)

    // Show tempo flash on initial mount and when queueIndex changes
    useEffect(() => {
        const currentTrack = useMusicStore.getState().playbackQueue[queueIndex]
        if (currentTrack?.bpm && currentTrack.bpm > 0) {
            setShowTempoFlash(true)
        } else {
            setShowTempoFlash(false)
        }
    }, [queueIndex])

    // Build playback queue from setlist tracks (only songs with fileIds)
    // Map track indices so we can translate between queue and setlist positions
    const trackIds = tracks.map(t => t.fileId || t.title).join(',')
    useEffect(() => {
        const songTracks = performQueueMembers(tracks)

        const queueItems: QueueItem[] = songTracks.map(({ track: t, setlistIndex: i }) =>
            toQueueItem(t, i)
        )

        // WS-09: resolveQueueStart preserves the follower's current chart when
        // a live-director edit removed/replaced their row (queueStart -1)
        // instead of snapping to song 1. When it returns the unchanged
        // queueIndex, the queueIndex→setlist sync effect early-returns (no
        // spurious onNavigate).
        const safeStart = resolveQueueStart(
            songTracks,
            currentIndex,
            useMusicStore.getState().queueIndex,
        )

        setQueue(queueItems, safeStart, undefined, undefined)
    // Re-init queue when tracks change (identity-based, not just length)
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [trackIds])

    // Sync currentIndex → queueIndex when parent navigates (e.g., from setlist view)
    useEffect(() => {
        const songTracks = performQueueMembers(tracks)
        const queuePos = songTracks.findIndex(({ setlistIndex }) => setlistIndex === currentIndex)
        if (queuePos >= 0 && queuePos !== queueIndex) {
            useMusicStore.getState().setQueue(
                useMusicStore.getState().playbackQueue,
                queuePos,
                undefined,
                undefined
            )
        }
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentIndex])

    // When toolbar navigates (queueIndex changes), translate back to setlist index
    useEffect(() => {
        if (queueIndex === prevQueueIndexRef.current) return
        prevQueueIndexRef.current = queueIndex

        const songTracks = performQueueMembers(tracks)

        if (queueIndex >= 0 && queueIndex < songTracks.length) {
            const setlistIndex = songTracks[queueIndex].setlistIndex
            if (setlistIndex !== currentIndex) {
                onNavigate(setlistIndex)
            }
        }
    }, [queueIndex, tracks, currentIndex, onNavigate])

    // Lock body scroll while overlay is open (per RESEARCH.md Pitfall 3)
    useEffect(() => {
        const prev = document.body.style.overflow
        document.body.style.overflow = "hidden"
        return () => {
            document.body.style.overflow = prev
        }
    }, [])

    // Determine the viewer kind via the shared resolver. See
    // `resolveViewerKind.ts` for the full priority stack — library_index
    // `mimeType` wins, then library_index `name` extension (the
    // octet-stream MusicXML and legacy-audio rescue tier), then per-track
    // signals, then `'unknown'` (explicit fallback UI instead of silent
    // PDFViewer-404; the Adon Olam shape). [[project_track_mimetype_gotcha]]
    const libraryRow = useLibraryStore(s =>
        track.fileId ? s.allFiles.find(f => f.id === track.fileId) : undefined,
    )
    const fileViewerKind = resolveViewerKind(track, libraryRow)
    // Live view: a PDF or image chart with a MusicXML source beside it opens
    // from that source when this device has the switch on. The PDF is the
    // default and the fallback: a source that fails to load drops back to it.
    const liveViewEnabled = useMusicStore(s => s.liveViewEnabled)
    const [liveFailedFor, setLiveFailedFor] = useState<string | null>(null)
    const liveView =
        liveViewEnabled &&
        !!track.fileId &&
        libraryRow?.hasSource === true &&
        (fileViewerKind === 'pdf' || fileViewerKind === 'image') &&
        liveFailedFor !== track.fileId
    const viewerKind = liveView ? 'musicxml' : fileViewerKind

    // Network URL for the chart bytes. PDFViewer is handed THIS directly (see the
    // render branch below) — its loader is IDB-first: it extracts the fileId from
    // the `/api/drive/file/<id>` shape and resolves the cached bytes straight into a
    // Uint8Array, only hitting the network on a cache miss. So the PDF path needs
    // NO blob: object URL.
    //
    // ⚠️ webkit-pdf-reload-fix (R1 Finding B, 2026-05-22): the PDF path used to be
    // routed through `fileUrl` (a `blob:` object URL created from the IDB blob).
    // PDFViewer then `fetch()`ed that blob: URL — and iPad/iOS WebKit intermittently
    // fails a fetch of a freshly-created object URL with "Load failed" on the first
    // tap, surfacing as "Failed to load PDF" (no /api/drive/file request; self-heals
    // on Retry). Handing PDFViewer the network URL and letting its IDB-first loader
    // resolve the cached bytes removes the blob: round-trip and the race entirely.
    const networkUrl = track.fileId ? `/api/drive/file/${track.fileId}` : ""

    // `fileUrl` (a cached-blob object URL, or the network URL on miss) is now ONLY
    // for ImageScoreViewer (`<img src>` the URL directly, NO IDB fallback — the
    // blob: URL is its offline path). SmartScore/Text/Audio self-resolve IDB-first
    // by fileId and no longer ride this pipe (WS-10 / F-1 / audio-viewer-f7).
    // Start EMPTY (not networkUrl): if we seeded with networkUrl, an offline open
    // would fire a doomed network fetch BEFORE the cached blob resolves. The viewers
    // guard on `fileUrl && <Viewer/>`, so "" renders nothing for the one tick until
    // resolve() picks the blob (offline-safe) or the network URL (online, uncached).
    const [fileUrl, setFileUrl] = useState<string>("")
    useEffect(() => {
        let cancelled = false
        let objectUrl: string | null = null
        async function resolve() {
            if (!track.fileId) { setFileUrl(""); return }
            const { getFile } = await import("@/lib/offline-idb")
            const blob = await getFile(track.fileId)
            if (cancelled) return
            if (blob) {
                objectUrl = URL.createObjectURL(blob)
                setFileUrl(objectUrl)
            } else {
                setFileUrl(networkUrl)
            }
        }
        resolve()
        return () => {
            cancelled = true
            if (objectUrl) URL.revokeObjectURL(objectUrl)
        }
    }, [track.fileId, networkUrl])

    // Prefetch the next 2 PDFs in the background
    const prefetchedRef = useRef(new Set<string>())
    useEffect(() => {
        const queue = useMusicStore.getState().playbackQueue
        if (!queue || queue.length === 0) return

        // Get the next 2 files
        const nextFiles = [
            queue[queueIndex + 1]?.fileId,
            queue[queueIndex + 2]?.fileId
        ].filter(Boolean) as string[]

        if (nextFiles.length === 0) return

        // Delay prefetching slightly so we don't steal bandwidth from the current PDF
        const controller = new AbortController()
        const prefetchTimer = setTimeout(() => {
            if ('requestIdleCallback' in window) {
                window.requestIdleCallback(() => doPrefetch(nextFiles))
            } else {
                doPrefetch(nextFiles)
            }
        }, 1000)

        const doPrefetch = async (fileIds: string[]) => {
            if (controller.signal.aborted) return
            const { hasFile, putFile } = await import("@/lib/offline-idb")
            for (const id of fileIds) {
                if (controller.signal.aborted) return
                if (prefetchedRef.current.has(id)) continue
                prefetchedRef.current.add(id)
                try {
                    if (await hasFile(id)) continue
                    const res = await fetch(`/api/drive/file/${id}`, { signal: controller.signal })
                    if (!res.ok) { prefetchedRef.current.delete(id); continue }
                    const blob = await res.blob()
                    if (controller.signal.aborted) return
                    if (blob && blob.size > 0) await putFile(id, blob)
                } catch (e) {
                    if ((e as Error).name === 'AbortError') return
                    prefetchedRef.current.delete(id)
                }
            }
        }

        return () => {
            clearTimeout(prefetchTimer)
            controller.abort()
        }
    }, [queueIndex])

    // Track menu open state to keep toolbar visible
    const [menuOpen, setMenuOpen] = useState(false)
    const [showPrintModal, setShowPrintModal] = useState(false)

    // PERF-14: signed-out devices keep their own transposition per chart.
    useDeviceTranspositionPrefs()

    // PERF-05: edge tap zones on the chart scroll container. Suppressed while
    // a toolbar popover, the print sheet, the leader's action sheet (any open
    // dialog) or chord editing owns the screen. The leader long-press needs a
    // 500ms hold; a tap is at most 300ms, so the two never collide.
    const tapZonesEnabled = useMusicStore(s => s.tapZonesEnabled)
    const { isRtl: readingRtl } = useReadingDirection()
    const suppressRef = useRef({ menuOpen, showPrintModal })
    useEffect(() => { suppressRef.current = { menuOpen, showPrintModal } }, [menuOpen, showPrintModal])
    const isChartSuppressed = () =>
        suppressRef.current.menuOpen ||
        suppressRef.current.showPrintModal ||
        useMusicStore.getState().isEditingChords ||
        (typeof document !== "undefined" &&
            document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]') !== null)
    const edgeTapRef = useEdgeTapZones({
        enabled: tapZonesEnabled,
        isRtl: readingRtl,
        viewerKind,
        isSuppressed: isChartSuppressed,
        onNextChart: () => { useMusicStore.getState().nextSong() },
        onPreviousChart: () => { useMusicStore.getState().prevSong() },
    })

    // The overlay is a modal dialog for keyboard and screen-reader users: the
    // setlist underneath is inert while it is open, focus lands on the chart
    // and goes back to the row that opened it on close. Pointer input inside
    // (tap zones, the leader long-press) is unaffected.
    const overlayRootRef = useRef<HTMLDivElement>(null)
    const chartContainerRef = useRef<HTMLDivElement | null>(null)
    const chartScrollRef = useCallback((el: HTMLDivElement | null) => {
        chartContainerRef.current = el
        edgeTapRef(el)
    }, [edgeTapRef])
    useModalSurface(overlayRootRef, { initialFocusRef: chartContainerRef })
    // Arrow keys, Page Up/Down and Space scroll within the current chart
    // (never to another chart).
    useChartKeyScroll({
        getContainer: () => chartContainerRef.current,
        getSurface: () => overlayRootRef.current,
        viewerKind,
        isSuppressed: isChartSuppressed,
    })

    // Escape closes the open child modal first, then the overlay itself.
    // A ref carries the latest onClose so a parent prop-swap isn't lost to a
    // stale closure, without re-registering the listener on every render.
    const onCloseRef = useRef(onClose)
    useEffect(() => { onCloseRef.current = onClose }, [onClose])
    useEffect(() => {
        const handler = (e: KeyboardEvent) => {
            if (e.key !== "Escape" || e.defaultPrevented) return
            if (showPrintModal) {
                setShowPrintModal(false)
            } else {
                onCloseRef.current()
            }
            e.stopPropagation()
        }
        document.addEventListener("keydown", handler)
        return () => document.removeEventListener("keydown", handler)
    }, [showPrintModal])

    // Find setlist metadata if available (from parent hook or store)
    // The performance view is mounted under /perform/setlist/[id], so we can extract ID
    const params = typeof window !== 'undefined' ? window.location.pathname.split('/') : []
    const setlistIdFromPath = params.includes('setlist') ? params[params.indexOf('setlist') + 1] : undefined
    const setlistId = setlistIdProp ?? setlistIdFromPath

    // Live-director long-press only mounts when the viewer is a band_leader/
    // admin AND we know which setlist this chart belongs to (insert writes
    // need it). Off otherwise — keeps the native iOS callout / context menu
    // behavior intact for musicians.
    const gestureEligible = isLeader && !!setlistId && !!track.id

    // "Print this chart" (desktop-only control lives in PerformanceToolbar):
    // available whenever the current viewer kind can print — excludes
    // `audio`/`unknown`, the same terminal cases the render branch above
    // treats as non-chart. Reads live transposition/capo/AI-chord state
    // fresh via getState() at click time rather than subscribing (this
    // component doesn't otherwise need to re-render when transposition
    // changes), matching the getState() pattern already used elsewhere in
    // this file (e.g. the tempo-flash and prefetch effects).
    const canPrintChart = viewerKind !== 'audio' && viewerKind !== 'unknown' && !!track.fileId
    const handlePrintChart = useCallback(async () => {
        const state = useMusicStore.getState()
        const preferFlats = currentDisplayedPreferFlats(state.aiState, state.musicXmlKey, state.transposition)
        await printCurrentChart({
            viewerKind,
            track,
            networkUrl,
            transposition: state.transposition,
            preferFlats,
            capoFret: state.capoFret ?? 0,
        })
    }, [viewerKind, track, networkUrl])

    const chartSurface = (
        <SectionErrorBoundary key={track.fileId} label={t("perform.overlay.chart")}>
            {viewerKind === 'musicxml' ? (
                // WS-10 (off-site resilience): SmartScoreViewer self-resolves the
                // source IDB-first by fileId (mirrors Text/Audio), so it reads
                // offline-cached MusicXML and dodges the WebKit `fetch(blob:)`
                // race — no longer routed through the `fileUrl` blob: pipe.
                track.fileId && (liveView ? (
                    <SmartScoreViewer
                        fileId={track.fileId}
                        source
                        readOnly
                        onLoadError={() => setLiveFailedFor(track.fileId ?? null)}
                    />
                ) : (
                    <SmartScoreViewer fileId={track.fileId} trackId={track.id} trackKey={track.key} />
                ))
            ) : viewerKind === 'text' ? (
                // ipad-text-viewer-fetch-fix (F-1, 2026-05-24): TextScoreViewer
                // self-resolves the source via offline-idb (mirrors AudioViewer's
                // IDB-first pattern), so it dodges the WebKit `fetch(blob:)`
                // race that bit row 5 of Kabbalat Shabbat 5/22. fileId is the
                // stable handle; we no longer route through PDFOverlay's
                // `fileUrl` blob: pipe for text-typed rows.
                track.fileId && <TextScoreViewer fileId={track.fileId} />
            ) : viewerKind === 'image' ? (
                fileUrl && <ImageScoreViewer url={fileUrl} alt={track.title} />
            ) : viewerKind === 'audio' ? (
                // audio-viewer-f7: AudioViewer self-resolves the source
                // via offline-idb (mirrors PDFViewer's IDB-first pattern),
                // so it doesn't depend on PDFOverlay's `fileUrl` blob
                // lifecycle. fileId is the stable handle.
                track.fileId && <AudioViewer fileId={track.fileId} title={track.title} />
            ) : viewerKind === 'unknown' ? (
                // Explicit terminal — keeps a non-PDF byte payload from
                // landing in PDFViewer and 404ing (the Adon Olam shape
                // pre-fix). See resolveViewerKind.ts + FINDINGS.md.
                <div
                    data-testid="viewer-unknown-fallback"
                    role="alert"
                    // UI message, not chart content: back to the page direction.
                    dir={isRtl ? "rtl" : undefined}
                    className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center text-sm text-muted-foreground"
                >
                    <p className="font-medium">{t("perform.overlay.unknownTitle")}</p>
                    <UnknownFormatBody text={t("perform.overlay.unknownBody", { songName: SONG_SLOT })} songName={track.title} />
                </div>
            ) : (
                // viewerKind === 'pdf' (or 'chordpro' — chordpro currently
                // routes to PDFViewer for display until a dedicated viewer
                // lands; PDFViewer's IDB-first loader handles both byte
                // shapes the same way).
                //
                // PDF: hand PDFViewer the network URL, NOT a blob: object
                // URL. PDFViewer's loader is IDB-first, so cached charts
                // render straight from bytes (no network) and the WebKit
                // blob:-fetch race (R1 Finding B) can't occur on first tap.
                networkUrl && <PDFViewer url={networkUrl} trackName={track.title} />
            )}
        </SectionErrorBoundary>
    )

    return (
        <div
            ref={overlayRootRef}
            role="dialog"
            aria-modal="true"
            aria-label={t("perform.overlay.dialogLabel", { songName: displayChartTitle(track.title) })}
            tabIndex={-1}
            data-testid="chart-overlay"
            data-tap-zone-surface=""
            className="fixed inset-0 z-50 bg-background flex flex-col outline-none"
        >
            {/* PERF-11: the row's note and Vocal Lead, one line, above the chart. */}
            <ChartNoteStrip key={track.id ?? track.fileId} notes={track.notes} vocalLead={track.leadMusician} />
            {/* Content area -- branches on file type */}
            {gestureEligible ? (
                <LiveDirectorGesture
                    enabled
                    track={track}
                    trackIndex={currentIndex}
                    setlistTracks={tracks}
                    setlistId={setlistId!}
                >
                    {({ handlers }) => (
                        <div
                            ref={chartScrollRef}
                            tabIndex={0}
                            aria-label={t("perform.overlay.scrollRegion")}
                            data-testid="chart-scroll-region"
                            className="flex-1 overflow-auto pb-0 relative outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            {...chartDir}
                            data-live-director-surface="pdf-overlay"
                            onPointerDown={handlers.onPointerDown}
                            onPointerUp={handlers.onPointerUp}
                            onPointerMove={handlers.onPointerMove}
                            onPointerCancel={handlers.onPointerCancel}
                            onContextMenu={handlers.onContextMenu}
                            onClick={handlers.onClick}
                            style={handlers.style}
                        >
                            {chartSurface}
                            {showTempoFlash && track.bpm && track.bpm > 0 && (
                                <TempoFlash bpm={track.bpm} onDismiss={() => setShowTempoFlash(false)} />
                            )}
                        </div>
                    )}
                </LiveDirectorGesture>
            ) : (
                <div
                    ref={chartScrollRef}
                    tabIndex={0}
                    aria-label={t("perform.overlay.scrollRegion")}
                    data-testid="chart-scroll-region"
                    className="flex-1 overflow-auto pb-0 relative outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                    {...chartDir}
                >
                    {chartSurface}
                    {showTempoFlash && track.bpm && track.bpm > 0 && (
                        <TempoFlash bpm={track.bpm} onDismiss={() => setShowTempoFlash(false)} />
                    )}
                </div>
            )}

            {/* Bottom toolbar — all viewports */}
            <PerformanceToolbar
                onHome={onClose}
                onMenuOpenChange={setMenuOpen}
                onPrint={() => setShowPrintModal(true)}
                onPrintChart={canPrintChart ? handlePrintChart : undefined}
                wakeLock={wakeLock}
            />

            {showPrintModal && (
                <div className="absolute inset-0 z-[60]">
                    <PrintModal
                        setlistName={t("perform.overlay.liveSetlist")} // Will pull default or use empty if not loaded
                        tracks={tracks}
                        setlistId={setlistId}
                        onClose={() => setShowPrintModal(false)}
                    />
                </div>
            )}
        </div>
    )
}

/**
 * Placeholder handed to t() so the song title can be rendered in its own
 * monospace span while the sentence around it stays one translatable string
 * (word order differs per language).
 */
const SONG_SLOT = "\u2063{songName}\u2063"

function UnknownFormatBody({ text, songName }: { text: string; songName: string | undefined }) {
    const at = text.indexOf(SONG_SLOT)
    if (at < 0) return <p className="text-xs">{text}</p>
    return (
        <p className="text-xs">
            {text.slice(0, at)}
            <span className="font-mono">{songName}</span>
            {text.slice(at + SONG_SLOT.length)}
        </p>
    )
}
