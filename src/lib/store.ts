import type { PartPreset } from "@/lib/music/part-presets"
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ChordOverlay } from '@/lib/chord-cache'
import type { FitMode } from '@/components/music/pdf-viewer-state'

export type FileType = 'pdf' | 'musicxml' | 'chordpro' | 'text' | 'image'

export interface QueueItem {
    name: string
    fileId: string
    type: FileType
    audioFileId?: string
    transposition?: number
    targetKey?: string // For auto-transpose
    bpm?: number
    key?: string
    tune?: string
    // Service flow fields (for setlist performance mode)
    trackType?: string // 'song' | 'header' | 'reading' | 'prayer' | 'transition' | 'note'
    performer?: string
    description?: string
    estimatedMinutes?: number
    /** Fixed-liturgy row — Perform mode collapses these by default. */
    fixed?: boolean
}

export interface MusicState {
    fileType: FileType | null
    fileUrl: string | null
    transposition: number // 0 = original key, +1 = semitone up
    zoom: number // 1 = 100%

    /**
     * v11.5-02-04 (H1): per-device, per-chart zoom calibration keyed by chart
     * `fileId`. The active `zoom` above is RESTORED from this map on every
     * queue transition (mirrors how `transposition` is restored from
     * `track.transposition`) and WRITTEN THROUGH by `setZoom`. Persisted to
     * localStorage (NOT Firestore) — zoom is a per-device viewing preference
     * (eyesight / screen size) and MUST NOT propagate to other band members'
     * iPads. Daniel ratified per-device scope 2026-06-14. Unset key → default
     * 1 = the viewer's auto-fit baseline (PDFViewer full-width / OSMD fitBase).
     */
    chartZoom: Record<string, number>

    /**
     * v11.6-02-05 (WS-14): PDF fit mode. `'width'` (default) fills the container
     * width — the long-standing behavior; a portrait page in a landscape
     * viewport overflows below the fold. `'page'` sizes the page to fit the
     * container HEIGHT so a portrait chart is fully visible in landscape with no
     * vertical scroll. PDF-only; text/MusicXML viewers ignore it.
     *
     * WAVE1 Bug 3 (2026-08-31): fit mode is a VIEWING POSTURE, not a per-chart
     * property. It used to be reset to `'width'` by `setQueue`, `nextSong`,
     * `prevSong` and `jumpToSong`, so a musician who set a comfortable view lost
     * it at every single song — during a service, on six or seven iPads
     * independently. That is the difference between a control that exists and a
     * control that helps, and it made the toggle worse than useless: it looked
     * like it had taken effect and then silently reverted at the downbeat.
     * Navigation now LEAVES IT ALONE.
     *
     * Still session-scoped: kept out of `partialize`, and `setFile` (the
     * standalone /perform/[fileId] entry, which also clears transposition, capo
     * and AI state) still resets it as part of that full context reset. Unlike
     * `chartZoom` it is deliberately NOT a per-chart map — one posture for the
     * session is what the band actually wants.
     */
    fitMode: FitMode
    setFitMode: (mode: FitMode) => void

    // AI Transposer State
    aiState: {
        isEnabled: boolean
        scanningPages: number[]
        pageData: Record<number, {
            strips: { id: string; y: number; height: number; image?: string }[]
            chords: ChordOverlay[]
        }>
        error: string | null
    }

    // Playback Queue (For Setlist Mode)
    playbackQueue: QueueItem[]
    queueIndex: number // -1 if not playing from queue
    returnPath: string | null // Where to go when exiting performance mode
    currentSetlistId: string | null // Which setlist is currently being performed

    // Audio State
    audio: {
        fileId: string | null
        url: string | null
        isPlaying: boolean
        volume: number
        isLooping: boolean
    }

    // Chord Edit Mode
    isEditingChords: boolean
    setEditingChords: (editing: boolean) => void
    pendingEditCount: number
    incrementPendingEdits: () => void
    resetPendingEdits: () => void

    // Gig Mode (Performance)
    gigModeActive: boolean
    setGigModeActive: (active: boolean) => void

    capoFret: number | null
    setCapoFret: (fret: number | null) => void

    /**
     * Guitarist-set capo position in semitones (0-11). UNLIKE `capoFret`
     * (which the "Play As" shape grid sets as a transposition-bundled output:
     * choose D shapes → setCapoFret(2) + setTransposition(...)), this is an
     * INPUT the guitarist dials independently of the rendered key. The chart
     * still renders / sounds in its written key; the capo panel shows what
     * SHAPES the capo'd guitarist plays — written Eb + capo 3 → play C
     * shapes (`transposeChord(writtenKey, -capoSemitones)`).
     *
     * Render-time, in-memory, per-iPad. NOT persisted (kept out of
     * `partialize` — mirrors `musicXmlKey`). 0 = no capo (off).
     */
    capoSemitones: number
    setCapoSemitones: (n: number) => void

    /**
     * PERF-14: per-device capo per chart, keyed by `fileId`. `setCapoSemitones`
     * writes through for the chart open in the queue, and queue navigation
     * restores it. A chart with no entry keeps the capo already set (the
     * behaviour before this map existed). Persisted (`music-storage`); there is
     * no Firestore capo preference, so this applies signed in or out.
     */
    chartCapo: Record<string, number>

    /**
     * PERF-14: per-device transposition per chart, keyed by `fileId`, for
     * SIGNED-OUT devices (a signed-in musician keeps the Firestore song
     * preference). Written and applied by `useDeviceTranspositionPrefs`;
     * a leader's per-track transposition always wins. Persisted.
     */
    chartTransposition: Record<string, number>
    /**
     * PERF-15: per-device MusicXML part pick per chart, keyed by `fileId`:
     * the part names the pick was made against and the visible indices. A pick
     * whose names differ from the chart's current parts is ignored. Signed in
     * or out. Persisted.
     */
    chartParts: Record<string, { names: string[]; visible: number[] }>
    setChartParts: (fileId: string, names: string[], visible: number[] | null) => void
    /**
     * PERF-15: the last part presets read per org, so offline and slow-wifi
     * opens still apply a leader's default. Persisted.
     */
    partPresetCache: Record<string, PartPreset[]>
    setPartPresetCache: (org: string, presets: PartPreset[]) => void
    setChartTransposition: (fileId: string, semitones: number) => void

    /**
     * PERF-05: "Tap edges to turn pages" — per-device switch, default ON.
     * Persisted (`music-storage`).
     */
    tapZonesEnabled: boolean
    setTapZonesEnabled: (enabled: boolean) => void
    /** This device shows a chart's live view (from its source) instead of the PDF, where a source exists. Default off. */
    liveViewEnabled: boolean
    setLiveViewEnabled: (enabled: boolean) => void

    /**
     * Native key parsed from MusicXML's first `<key>` signature, written by
     * `SmartScoreViewer` after `osmd.load()` succeeds and cleared on
     * unmount / sourceUrl change. Render-time only: NOT persisted (kept out
     * of `partialize` below).
     *
     * Consumers (`TransposerMenu`, `PerformanceToolbar`) use it as the
     * fallback for `detectedKey` when the PDF AI-chord overlay path
     * (`aiState.pageData`-derived key) is empty — which is the steady state
     * for MusicXML files. PDF AI-chord remains authoritative when present.
     *
     * See `.paul/research/musicxml-phase2-discuss/DISCUSSION.md` §2.1
     * (Build Lane A) for the broader rationale.
     */
    musicXmlKey: string | null
    setMusicXmlKey: (key: string | null) => void

    setFile: (url: string | null, type: FileType | null, returnPath?: string) => void
    setTransposition: (semitones: number) => void
    setZoom: (zoom: number) => void

    // AI Actions
    setAiEnabled: (enabled: boolean) => void
    setPageScanning: (pageIndex: number, isScanning: boolean) => void
    setPageData: (pageIndex: number, data: {
        strips: { id: string; y: number; height: number; image?: string }[]
        chords: ChordOverlay[]
    }) => void
    setAiError: (error: string | null) => void

    // Queue Actions
    setQueue: (items: QueueItem[], startIndex?: number, returnPath?: string, setlistId?: string) => void
    nextSong: () => QueueItem | null
    prevSong: () => QueueItem | null
    jumpToSong: (index: number) => QueueItem | null



    // Audio Actions
    setAudioState: (state: Partial<MusicState['audio']>) => void

    // AI OMR Content
    aiXmlContent: string | null
    setAiXmlContent: (xml: string | null) => void

    reset: () => void
}

/** A real chart fileId — not the synthetic `flow-N` id of a chart-less queue row. */
function isChartFileId(fileId: string | undefined): fileId is string {
    return !!fileId && !fileId.startsWith('flow-')
}

/** PERF-14: the capo to restore for a chart, or nothing (keep the current capo). */
function capoFor(map: Record<string, number> | undefined, fileId: string | undefined): { capoSemitones?: number } {
    if (!isChartFileId(fileId)) return {}
    const capo = map?.[fileId]
    return typeof capo === 'number' ? { capoSemitones: capo } : {}
}

export const useMusicStore = create<MusicState>()(
    persist(
        (set, get) => ({
            fileType: null,
            fileUrl: null,
            transposition: 0,
            zoom: 1,
            chartZoom: {},
            fitMode: 'width',
            aiXmlContent: null, // Init

            playbackQueue: [],
            queueIndex: -1,
            returnPath: null,
            currentSetlistId: null,

            aiState: {
                isEnabled: false,
                scanningPages: [],
                pageData: {},
                error: null
            },

            isEditingChords: false,
            pendingEditCount: 0,
            gigModeActive: false,
            capoFret: null,
            capoSemitones: 0,
            chartCapo: {},
            chartTransposition: {},
            chartParts: {},
            partPresetCache: {},
            tapZonesEnabled: true,
            liveViewEnabled: false,
            musicXmlKey: null,

            audio: {
                fileId: null,
                url: null,
                isPlaying: false,
                volume: 1,
                isLooping: false
            },

            setFile: (url, type, returnPath) => set({
                fileUrl: url,
                fileType: type,
                returnPath: returnPath ?? get().returnPath,
                transposition: 0,
                capoFret: null,
                capoSemitones: 0,
                musicXmlKey: null,
                fitMode: 'width',
                isEditingChords: false,
                aiState: { isEnabled: false, scanningPages: [], pageData: {}, error: null },
                aiXmlContent: null, // Clear AI content
            }),
            setTransposition: (t: number) => set({ transposition: t }),
            // setZoom writes through to the active chart's per-device calibration
            // (chartZoom[fileId]) so the zoom sticks for THIS chart and is restored
            // on reopen. No current fileId (e.g. the standalone /perform/[fileId]
            // route, which uses setFile not the queue) → only the live `zoom` moves.
            setZoom: (z: number) => set((state) => {
                const fileId = state.playbackQueue[state.queueIndex]?.fileId
                return fileId
                    ? { zoom: z, chartZoom: { ...state.chartZoom, [fileId]: z } }
                    : { zoom: z }
            }),
            // v11.6-02-05 (WS-14): ephemeral, not written through to any per-chart
            // map — it resets to 'width' on each chart transition below.
            setFitMode: (mode: FitMode) => set({ fitMode: mode }),

            setQueue: (items, startIndex = 0, returnPath, setlistId) => {
                // Apply per-track transposition + per-chart zoom from the first song
                const firstTrack = items[startIndex]
                const trackTransposition = firstTrack?.transposition ?? 0
                const trackZoom = firstTrack?.fileId ? (get().chartZoom[firstTrack.fileId] ?? 1) : 1
                set({
                    playbackQueue: items,
                    queueIndex: startIndex,
                    returnPath: returnPath || null,
                    currentSetlistId: setlistId || null,
                    transposition: trackTransposition,
                    zoom: trackZoom,
                    ...capoFor(get().chartCapo, firstTrack?.fileId),
                    // WAVE1 Bug 3: fitMode deliberately NOT reset here — the
                    // musician's viewing posture survives the whole session.
                    // Clear page data when starting a new queue
                    aiState: { ...get().aiState, pageData: {}, scanningPages: [], error: null }
                })
            },
            nextSong: () => {
                const { playbackQueue, queueIndex, aiState } = get()
                if (queueIndex < playbackQueue.length - 1) {
                    const nextIndex = queueIndex + 1
                    const nextTrack = playbackQueue[nextIndex]
                    set({
                        queueIndex: nextIndex,
                        transposition: nextTrack.transposition ?? 0,
                        zoom: nextTrack.fileId ? (get().chartZoom[nextTrack.fileId] ?? 1) : 1,
                        ...capoFor(get().chartCapo, nextTrack.fileId),
                        // WAVE1 Bug 3: fitMode is NOT reset on navigation.
                        isEditingChords: false,
                        aiState: { ...aiState, pageData: {}, scanningPages: [], error: null }
                    })
                    return nextTrack
                }
                return null
            },
            prevSong: () => {
                const { playbackQueue, queueIndex, aiState } = get()
                if (queueIndex > 0) {
                    const prevIndex = queueIndex - 1
                    const prevTrack = playbackQueue[prevIndex]
                    set({
                        queueIndex: prevIndex,
                        transposition: prevTrack.transposition ?? 0,
                        zoom: prevTrack.fileId ? (get().chartZoom[prevTrack.fileId] ?? 1) : 1,
                        ...capoFor(get().chartCapo, prevTrack.fileId),
                        // WAVE1 Bug 3: fitMode is NOT reset on navigation.
                        isEditingChords: false,
                        aiState: { ...aiState, pageData: {}, scanningPages: [], error: null }
                    })
                    return prevTrack
                }
                return null
            },
            jumpToSong: (index: number) => {
                const { playbackQueue, aiState } = get()
                if (index >= 0 && index < playbackQueue.length) {
                    const track = playbackQueue[index]
                    set({
                        queueIndex: index,
                        transposition: track.transposition ?? 0,
                        zoom: track.fileId ? (get().chartZoom[track.fileId] ?? 1) : 1,
                        ...capoFor(get().chartCapo, track.fileId),
                        // WAVE1 Bug 3: fitMode is NOT reset on navigation.
                        isEditingChords: false,
                        aiState: { ...aiState, pageData: {}, scanningPages: [], error: null }
                    })
                    return track
                }
                return null
            },

            setAiXmlContent: (xml: string | null) => set({ aiXmlContent: xml }),

            setAiEnabled: (enabled) => set(prev => ({
                aiState: { ...prev.aiState, isEnabled: enabled }
            })),
            setPageScanning: (pageIndex, isScanning) => set(prev => {
                const current = prev.aiState.scanningPages.filter(p => p !== pageIndex);
                if (isScanning) current.push(pageIndex);
                return {
                    aiState: { ...prev.aiState, scanningPages: current }
                };
            }),
            setPageData: (pageIndex, data) => set(prev => ({
                aiState: {
                    ...prev.aiState,
                    pageData: { ...prev.aiState.pageData, [pageIndex]: data }
                }
            })),
            setAiError: (error) => set(prev => ({
                aiState: { ...prev.aiState, error }
            })),

            setAudioState: (newState: Partial<MusicState['audio']>) => set((state) => ({
                audio: { ...state.audio, ...newState }
            })),

            setCapoFret: (fret) => set({ capoFret: fret }),
            setCapoSemitones: (n) => set((state) => {
                const capo = Math.max(0, Math.min(11, Math.floor(n)))
                const fileId = state.playbackQueue[state.queueIndex]?.fileId
                return isChartFileId(fileId)
                    ? { capoSemitones: capo, chartCapo: { ...(state.chartCapo ?? {}), [fileId]: capo } }
                    : { capoSemitones: capo }
            }),
            setChartTransposition: (fileId, semitones) => set((state) =>
                state.chartTransposition?.[fileId] === semitones
                    ? {}
                    : { chartTransposition: { ...state.chartTransposition, [fileId]: semitones } }),
            setChartParts: (fileId, names, visible) => set((state) => {
                const next = { ...(state.chartParts ?? {}) }
                if (visible && visible.length > 0) next[fileId] = { names: [...names], visible: [...visible] }
                else delete next[fileId]
                return { chartParts: next }
            }),
            setPartPresetCache: (org, presets) => set((state) => ({
                partPresetCache: { ...(state.partPresetCache ?? {}), [org]: presets },
            })),
            setTapZonesEnabled: (enabled) => set({ tapZonesEnabled: enabled }),
            setLiveViewEnabled: (enabled) => set({ liveViewEnabled: enabled }),
            setMusicXmlKey: (key) => set({ musicXmlKey: key }),

            setEditingChords: (editing) => set({ isEditingChords: editing, ...(editing ? {} : { pendingEditCount: 0 }) }),
            incrementPendingEdits: () => set(s => ({ pendingEditCount: s.pendingEditCount + 1 })),
            resetPendingEdits: () => set({ pendingEditCount: 0 }),
            setGigModeActive: (active) => set({ gigModeActive: active }),

            reset: () => set({
                fileType: null,
                fileUrl: null,
                transposition: 0,
                zoom: 1,
                chartZoom: {},
                chartCapo: {},
                chartTransposition: {},
                chartParts: {},
                tapZonesEnabled: true,
                fitMode: 'width',
                aiXmlContent: null,
                isEditingChords: false,
                pendingEditCount: 0,
                gigModeActive: false,
                capoFret: null,
                capoSemitones: 0,
                musicXmlKey: null,
                playbackQueue: [],
                queueIndex: -1,
                returnPath: null,
                currentSetlistId: null,
                audio: { fileId: null, url: null, isPlaying: false, volume: 1, isLooping: false }
            })
        }),
        {
            name: 'music-storage',
            partialize: (state) => ({
                // v11.5-02-04: persist per-chart calibration, NOT the session-global
                // zoom (superseded — `zoom` is now restored per chart from chartZoom).
                chartZoom: state.chartZoom,
                // PERF-14 / PERF-05: per-device chart prefs and the tap-zone switch.
                chartCapo: state.chartCapo,
                chartTransposition: state.chartTransposition,
                chartParts: state.chartParts,
                partPresetCache: state.partPresetCache,
                tapZonesEnabled: state.tapZonesEnabled,
                liveViewEnabled: state.liveViewEnabled,
                audio: { ...state.audio, isPlaying: false }, // Don't persist playing state
            })
        }
    )
)
