"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import Link from "next/link"
import { Pause, Play, ZoomIn, ZoomOut } from "lucide-react"

import { PAGE_WIDTH_CLASS } from "@/components/layout/Page"
import { apiFetch } from "@/lib/api-client"
import { S } from "@/lib/archive/ui-strings"
import { claimPlayback, releasePlayback } from "@/lib/recordings/now-playing"
import { clampBounds, isUnmatchedTake, needsTitle, parseClock, sortReviewItems, type ReviewItem, type ReviewPage, type ReviewPeaks } from "@/lib/service-recordings/review-types"
import { cn } from "@/lib/utils"

import { clock } from "./ArchivePlayer"

/**
 * Service recording D2: the leaders' review screen. One waveform of the whole
 * service (drawn here on a canvas from the stored peaks) with the proposed
 * takes and teachings on it, and a dense list below: held first, then live,
 * then hidden. Boundaries move by dragging a region edge (pointer events, so
 * touch on an iPad too) or from the keyboard (each edge of the selected item
 * is a slider: arrows 1 s, Shift 10 s) or by typing a time; nothing is saved
 * until "Save boundaries". State is always a word as well as a line style.
 */

const BTN =
    "touch-hit inline-flex h-11 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-md border border-input bg-background px-3 text-sm font-semibold text-foreground transition-colors duration-150 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-40 motion-reduce:transition-none"
const ICON_BTN = cn(BTN, "w-11 px-0")
const FIELD =
    "h-11 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const LINK = "cursor-pointer text-sm font-medium text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const WAVE_H = 128
const ZOOMS = [1, 2, 4, 8] as const
const MAX_CANVAS_PX = 16000

type Bounds = { startSec: number; endSec: number }

/** Line style per state, so state never rests on colour alone (the row and the region also say it in words). */
const REGION_STYLE: Record<ReviewItem["status"], string> = {
    live: "border-solid bg-foreground/15",
    held: "border-dashed bg-foreground/5",
    hidden: "border-dotted bg-transparent opacity-60",
}

// ── waveform ──────────────────────────────────────────────────────────────

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
    const [w, setW] = useState(0)
    useEffect(() => {
        const el = ref.current
        if (!el) return
        setW(el.clientWidth)
        if (typeof ResizeObserver === "undefined") return
        const ro = new ResizeObserver(() => setW(el.clientWidth))
        ro.observe(el)
        return () => ro.disconnect()
    }, [ref])
    return w
}

function drawPeaks(canvas: HTMLCanvasElement, peaks: ReviewPeaks, durationSec: number, cssWidth: number) {
    const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1
    const scale = Math.max(0.25, Math.min(dpr, MAX_CANVAS_PX / Math.max(1, cssWidth)))
    canvas.width = Math.max(1, Math.floor(cssWidth * scale))
    canvas.height = Math.floor(WAVE_H * scale)
    const ctx = canvas.getContext("2d")
    if (!ctx) return
    ctx.clearRect(0, 0, canvas.width, canvas.height)
    // The theme's own colour (the element's text colour), never a literal.
    ctx.fillStyle = getComputedStyle(canvas).color
    const mid = canvas.height / 2
    const cols = canvas.width
    // Bins per pixel column: the peaks cover peaks.durationSec; the canvas covers durationSec.
    const perCol = (peaks.peaks.length / peaks.durationSec) * (durationSec / cols)
    for (let x = 0; x < cols; x++) {
        const from = Math.floor(x * perCol)
        const to = Math.max(from + 1, Math.floor((x + 1) * perCol))
        let m = 0
        for (let i = from; i < to && i < peaks.peaks.length; i++) if (peaks.peaks[i] > m) m = peaks.peaks[i]
        const h = Math.max(1, (m / 1000) * (canvas.height - 2))
        ctx.fillRect(x, mid - h / 2, 1, h)
    }
}

type StatusWords = ReturnType<typeof S.statusWords>

interface WaveProps {
    peaks: ReviewPeaks | null
    words: StatusWords
    state: "loading" | "missing" | "ready"
    durationSec: number
    items: ReviewItem[]
    bounds: (id: string) => Bounds
    selectedId: string | null
    zoom: number
    time: number
    onSelect: (id: string) => void
    onEdge: (id: string, edge: "start" | "end", sec: number) => void
    onSeek: (sec: number) => void
}

function Waveform({ peaks, words, state, durationSec, items, bounds, selectedId, zoom, time, onSelect, onEdge, onSeek }: WaveProps) {
    const boxRef = useRef<HTMLDivElement>(null)
    const innerRef = useRef<HTMLDivElement>(null)
    const canvasRef = useRef<HTMLCanvasElement>(null)
    const boxW = useWidth(boxRef)
    const innerW = Math.max(1, boxW * zoom)
    const dur = Math.max(1, durationSec)
    const pct = (sec: number) => `${(Math.min(Math.max(sec, 0), dur) / dur) * 100}%`

    useEffect(() => {
        if (canvasRef.current && peaks && boxW > 0) drawPeaks(canvasRef.current, peaks, dur, innerW)
    }, [peaks, dur, innerW, boxW])

    const secAt = (clientX: number) => {
        const r = innerRef.current?.getBoundingClientRect()
        if (!r || r.width <= 0) return 0
        return ((clientX - r.left) / r.width) * dur
    }

    const drag = useRef<{ id: string; edge: "start" | "end"; pointer: number } | null>(null)

    const selected = items.find((i) => i.id === selectedId) ?? null
    return (
        <div
            ref={boxRef}
            role="group"
            aria-label={S.waveform}
            data-testid="review-waveform"
            className="relative mt-3 overflow-x-auto overscroll-x-contain rounded-md border border-rule bg-background"
            style={{ height: WAVE_H + 16 }}
        >
            <div
                ref={innerRef}
                className="relative cursor-pointer"
                style={{ width: zoom === 1 ? "100%" : `${innerW}px`, height: WAVE_H }}
                onClick={(e) => {
                    if (e.target === innerRef.current || e.target === canvasRef.current) onSeek(secAt(e.clientX))
                }}
            >
                <canvas ref={canvasRef} aria-hidden className="absolute inset-0 h-full w-full text-muted-foreground" />
                {state !== "ready" ? (
                    <p className="absolute inset-0 flex items-center justify-center text-xs text-muted-foreground" data-testid="review-waveform-state">
                        {state === "loading" ? S.waveformLoading : S.waveformMissing}
                    </p>
                ) : null}
                {items.map((it) => {
                    const b = bounds(it.id)
                    const on = it.id === selectedId
                    return (
                        <button
                            key={it.id}
                            type="button"
                            onClick={() => onSelect(it.id)}
                            aria-label={S.select(it.title)}
                            aria-pressed={on}
                            data-testid="review-region"
                            data-status={it.status}
                            className={cn(
                                "absolute top-1 bottom-1 cursor-pointer overflow-hidden rounded-sm border-2 border-foreground/60 px-1 text-start text-[11px] font-semibold leading-tight text-foreground transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none",
                                REGION_STYLE[it.status],
                                on && "ring-2 ring-ring",
                            )}
                            style={{ left: pct(b.startSec), width: `calc(${pct(b.endSec)} - ${pct(b.startSec)})` }}
                        >
                            <span className="block truncate">{it.title}</span>
                            <span className="block truncate font-normal">{words[it.status]}</span>
                        </button>
                    )
                })}
                {selected
                    ? (["start", "end"] as const).map((edge) => {
                          const b = bounds(selected.id)
                          const sec = edge === "start" ? b.startSec : b.endSec
                          const step = (e: React.KeyboardEvent) => {
                              const big = e.shiftKey ? 10 : 1
                              const d = e.key === "ArrowRight" || e.key === "ArrowUp" ? big : e.key === "ArrowLeft" || e.key === "ArrowDown" ? -big : e.key === "PageUp" ? 10 : e.key === "PageDown" ? -10 : 0
                              if (!d) return
                              e.preventDefault()
                              onEdge(selected.id, edge, sec + d)
                          }
                          return (
                              <div
                                  key={edge}
                                  role="slider"
                                  tabIndex={0}
                                  aria-label={edge === "start" ? S.startOf(selected.title) : S.endOf(selected.title)}
                                  aria-valuemin={0}
                                  aria-valuemax={Math.ceil(dur)}
                                  aria-valuenow={sec}
                                  aria-valuetext={clock(sec)}
                                  aria-orientation="horizontal"
                                  data-testid={`review-edge-${edge}`}
                                  onKeyDown={step}
                                  onPointerDown={(e) => {
                                      e.preventDefault()
                                      e.currentTarget.setPointerCapture?.(e.pointerId)
                                      drag.current = { id: selected.id, edge, pointer: e.pointerId }
                                  }}
                                  onPointerMove={(e) => {
                                      const d = drag.current
                                      if (d && d.pointer === e.pointerId) onEdge(d.id, d.edge, secAt(e.clientX))
                                  }}
                                  onPointerUp={(e) => {
                                      e.currentTarget.releasePointerCapture?.(e.pointerId)
                                      drag.current = null
                                  }}
                                  onPointerCancel={() => (drag.current = null)}
                                  className="absolute top-0 z-10 flex h-full w-6 -translate-x-1/2 cursor-ew-resize touch-none items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                  style={{ left: pct(sec) }}
                              >
                                  <span aria-hidden className="h-full w-1 rounded-full bg-foreground" />
                              </div>
                          )
                      })
                    : null}
                <span aria-hidden className="pointer-events-none absolute top-0 h-full w-0.5 bg-ring" style={{ left: pct(time) }} />
            </div>
        </div>
    )
}

// ── one row ───────────────────────────────────────────────────────────────

interface RowProps {
    item: ReviewItem
    page: ReviewPage
    words: StatusWords
    draft: Bounds | null
    selected: boolean
    busy: boolean
    note: string | null
    onSelect: () => void
    onPlay: () => void
    onAct: (body: Record<string, unknown>) => void
    onDraft: (b: Bounds) => void
    onUndo: () => void
}

function TimeInput({ label, value, onCommit, testId }: { label: string; value: number; onCommit: (sec: number) => void; testId: string }) {
    const [text, setText] = useState(clock(value))
    useEffect(() => setText(clock(value)), [value])
    const commit = () => {
        const sec = parseClock(text)
        if (sec === null) setText(clock(value))
        else onCommit(sec)
    }
    return (
        <label className="flex items-center gap-1 text-xs font-semibold text-muted-foreground">
            {label}
            <input
                type="text"
                inputMode="numeric"
                value={text}
                onChange={(e) => setText(e.target.value)}
                onBlur={commit}
                onKeyDown={(e) => {
                    if (e.key === "Enter") commit()
                }}
                data-testid={testId}
                className={cn(FIELD, "tnum w-24 px-2")}
            />
        </label>
    )
}

function ItemRow({ item, page, words, draft, selected, busy, note, onSelect, onPlay, onAct, onDraft, onUndo }: RowProps) {
    // A take that matched no setlist row: a typed title or a row, and only then Release.
    const unmatched = isUnmatchedTake(item)
    const untitled = needsTitle(item)
    const [renaming, setRenaming] = useState(untitled)
    const [trackId, setTrackId] = useState(item.trackId ?? "")
    const [title, setTitle] = useState(unmatched && !item.titleTyped ? "" : item.title)
    const b = draft ?? { startSec: item.startSec, endSec: item.endSec }
    const changed = !!draft && (draft.startSec !== item.startSec || draft.endSec !== item.endSec)
    const meta = [
        item.kind === "teaching" ? S.teaching : S.take,
        `${clock(b.startSec)}–${clock(b.endSec)}`,
        item.confidence !== null ? S.sure(Math.round(item.confidence * 100)) : null,
    ]
        .filter(Boolean)
        .join(" · ")
    return (
        <li
            className={cn("border-b border-rule py-2", selected && "bg-accent/40")}
            data-testid="review-item"
            data-status={item.status}
            data-selected={selected ? "true" : "false"}
        >
            <div className="flex flex-wrap items-center gap-2">
                <button type="button" onClick={onPlay} aria-label={S.playFrom(item.title)} className={ICON_BTN} disabled={!page.hasMix}>
                    <Play aria-hidden className="ms-0.5 h-4 w-4 fill-current" />
                </button>
                <button type="button" onClick={onSelect} aria-pressed={selected} className={cn(LINK, "min-h-11 min-w-0 flex-1 text-start")} data-testid="review-select">
                    <span className="block truncate font-semibold">{item.title}</span>
                    <span className="tnum block truncate text-xs text-muted-foreground">{meta}</span>
                </button>
                <span className="shrink-0 rounded border border-border px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide" data-testid="review-status">
                    {words[item.status]}
                </span>
            </div>
            {item.recutPending ? (
                <p
                    className={cn("mt-1 text-xs", item.recutFailed ? "text-destructive" : "text-muted-foreground")}
                    data-testid="review-recut"
                    data-recut={item.recutFailed ? "failed" : "pending"}
                >
                    {item.recutFailed ? S.recutFailed : S.recutPending}
                </p>
            ) : null}
            {untitled ? (
                <p className="mt-1 text-xs text-muted-foreground" data-testid="review-unmatched">
                    {S.unmatchedHint}
                </p>
            ) : null}
            {note ? (
                <p role="status" className="mt-1 text-xs text-muted-foreground">
                    {note}
                </p>
            ) : null}
            <div className="mt-2 flex flex-wrap items-center gap-2">
                <button type="button" className={BTN} disabled={busy || item.status === "live" || item.recutPending || untitled} onClick={() => onAct({ action: "release" })} data-testid="review-release">
                    {S.release}
                </button>
                <button type="button" className={BTN} disabled={busy || item.status === "hidden"} onClick={() => onAct({ action: "hide" })} data-testid="review-hide">
                    {S.hide}
                </button>
                <button type="button" className={BTN} disabled={busy} aria-expanded={renaming} onClick={() => setRenaming((v) => !v)} data-testid="review-rename">
                    {S.rename}
                </button>
                {selected ? (
                    <>
                        <TimeInput label={S.start} value={b.startSec} testId="review-start-input" onCommit={(sec) => onDraft(clampBounds("start", sec, b.endSec, page.durationSec))} />
                        <TimeInput label={S.end} value={b.endSec} testId="review-end-input" onCommit={(sec) => onDraft(clampBounds("end", b.startSec, sec, page.durationSec))} />
                        <button type="button" className={BTN} disabled={busy || !changed} onClick={() => onAct({ action: "bounds", startSec: b.startSec, endSec: b.endSec })} data-testid="review-save-bounds">
                            {S.saveBounds}
                        </button>
                        {changed ? (
                            <button type="button" className={BTN} onClick={onUndo}>
                                {S.undoBounds}
                            </button>
                        ) : null}
                    </>
                ) : null}
            </div>
            {renaming ? (
                <form
                    className="mt-2 flex flex-wrap items-end gap-2"
                    onSubmit={(e) => {
                        e.preventDefault()
                        if (item.kind === "teaching") onAct({ action: "rename", title })
                        else if (trackId) onAct({ action: "rename", trackId })
                        else if (unmatched && title.trim()) onAct({ action: "rename", title })
                        setRenaming(false)
                    }}
                >
                    {item.kind === "teaching" ? (
                        <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground">
                            {S.teachingTitle}
                            <input value={title} maxLength={120} onChange={(e) => setTitle(e.target.value)} className={FIELD} data-testid="review-rename-title" />
                        </label>
                    ) : (
                        <>
                            {unmatched ? (
                                <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground">
                                    {S.takeTitle}
                                    <input
                                        value={title}
                                        maxLength={120}
                                        onChange={(e) => {
                                            setTitle(e.target.value)
                                            if (e.target.value) setTrackId("")
                                        }}
                                        className={FIELD}
                                        data-testid="review-take-title"
                                    />
                                </label>
                            ) : null}
                            <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground">
                                {S.renameTo}
                                <select
                                    value={trackId}
                                    onChange={(e) => {
                                        setTrackId(e.target.value)
                                        if (e.target.value) setTitle("")
                                    }}
                                    className={FIELD}
                                    data-testid="review-rename-row"
                                >
                                    <option value="" disabled>
                                        —
                                    </option>
                                    {page.rows.map((r) => (
                                        <option key={r.trackId} value={r.trackId}>
                                            {r.title}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        </>
                    )}
                    <button type="submit" className={BTN} disabled={busy || (item.kind === "teaching" ? !title.trim() : !trackId && !(unmatched && title.trim()))}>
                        {S.rename}
                    </button>
                </form>
            ) : null}
        </li>
    )
}

// ── the screen ────────────────────────────────────────────────────────────

export function ReviewView({ page }: { page: ReviewPage }) {
    const sid = page.service.id
    const [items, setItems] = useState<ReviewItem[]>(page.items)
    const [drafts, setDrafts] = useState<Record<string, Bounds>>({})
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [busy, setBusy] = useState<string | null>(null)
    const [notes, setNotes] = useState<Record<string, string>>({})
    const [peaks, setPeaks] = useState<ReviewPeaks | null>(null)
    const [waveState, setWaveState] = useState<"loading" | "missing" | "ready">(page.hasPeaks ? "loading" : "missing")
    const [zoom, setZoom] = useState<number>(1)
    const audioRef = useRef<HTMLAudioElement>(null)
    const [time, setTime] = useState(0)
    const [playing, setPlaying] = useState(false)

    useEffect(() => {
        if (!page.hasPeaks) return
        let live = true
        fetch(`/api/archive/review/${encodeURIComponent(sid)}/peaks`, { credentials: "same-origin" })
            .then(async (r) => (r.ok ? ((await r.json()) as ReviewPeaks) : null))
            .catch(() => null)
            .then((p) => {
                if (!live) return
                setPeaks(p)
                setWaveState(p ? "ready" : "missing")
            })
        return () => {
            live = false
        }
    }, [sid, page.hasPeaks])

    useEffect(() => {
        const el = audioRef.current
        return () => {
            if (el) {
                el.pause()
                releasePlayback(el)
            }
        }
    }, [])

    const durationSec = Math.max(page.durationSec, peaks?.durationSec ?? 0)
    const sorted = useMemo(() => sortReviewItems(items), [items])
    const bounds = useCallback((id: string): Bounds => {
        const d = drafts[id]
        if (d) return d
        const it = items.find((i) => i.id === id)
        return it ? { startSec: it.startSec, endSec: it.endSec } : { startSec: 0, endSec: 0 }
    }, [drafts, items])

    const onEdge = useCallback(
        (id: string, edge: "start" | "end", sec: number) => {
            const b = bounds(id)
            const next = clampBounds(edge, edge === "start" ? sec : b.startSec, edge === "end" ? sec : b.endSec, durationSec)
            setDrafts((d) => ({ ...d, [id]: next }))
        },
        [bounds, durationSec],
    )

    const seek = (sec: number, play = false) => {
        const el = audioRef.current
        setTime(sec)
        if (!el) return
        try {
            el.currentTime = sec
        } catch {
            /* not loaded yet: the time applies once it is */
        }
        if (play) void el.play().catch(() => undefined)
    }

    const act = async (id: string, body: Record<string, unknown>) => {
        setBusy(id)
        setNotes((n) => ({ ...n, [id]: "" }))
        try {
            const res = await apiFetch(`/api/archive/review/${encodeURIComponent(sid)}/items/${encodeURIComponent(id)}`, { method: "POST", body: JSON.stringify(body) })
            if (!res.ok) throw new Error(String(res.status))
            const out = (await res.json()) as { item: ReviewItem; released?: boolean }
            setItems((list) => list.map((i) => (i.id === id ? out.item : i)))
            if (body.action === "bounds") setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== id)))
            if (body.action === "release" && out.released === false) {
                if (!page.ruleOn) setNotes((n) => ({ ...n, [id]: S.approvedRuleOff }))
                else if (page.release === "auto") setNotes((n) => ({ ...n, [id]: S.releasedNotPublic }))
            }
        } catch {
            setNotes((n) => ({ ...n, [id]: S.actionFailed }))
        } finally {
            setBusy(null)
        }
    }

    const zoomAt = ZOOMS.indexOf(zoom as (typeof ZOOMS)[number])
    const meta = S.reviewMeta(page.service.eventDate)
    // The state words follow the tenant's release mode from the page model: "Public" or "Members" for a released item.
    const words = S.statusWords(page.release)
    return (
        <main id="main-content" className="min-h-[calc(100dvh-5rem)] bg-background pt-14 text-foreground" data-testid="review-page">
            <div className={cn(PAGE_WIDTH_CLASS, "py-3")}>
                <Link href="/archive" className={cn(LINK, "mb-2 inline-flex min-h-11 items-center")}>
                    {S.back}
                </Link>
                <h1 className="truncate text-xl font-extrabold leading-tight" title={page.service.name}>
                    {page.service.name}
                </h1>
                <p className="tnum mt-0.5 text-xs font-medium text-muted-foreground">{meta}</p>
                <p className="mt-1 text-xs text-muted-foreground" data-testid="review-release-mode">
                    {page.release === "members" ? S.releaseMembers : S.releaseAuto}
                    {page.ruleOn ? "" : ` ${S.ruleOff}`}
                </p>

                <section aria-label={S.waveform}>
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                        <button
                            type="button"
                            className={ICON_BTN}
                            disabled={!page.hasMix}
                            aria-label={playing ? S.pauseService : S.playService}
                            aria-pressed={playing}
                            onClick={() => {
                                const el = audioRef.current
                                if (!el) return
                                if (el.paused) void el.play().catch(() => undefined)
                                else el.pause()
                            }}
                            data-testid="review-play"
                        >
                            {playing ? <Pause aria-hidden className="h-4 w-4 fill-current" /> : <Play aria-hidden className="ms-0.5 h-4 w-4 fill-current" />}
                        </button>
                        <span className="tnum text-xs text-muted-foreground">{page.hasMix ? `${clock(time)} / ${clock(durationSec)}` : S.noMixAudio}</span>
                        <span className="flex-1" />
                        <button type="button" className={ICON_BTN} aria-label={S.zoomOut} disabled={zoomAt <= 0} onClick={() => setZoom(ZOOMS[Math.max(0, zoomAt - 1)])}>
                            <ZoomOut aria-hidden className="h-4 w-4" />
                        </button>
                        <button type="button" className={ICON_BTN} aria-label={S.zoomIn} disabled={zoomAt >= ZOOMS.length - 1} onClick={() => setZoom(ZOOMS[Math.min(ZOOMS.length - 1, zoomAt + 1)])}>
                            <ZoomIn aria-hidden className="h-4 w-4" />
                        </button>
                    </div>
                    <Waveform
                        peaks={peaks}
                        words={words}
                        state={waveState}
                        durationSec={durationSec}
                        items={sorted}
                        bounds={bounds}
                        selectedId={selectedId}
                        zoom={zoom}
                        time={time}
                        onSelect={setSelectedId}
                        onEdge={onEdge}
                        onSeek={(sec) => seek(sec)}
                    />
                    <p className="mt-1 text-xs text-muted-foreground">{S.boundsHint}</p>
                    {page.hasMix ? (
                        <audio
                            ref={audioRef}
                            preload="none"
                            src={`/api/archive/review/${encodeURIComponent(sid)}/mix`}
                            data-testid="review-audio"
                            onPlay={(e) => {
                                claimPlayback(e.currentTarget)
                                setPlaying(true)
                            }}
                            onPause={() => setPlaying(false)}
                            onEnded={() => setPlaying(false)}
                            onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
                        />
                    ) : null}
                </section>

                <section aria-labelledby="review-items" className="mt-4">
                    <h2 id="review-items" className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        {S.itemsHeading}
                    </h2>
                    {sorted.length === 0 ? (
                        <p className="mt-1 text-sm text-muted-foreground" data-testid="review-empty">
                            {S.noItems}
                        </p>
                    ) : (
                        <ul className="mt-1 border-t border-rule" data-testid="review-items">
                            {sorted.map((it) => (
                                <ItemRow
                                    key={it.id}
                                    item={it}
                                    page={page}
                                    words={words}
                                    draft={drafts[it.id] ?? null}
                                    selected={selectedId === it.id}
                                    busy={busy === it.id}
                                    note={notes[it.id] || null}
                                    onSelect={() => setSelectedId(it.id)}
                                    onPlay={() => seek(bounds(it.id).startSec, true)}
                                    onAct={(body) => void act(it.id, body)}
                                    onDraft={(b) => setDrafts((d) => ({ ...d, [it.id]: b }))}
                                    onUndo={() => setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([k]) => k !== it.id)))}
                                />
                            ))}
                        </ul>
                    )}
                </section>
            </div>
        </main>
    )
}
