"use client"

import { useMemo, useState } from "react"
import Link from "next/link"
import { Download } from "lucide-react"

import { PAGE_WIDTH_CLASS } from "@/components/layout/Page"
import { cn } from "@/lib/utils"
import { filterIndex } from "@/lib/archive/fold"
import { S } from "@/lib/archive/ui-strings"
import type { ArchiveIndexEntry, ArchiveItem, ArchiveServicePage, ArchiveSongPage } from "@/lib/archive/types"

import { PlayButton, clock } from "./ArchivePlayer"

const ROW = "flex min-h-[3rem] items-center gap-2 border-b border-rule py-1"
const FIELD =
    "h-11 rounded-md border border-input bg-background px-3 text-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const LINK =
    "cursor-pointer text-sm font-semibold text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
const DL =
    "touch-hit inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring motion-reduce:transition-none"

function Shell({ title, meta, back, children }: { title: string; meta?: string; back?: boolean; children: React.ReactNode }) {
    return (
        <main id="main-content" className="min-h-[calc(100dvh-5rem)] bg-background pt-14 text-foreground">
            <div className={cn(PAGE_WIDTH_CLASS, "py-3")}>
                {back ? (
                    <Link href="/archive" className={cn(LINK, "mb-2 inline-flex min-h-11 items-center font-medium")}>
                        {S.back}
                    </Link>
                ) : null}
                <h1 className="truncate text-xl font-extrabold leading-tight" title={title}>
                    {title}
                </h1>
                {meta ? <p className="tnum mt-0.5 text-xs font-medium text-muted-foreground">{meta}</p> : null}
                {children}
            </div>
        </main>
    )
}

function DownloadLink({ url, title }: { url: string; title: string }) {
    return (
        <a href={url} download aria-label={S.downloadItem(title)} data-testid="archive-download" className={DL}>
            <Download aria-hidden className="h-4 w-4" />
        </a>
    )
}

// ── Archive list ───────────────────────────────────────────────────────────

export function ArchiveListView({ services }: { services: ArchiveIndexEntry[] }) {
    const [query, setQuery] = useState("")
    const [year, setYear] = useState<number | null>(null)
    const [kind, setKind] = useState<string | null>(null)
    const years = useMemo(() => [...new Set(services.map((s) => s.year))].sort((a, b) => b - a), [services])
    const kinds = useMemo(() => [...new Set(services.map((s) => s.serviceType).filter((k): k is string => !!k))].sort(), [services])
    const shown = useMemo(() => filterIndex(services, { query, year, serviceType: kind }), [services, query, year, kind])

    return (
        <Shell title={S.title} meta={S.pageMeta(services.length)}>
            {services.length === 0 ? (
                <p data-testid="archive-empty" className="mt-6 text-base text-muted-foreground">
                    {S.empty}
                </p>
            ) : (
                <>
                    <div className="mt-3 flex flex-wrap items-end gap-2">
                        <label className="flex min-w-[12rem] flex-1 flex-col gap-1 text-xs font-semibold text-muted-foreground">
                            {S.searchLabel}
                            <input
                                type="search"
                                value={query}
                                onChange={(e) => setQuery(e.target.value)}
                                placeholder={S.searchPlaceholder}
                                data-testid="archive-search"
                                className={FIELD}
                            />
                        </label>
                        <label className="flex flex-col gap-1 text-xs font-semibold text-muted-foreground">
                            {S.yearLabel}
                            <select
                                value={year ?? ""}
                                onChange={(e) => setYear(e.target.value ? Number(e.target.value) : null)}
                                data-testid="archive-year"
                                className={FIELD}
                            >
                                <option value="">{S.allYears}</option>
                                {years.map((y) => (
                                    <option key={y} value={y}>
                                        {y}
                                    </option>
                                ))}
                            </select>
                        </label>
                        {kinds.length > 0 ? (
                            <label className="flex flex-col gap-1 text-xs font-semibold text-muted-foreground">
                                {S.kindLabel}
                                <select value={kind ?? ""} onChange={(e) => setKind(e.target.value || null)} data-testid="archive-kind" className={FIELD}>
                                    <option value="">{S.allKinds}</option>
                                    {kinds.map((k) => (
                                        <option key={k} value={k}>
                                            {k}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        ) : null}
                    </div>
                    {shown.length === 0 ? (
                        <p data-testid="archive-no-matches" className="mt-6 text-base text-muted-foreground">
                            {S.noMatches}
                        </p>
                    ) : (
                        <ul className="mt-3 border-t border-rule" data-testid="archive-list">
                            {shown.map((s) => (
                                <li key={s.id} className={ROW} data-testid="archive-row">
                                    <span className="tnum w-24 shrink-0 text-sm text-muted-foreground">{s.eventDate}</span>
                                    <Link href={`/archive/s/${encodeURIComponent(s.id)}`} className={cn(LINK, "min-h-11 min-w-0 flex-1 truncate py-2.5")}>
                                        {s.name}
                                    </Link>
                                    {s.serviceType ? <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">{s.serviceType}</span> : null}
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}
        </Shell>
    )
}

// ── Service page ───────────────────────────────────────────────────────────

function ItemRow({ item, songLink }: { item: ArchiveItem; songLink: boolean }) {
    const track = item.mediaUrl ? { id: item.id, title: item.title, src: item.mediaUrl } : null
    return (
        <li className={ROW} data-testid="archive-item">
            {track ? <PlayButton track={track} /> : <span className="w-11 shrink-0" aria-hidden />}
            <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{item.title}</p>
                {item.kind === "teaching" ? (
                    <p className="truncate text-xs text-muted-foreground">
                        {[item.teachingKind ? S.kindWords[item.teachingKind] : null, item.speaker].filter(Boolean).join(" · ")}
                    </p>
                ) : null}
            </div>
            {songLink && item.songId ? (
                <Link href={`/archive/song/${encodeURIComponent(item.songId)}`} data-testid="archive-song-link" className={cn(LINK, "inline-flex min-h-11 shrink-0 items-center text-xs font-medium")}>
                    {S.otherTakes}
                </Link>
            ) : null}
            {item.mediaUrl ? <DownloadLink url={item.mediaUrl} title={item.title} /> : null}
        </li>
    )
}

export function ServicePageView({ page }: { page: ArchiveServicePage }) {
    const { service, songs, teachings } = page
    const whole = service.mediaUrl ? { id: service.id, title: service.name, src: service.mediaUrl } : null
    // Chapters are named in the service's own order; opening one plays the whole service from there.
    const meta = [service.eventDate, service.ledBy ? S.ledBy(service.ledBy) : null].filter(Boolean).join(" · ")
    return (
        <Shell title={service.name} meta={meta} back>
            <section aria-label={S.wholeService} className="mt-3">
                <div className={cn(ROW, "border-t")}>
                    {whole ? <PlayButton track={whole} /> : <span className="w-11 shrink-0" aria-hidden />}
                    <p className="min-w-0 flex-1 truncate text-sm font-semibold">{whole ? S.wholeService : S.noAudio}</p>
                    {whole ? <DownloadLink url={whole.src} title={service.name} /> : null}
                </div>
                {service.chapters.length > 0 && whole ? (
                    <div className="mt-2">
                        <h2 className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{S.chaptersHeading}</h2>
                        <ol className="mt-1" data-testid="archive-chapters">
                            {service.chapters.map((c) => (
                                <li key={`${c.atSec}-${c.title}`} className="flex items-center gap-2 border-b border-rule">
                                    <span className="tnum w-14 shrink-0 text-xs text-muted-foreground">{clock(c.atSec)}</span>
                                    <PlayButton track={whole} startSec={c.atSec} label={S.jumpTo(c.title)} />
                                    <span className="min-w-0 flex-1 truncate text-sm">{c.title}</span>
                                </li>
                            ))}
                        </ol>
                    </div>
                ) : null}
            </section>
            <section aria-labelledby="archive-songs" className="mt-4">
                <h2 id="archive-songs" className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {S.songsHeading}
                </h2>
                {songs.length === 0 ? (
                    <p data-testid="archive-no-songs" className="mt-1 text-sm text-muted-foreground">
                        {S.noSongs}
                    </p>
                ) : (
                    <ul className="mt-1 border-t border-rule" data-testid="archive-songs">
                        {songs.map((s) => (
                            <ItemRow key={s.id} item={s} songLink />
                        ))}
                    </ul>
                )}
            </section>
            <section aria-labelledby="archive-teachings" className="mt-4">
                <h2 id="archive-teachings" className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    {S.teachingsHeading}
                </h2>
                {teachings.length === 0 ? (
                    <p data-testid="archive-no-teachings" className="mt-1 text-sm text-muted-foreground">
                        {S.noTeachings}
                    </p>
                ) : (
                    <ul className="mt-1 border-t border-rule" data-testid="archive-teachings">
                        {teachings.map((s) => (
                            <ItemRow key={s.id} item={s} songLink={false} />
                        ))}
                    </ul>
                )}
            </section>
        </Shell>
    )
}

// ── Song takes ─────────────────────────────────────────────────────────────

export function SongPageView({ page }: { page: ArchiveSongPage }) {
    return (
        <Shell title={page.title} meta={S.takesCount(page.takes.length)} back>
            {page.takes.length === 0 ? (
                <p data-testid="archive-no-takes" className="mt-6 text-base text-muted-foreground">
                    {S.noTakes}
                </p>
            ) : (
                <ul className="mt-3 border-t border-rule" data-testid="archive-takes">
                    {page.takes.map((t) => {
                        const track = t.mediaUrl ? { id: t.id, title: t.title, src: t.mediaUrl } : null
                        return (
                            <li key={t.id} className={ROW} data-testid="archive-take" data-featured={t.featured ? "true" : "false"}>
                                {track ? <PlayButton track={track} /> : <span className="w-11 shrink-0" aria-hidden />}
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-sm font-semibold">
                                        {t.eventDate ?? t.createdAt.slice(0, 10)}
                                        {t.featured ? (
                                            <span data-testid="archive-featured" className="ms-2 rounded border border-border px-1.5 py-0.5 text-[11px] font-semibold uppercase tracking-wide">
                                                {S.featured}
                                            </span>
                                        ) : null}
                                    </p>
                                    {t.serviceName ? <p className="truncate text-xs text-muted-foreground">{S.fromService(t.serviceName)}</p> : null}
                                </div>
                                {t.serviceId ? (
                                    <Link href={`/archive/s/${encodeURIComponent(t.serviceId)}`} className={cn(LINK, "inline-flex min-h-11 shrink-0 items-center text-xs font-medium")}>
                                        {S.openService}
                                    </Link>
                                ) : null}
                                {t.mediaUrl ? <DownloadLink url={t.mediaUrl} title={t.title} /> : null}
                            </li>
                        )
                    })}
                </ul>
            )}
        </Shell>
    )
}
