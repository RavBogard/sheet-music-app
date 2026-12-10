'use client'

import Link from 'next/link'
import type { ReactNode } from 'react'
import { AudioLines, ChevronLeft, LayoutDashboard, Pencil, Play } from 'lucide-react'

import { DirectionalIcon } from '@/components/i18n/DirectionalIcon'
import { useT } from '@/i18n/client'
import { PAGE_WIDTH_CLASS } from "@/components/layout/Page"
import { cn } from '@/lib/utils'

import { SyncIndicator, type SyncIndicatorProps } from './SyncIndicator'

export interface SetlistGridTopBarProps {
    name: string
    /** Not shown: the title carries the date. Kept so callers need no change. */
    eventDateLabel?: string
    /** Web refresh: the rest of the status line after the date
     *  ("24 songs", "24/24 charts", "Updated 3 hours ago"). */
    statusParts?: string[]
    onBack: () => void
    syncProps?: SyncIndicatorProps
    /** v70-09: when provided, renders a pencil edit button beside the name
     *  that opens the setlist metadata editor. Omitted by callers (e.g. the
     *  perform view) that don't offer metadata editing. */
    onEditMeta?: () => void
    /** WEB-12: link to the band view of this setlist (Perform). Omitted when Perform is off. */
    performHref?: string
    /** Recordings: link to the quiet Listen page for this setlist. Never shown in Perform. */
    listenHref?: string
    /** Stage maps: link to this setlist's stage plan. Omitted when the feature is off. */
    stageHref?: string
    /** Service recording: the Record / Stop control (band leaders; renders nothing otherwise). */
    recordSlot?: ReactNode
    /** Rehearse / Perform / Edit switch. When given it replaces the two links above. */
    modeSlot?: ReactNode
    /** BET-5: the gig line under the status line (band tenants). */
    gigSlot?: ReactNode
    /** BET-6: the parasha, joined to the meta line (an inline node). */
    metaSlot?: ReactNode
    /** BET-6: a Beit Mitzvah service's line under the meta line. */
    familySlot?: ReactNode
}

/**
 * The setlist editor's head row (Option B, 2026-11-01): the title at 1rem/800,
 * ONE meta line under it, and the one blue Perform button on the right, drawn
 * small with a 44px hit area. It sticks just under the shell's top bar so
 * Perform is always one tap away.
 */
export function SetlistGridTopBar({
    name,
    statusParts = [],
    onBack,
    syncProps,
    onEditMeta,
    performHref,
    listenHref,
    stageHref,
    recordSlot,
    modeSlot,
    gigSlot,
    metaSlot,
    familySlot,
}: SetlistGridTopBarProps) {
    const t = useT()
    const status = statusParts.filter((p): p is string => Boolean(p))
    return (
        <header
            data-testid="setlist-grid-top-bar"
            className="sticky top-14 z-20 w-full bg-background/95 supports-[backdrop-filter]:bg-background/85 backdrop-blur-md border-b border-rule"
        >
            {/* ONE row at every width (Daniel 2026-11-01: the head took too
                much of a phone before the first song). The title and meta line
                truncate; Perform is icon-only below sm. */}
            <div className={cn(PAGE_WIDTH_CLASS, "flex items-center gap-x-2 sm:gap-x-3 py-1")}>
                <div className="flex min-w-0 flex-1 items-center gap-1 sm:gap-2">
                <button
                    type="button"
                    onClick={onBack}
                    aria-label={t('setlistGrid.back')}
                    className={cn(
                        'inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-md -ms-2',
                        'text-foreground hover:bg-accent',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        'transition-colors',
                    )}
                >
                    <DirectionalIcon icon={ChevronLeft} aria-hidden className="h-5 w-5" />
                </button>

                <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1 min-w-0">
                        <h1 className="min-w-0 truncate text-base font-extrabold leading-tight text-foreground" title={name || undefined}>
                            {name || t('setlistGrid.newSetlist')}
                        </h1>
                        {onEditMeta ? (
                            <button
                                type="button"
                                onClick={onEditMeta}
                                aria-label={t('setlistGrid.editSetlistDetails')}
                                className={cn(
                                    'touch-hit inline-flex h-7 w-7 items-center justify-center rounded-md flex-shrink-0',
                                    'text-muted-foreground hover:text-foreground hover:bg-accent',
                                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                    'transition-colors',
                                )}
                            >
                                <Pencil aria-hidden className="h-3.5 w-3.5" />
                            </button>
                        ) : null}
                    </div>
                    {status.length > 0 || metaSlot ? (
                        // Option B: ONE meta line; it truncates, never wraps.
                        <p
                            data-testid="setlist-status-line"
                            className="tnum truncate text-xs font-medium text-muted-foreground"
                        >
                            {status.map((part, i) => (
                                <span key={i}>
                                    {i > 0 ? <span aria-hidden="true"> · </span> : null}
                                    <span>{part}</span>
                                </span>
                            ))}
                            {metaSlot}
                        </p>
                    ) : null}
                    {familySlot}
                    {gigSlot}
                </div>
                </div>

                <div className="flex items-center gap-1.5 sm:gap-3 flex-shrink-0">
                    <SyncIndicator {...syncProps} />
                    {recordSlot ?? null}
                    {stageHref ? (
                        <Link
                            href={stageHref}
                            data-testid="setlist-grid-stage-link"
                            aria-label={t('stage.openStageMap')}
                            className={cn(
                                'touch-hit inline-flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-md px-2.5',
                                'border border-border text-foreground text-sm font-semibold hover:bg-accent',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                'transition-colors',
                            )}
                        >
                            <LayoutDashboard aria-hidden className="h-4 w-4" />
                            <span className="hidden lg:inline">{t('stage.openStageMap')}</span>
                        </Link>
                    ) : null}
                    {modeSlot ?? null}
                    {!modeSlot && listenHref ? (
                        <Link
                            href={listenHref}
                            data-testid="setlist-grid-listen-link"
                            title={t('recordings.rehearseAria', { name })}
                            className={cn(
                                'touch-hit inline-flex h-9 items-center justify-center gap-1.5 rounded-md px-2.5 sm:px-3.5',
                                'border border-brand/50 text-brand text-sm font-semibold hover:bg-brand/10',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                                'transition-colors',
                            )}
                        >
                            <AudioLines aria-hidden className="h-4 w-4" />
                            <span>{t('recordings.rehearse')}</span>
                        </Link>
                    ) : null}
                    {!modeSlot && performHref ? (
                        <Link
                            href={performHref}
                            data-testid="setlist-grid-perform-link"
                            aria-label={t('setlistGrid.performLink')}
                            className={cn(
                                'touch-hit inline-flex h-9 min-w-9 items-center justify-center gap-1.5 rounded-md px-2.5 sm:px-3.5',
                                'bg-primary text-primary-foreground text-sm font-bold',
                                'hover:bg-primary/90 active:bg-primary/85 transition-colors',
                                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background',
                            )}
                        >
                            <Play aria-hidden className="h-3.5 w-3.5 fill-current" />
                            <span className="hidden sm:inline">{t('setlistGrid.performLink')}</span>
                        </Link>
                    ) : null}
                </div>
            </div>
        </header>
    )
}
