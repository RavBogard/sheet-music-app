"use client"

import { useRef } from "react"

import { S } from "@/lib/archive/ui-strings"
import type { ArchiveChapter } from "@/lib/archive/types"

import { clock } from "./ArchivePlayer"

/**
 * Service recording E: the whole embed. A title, a date, one audio element, the
 * chapter list of a service (a click seeks) and a link back to the Archive. No
 * app chrome, no navigation, no sign-in state, no artwork.
 *
 * Never imported from /perform (src/__tests__/perform-no-audio.test.ts).
 */
const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"

export function EmbedPlayer({ title, date, src, chapters, archiveUrl }: { title: string; date: string; src: string; chapters: ArchiveChapter[]; archiveUrl: string }) {
    const audio = useRef<HTMLAudioElement>(null)
    const seek = (sec: number) => {
        const el = audio.current
        if (!el) return
        el.currentTime = sec
        void el.play().catch(() => undefined)
    }
    return (
        <main id="main-content" className="min-h-dvh bg-background p-3 text-foreground">
            <h1 className="text-base font-extrabold leading-tight">{title}</h1>
            <p className="tnum mt-0.5 text-xs font-medium text-muted-foreground">{date}</p>
            <audio ref={audio} controls preload="none" src={src} aria-label={title} className={`mt-2 w-full ${FOCUS}`} data-testid="embed-audio" />
            {chapters.length > 0 ? (
                <section aria-labelledby="embed-chapters" className="mt-2">
                    <h2 id="embed-chapters" className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        {S.chaptersHeading}
                    </h2>
                    <ol className="mt-1 border-t border-rule" data-testid="embed-chapters">
                        {chapters.map((c) => (
                            <li key={`${c.atSec}-${c.title}`} className="border-b border-rule">
                                <button
                                    type="button"
                                    onClick={() => seek(c.atSec)}
                                    aria-label={S.jumpTo(c.title)}
                                    className={`flex min-h-11 w-full cursor-pointer items-center gap-2 text-start text-sm ${FOCUS}`}
                                >
                                    <span className="tnum w-14 shrink-0 text-xs text-muted-foreground">{clock(c.atSec)}</span>
                                    <span className="min-w-0 flex-1 truncate">{c.title}</span>
                                </button>
                            </li>
                        ))}
                    </ol>
                </section>
            ) : null}
            <a
                href={archiveUrl}
                target="_blank"
                rel="noopener"
                className={`mt-2 inline-flex min-h-11 items-center text-sm font-semibold underline-offset-2 hover:underline ${FOCUS}`}
            >
                {S.embedOpenArchive}
            </a>
        </main>
    )
}
