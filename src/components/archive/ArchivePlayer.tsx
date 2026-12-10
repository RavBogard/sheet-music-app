"use client"

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react"
import { Pause, Play } from "lucide-react"

import { claimPlayback, releasePlayback } from "@/lib/recordings/now-playing"
import { S } from "@/lib/archive/ui-strings"

/**
 * Service recording D1: the Archive's one persistent player. The provider sits
 * in the /archive layout, which stays mounted while a visitor moves between the
 * list, a service and a song's takes, so one audio element keeps playing and a
 * take switches by changing its source: nothing is rebuilt.
 *
 * Never imported from /perform (src/__tests__/perform-no-audio.test.ts).
 */
export interface PlayerTrack {
    /** Stable id of the thing playing (a recording id, or a service id for a whole mix). */
    id: string
    title: string
    /** Site-relative `/media/<name>` (or a legacy recording route). */
    src: string
}

interface PlayerApi {
    current: PlayerTrack | null
    playing: boolean
    /** Plays a track from `startSec` (default 0). The same track just resumes or seeks. */
    play: (track: PlayerTrack, startSec?: number) => void
    toggle: () => void
}

const Ctx = createContext<PlayerApi | null>(null)

export function useArchivePlayer(): PlayerApi {
    const v = useContext(Ctx)
    if (!v) throw new Error("useArchivePlayer needs an ArchivePlayerProvider")
    return v
}

function clock(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) return "0:00"
    const s = Math.floor(sec)
    const h = Math.floor(s / 3600)
    const m = Math.floor((s % 3600) / 60)
    const ss = String(s % 60).padStart(2, "0")
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`
}

export function ArchivePlayerProvider({ children }: { children: React.ReactNode }) {
    const audioRef = useRef<HTMLAudioElement>(null)
    const [current, setCurrent] = useState<PlayerTrack | null>(null)
    const [playing, setPlaying] = useState(false)
    const [time, setTime] = useState(0)
    const [duration, setDuration] = useState(0)
    const [failed, setFailed] = useState(false)
    const pendingStart = useRef<number | null>(null)
    const currentId = useRef<string | null>(null)

    useEffect(() => {
        const el = audioRef.current
        return () => {
            if (el) {
                el.pause()
                releasePlayback(el)
            }
        }
    }, [])

    const play = useCallback((track: PlayerTrack, startSec = 0) => {
        const el = audioRef.current
        if (!el) return
        setFailed(false)
        if (currentId.current === track.id) {
            el.currentTime = startSec
            void el.play().catch(() => setFailed(true))
            return
        }
        currentId.current = track.id
        pendingStart.current = startSec
        setCurrent(track)
        setTime(0)
        setDuration(0)
        el.src = track.src
        el.load()
        void el.play().catch(() => setFailed(true))
    }, [])

    const toggle = useCallback(() => {
        const el = audioRef.current
        if (!el || !currentId.current) return
        if (el.paused) {
            setFailed(false)
            void el.play().catch(() => setFailed(true))
        } else el.pause()
    }, [])

    const api = useMemo(() => ({ current, playing, play, toggle }), [current, playing, play, toggle])
    const known = duration > 0 && Number.isFinite(duration)
    const title = current?.title ?? ""

    return (
        <Ctx.Provider value={api}>
            <audio
                ref={audioRef}
                preload="none"
                data-testid="archive-audio"
                onPlay={(e) => {
                    claimPlayback(e.currentTarget)
                    setPlaying(true)
                }}
                onPause={() => setPlaying(false)}
                onEnded={() => {
                    setPlaying(false)
                    setTime(0)
                }}
                onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
                onLoadedMetadata={(e) => {
                    setDuration(e.currentTarget.duration)
                    if (pendingStart.current !== null && pendingStart.current > 0) e.currentTarget.currentTime = pendingStart.current
                    pendingStart.current = null
                }}
                onDurationChange={(e) => setDuration(e.currentTarget.duration)}
                onError={() => setFailed(true)}
            />
            <div className={current ? "pb-20" : undefined}>{children}</div>
            {current ? (
                <section
                    aria-label={S.player}
                    data-testid="archive-player"
                    className="fixed inset-x-0 bottom-0 z-30 border-t border-rule bg-background"
                >
                    <div className="mx-auto flex max-w-3xl items-center gap-2 px-3 py-1">
                        <button
                            type="button"
                            onClick={toggle}
                            aria-label={playing ? S.pause(title) : S.play(title)}
                            data-testid="archive-player-toggle"
                            className="touch-hit inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-input bg-background text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
                        >
                            {playing ? <Pause aria-hidden className="h-4 w-4 fill-current" /> : <Play aria-hidden className="ms-0.5 h-4 w-4 fill-current" />}
                        </button>
                        <div className="flex min-w-0 flex-1 flex-col justify-center">
                            <span className="truncate text-sm font-semibold text-foreground">{title}</span>
                            {failed ? (
                                <span role="alert" className="text-xs text-destructive">
                                    {S.playFailed}
                                </span>
                            ) : (
                                <div className="flex items-center gap-2">
                                    <input
                                        type="range"
                                        min={0}
                                        max={known ? duration : 0}
                                        step={1}
                                        value={known ? Math.min(time, duration) : 0}
                                        disabled={!known}
                                        aria-label={S.seek(title)}
                                        onChange={(e) => {
                                            const el = audioRef.current
                                            const v = Number(e.target.value)
                                            if (el) el.currentTime = v
                                            setTime(v)
                                        }}
                                        className="h-8 min-w-0 flex-1 cursor-pointer accent-foreground disabled:cursor-default disabled:opacity-40"
                                    />
                                    <span className="tnum w-14 shrink-0 text-end text-xs text-muted-foreground">{clock(time)}</span>
                                </div>
                            )}
                        </div>
                    </div>
                </section>
            ) : null}
        </Ctx.Provider>
    )
}

/** A round play/pause button for one track: it plays the track, or pauses it when it is the one playing. */
export function PlayButton({ track, startSec, label }: { track: PlayerTrack; startSec?: number; label?: string }) {
    const { current, playing, play, toggle } = useArchivePlayer()
    const mine = current?.id === track.id
    const on = mine && playing
    return (
        <button
            type="button"
            onClick={() => (mine && startSec === undefined ? toggle() : play(track, startSec))}
            aria-label={label ?? (on ? S.pause(track.title) : S.play(track.title))}
            aria-pressed={on}
            data-testid="archive-play"
            className="touch-hit inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-input bg-background text-foreground transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"
        >
            {on ? <Pause aria-hidden className="h-4 w-4 fill-current" /> : <Play aria-hidden className="ms-0.5 h-4 w-4 fill-current" />}
        </button>
    )
}

export { clock }
