"use client"

import { useState, useEffect, useRef, useMemo } from "react"
import { X, Search, Music, ListPlus } from "lucide-react"
import { Input } from "@/components/ui/input"
import { Button } from "@/components/ui/button"
import { useLibraryStore } from "@/lib/library-store"
import { useLibrary } from "@/hooks/use-library"
import { DriveFile } from "@/types/models"
import { useOrg } from "@/lib/org/org-context"
import { useT } from "@/i18n/client"
import { coreSectionLabel } from "@/lib/songs/picker-scope"
import { isBandTenant } from "@/lib/org/vocab"
// C5D-014: Radix Tabs removed from SearchOverlay — same structural failure
// as C4-004 on /library: `<Tabs><TabsList><TabsTrigger/>` auto-emits
// `aria-controls="radix-...-content-{val}"` pointing at TabsContent panels
// that don't exist (results render outside the Tabs subtree). Axe-core
// flagged it as `aria-valid-attr-value`. Replaced with a plain
// segmented-control: `role="group"` container + `aria-pressed` toggle
// buttons. No ARIA tab semantics claimed → no panel obligation. Mirrors
// the `SongChartsLibrary.tsx` C4-004 fix at `e2214bc92`.
import Fuse from "fuse.js"

/** Only show chart files (PDF, MusicXML, ChordPro) — exclude audio files */
const isChartFile = (f: DriveFile) =>
    !f.mimeType.startsWith("audio/") &&
    !/\.(mp3|wav|m4a|ogg|flac|aac|wma)$/i.test(f.name)

interface SearchOverlayProps {
    isOpen: boolean
    onClose: () => void
    onSelect: (file: DriveFile) => void
    /** If set, overlay is in "replace" mode for this track */
    replacingTrackId?: string | null
    /** File IDs already in the setlist (to mark as "already added") */
    currentTrackFileIds?: Set<string>
    /** Whether the current user can add songs to setlists */
    canAddToSetlist?: boolean
    /** Callback to add a file to a setlist via the bottom sheet picker */
    onAddToSetlist?: (file: DriveFile) => void
}

export function SearchOverlay({
    isOpen,
    onClose,
    onSelect,
    replacingTrackId,
    currentTrackFileIds,
    canAddToSetlist,
    onAddToSetlist,
}: SearchOverlayProps) {
    const org = useOrg()
    const t = useT()
    const [query, setQuery] = useState("")
    const [collection, setCollection] = useState<"core" | "supplemental" | "nava">("core")
    const inputRef = useRef<HTMLInputElement>(null)
    const { allFiles } = useLibraryStore()
    
    // Fetch the correct library catalog into the hydration store based on the active tab
    useLibrary(false, collection)

    // Build Fuse index for search
    const fuse = useMemo(() => {
        // Only index non-folder files
        const files = allFiles.filter((f) => !f.mimeType.includes("folder") && isChartFile(f))
        return new Fuse(files, {
            keys: ["name"],
            threshold: 0.4,
            distance: 200,
        })
    }, [allFiles])

    // Focus the search input when overlay opens
    useEffect(() => {
        if (isOpen) {
            setQuery("")
            // Small delay to let the overlay render before focusing
            const timer = setTimeout(() => inputRef.current?.focus(), 100)
            return () => clearTimeout(timer)
        }
    }, [isOpen])

    // Search results — show all matches (no artificial limits)
    const results = useMemo(() => {
        if (!query.trim()) {
            return allFiles
                .filter((f) => !f.mimeType.includes("folder") && isChartFile(f))
        }
        return fuse.search(query).map((r) => r.item)
    }, [query, fuse, allFiles])

    const handleSelect = (file: DriveFile) => {
        onSelect(file)
        onClose()
    }

    if (!isOpen) return null

    return (
        <div className="fixed inset-0 z-50 bg-background/95 backdrop-blur-sm flex flex-col">
            {/* Header */}
            <div className="flex flex-col gap-3 px-4 py-3 border-b border-border">
                <div className="flex items-center gap-3">
                    <Button variant="ghost" size="icon" onClick={onClose} aria-label={t("library.overlay.close")} className="shrink-0">
                        <X className="h-5 w-5" />
                    </Button>
                    <div className="flex-1 relative">
                        <Search className="absolute start-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                        <Input
                            ref={inputRef}
                            value={query}
                            onChange={(e) => setQuery(e.target.value)}
                            placeholder={replacingTrackId ? t("library.overlay.replacePlaceholder") : t("library.overlay.addPlaceholder")}
                            aria-label={replacingTrackId ? t("library.overlay.replaceLabel") : t("library.overlay.addLabel")}
                            className="ps-9 h-10"
                            autoComplete="off"
                            autoCorrect="off"
                        />
                    </div>
                </div>
                
                {/* Collection Toggle — plain segmented control; see C5D-014 note on imports.
                    A band has the one collection, so nothing to toggle. */}
                {!isBandTenant(org) && <div
                    role="group"
                    aria-label={t("library.overlay.collectionGroup")}
                    className="w-full max-w-sm mx-auto grid grid-cols-3 gap-1 p-1 rounded-md bg-muted/50"
                >
                    {([
                        { value: "core" as const, label: coreSectionLabel(org) },
                        // i18n-ignore: collection (book) name, data — not translated
                        { value: "supplemental" as const, label: "Shireinu" },
                        // i18n-ignore: collection (book) name, data — not translated
                        { value: "nava" as const, label: "Nava Tehilah" },
                    ]).map(({ value, label }) => {
                        const active = collection === value
                        return (
                            <button
                                key={value}
                                type="button"
                                aria-pressed={active}
                                data-state={active ? "active" : "inactive"}
                                onClick={() => setCollection(value)}
                                className="inline-flex items-center justify-center rounded-sm px-3 py-1.5 text-sm font-medium cursor-pointer transition-colors data-[state=active]:bg-background data-[state=active]:text-foreground data-[state=active]:shadow-sm data-[state=inactive]:text-muted-foreground data-[state=inactive]:hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand"
                            >
                                {label}
                            </button>
                        )
                    })}
                </div>}
            </div>

            {/* Results */}
            <div className="flex-1 overflow-y-auto">
                <div className="max-w-3xl mx-auto px-4 py-2">
                    {results.length === 0 && query.trim() && (
                        <div className="text-center py-12 text-muted-foreground">
                            <p className="text-sm">{t("library.overlay.noResults", { query })}</p>
                        </div>
                    )}

                    {results.length === 0 && !query.trim() && (
                        <div className="text-center py-12 text-muted-foreground">
                            <p className="text-sm">{t("library.overlay.empty")}</p>
                        </div>
                    )}

                    {results.map((file) => {
                        const isAlreadyAdded = currentTrackFileIds?.has(file.id)
                        const cleanName = file.name
                            .replace(/\.(pdf|musicxml|xml|mxl)$/i, "")
                            .replace(/_/g, " ")
                            .replace(/-/g, " ")
                            .trim()

                        return (
                            <button
                                key={file.id}
                                className={`w-full flex items-center gap-3 px-3 py-3 rounded-lg text-start transition-colors
                                    ${isAlreadyAdded
                                        ? "opacity-50 cursor-default"
                                        : "hover:bg-accent/50 active:bg-accent cursor-pointer"
                                    }
                                `}
                                style={{ minHeight: "44px" }}
                                onClick={() => !isAlreadyAdded && handleSelect(file)}
                                disabled={isAlreadyAdded}
                            >
                                <div className="shrink-0 text-muted-foreground/40">
                                    <Music className="h-4 w-4" />
                                </div>
                                <div className="flex-1 min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="font-medium text-foreground truncate block">
                                            {cleanName || file.name}
                                        </span>
                                        {file.collection === 'supplemental' ? (
                                            <span className="text-xs font-medium bg-caution/10 text-caution dark:text-caution px-1.5 py-0.5 rounded-md border border-caution/20 shrink-0 mt-0.5">
                                                {/* i18n-ignore: collection (book) name, data — not translated */}
                                                Shireinu
                                            </span>
                                        ) : file.collection === 'nava' ? (
                                            <span className="text-xs font-medium bg-brand/10 text-brand dark:text-brand px-1.5 py-0.5 rounded-md border border-brand/20 shrink-0 mt-0.5">
                                                {/* i18n-ignore: collection (book) name, data — not translated */}
                                                Nava Tehilah
                                            </span>
                                        ) : (
                                            <span className="text-xs font-medium bg-brand/10 text-brand px-1.5 py-0.5 rounded-md border border-brand/20 shrink-0 mt-0.5">
                                                {t("org.library.ownBadge")}
                                            </span>
                                        )}
                                    </div>
                                    {file.metadata?.key && (
                                        <span className="text-xs text-muted-foreground mt-0.5 block">
                                            {t("library.overlay.keyLabel", { key: file.metadata.key })}
                                        </span>
                                    )}
                                </div>
                                {isAlreadyAdded && (
                                    <span className="text-xs text-muted-foreground shrink-0">{t("library.overlay.added")}</span>
                                )}
                                {canAddToSetlist && onAddToSetlist && (
                                    <Button
                                        size="sm"
                                        variant="ghost"
                                        className="shrink-0 text-xs opacity-70 hover:opacity-100"
                                        onClick={(e) => {
                                            e.stopPropagation()
                                            onAddToSetlist(file)
                                        }}
                                    >
                                        <ListPlus className="h-3.5 w-3.5 me-1" />
                                        {t("library.overlay.addToSetlist")}
                                    </Button>
                                )}
                            </button>
                        )
                    })}
                </div>
            </div>
        </div>
    )
}
