"use client"

import { Music2 } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useMusicStore } from "@/lib/store"
import { useLibraryStore } from "@/lib/library-store"
import { useT } from "@/i18n/client"
import { cn } from "@/lib/utils"

/**
 * Per-device switch between a chart's PDF and its live view. Shown only for
 * a chart that has a source beside its PDF. Default off, persisted in
 * `music-storage` (`liveViewEnabled`), so each iPad keeps its own setting and
 * the PDF stays what everyone sees unless they choose otherwise.
 */
export function LiveViewToggle({ className }: { className?: string }) {
    const t = useT()
    const enabled = useMusicStore((s) => s.liveViewEnabled)
    const setEnabled = useMusicStore((s) => s.setLiveViewEnabled)
    const fileId = useMusicStore((s) => s.playbackQueue[s.queueIndex]?.fileId)
    const hasSource = useLibraryStore((s) => (fileId ? s.allFiles.find((f) => f.id === fileId)?.hasSource === true : false))
    if (!hasSource) return null
    const label = t("perform.toolbar.liveView")
    return (
        <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="live-view-toggle"
            aria-pressed={enabled}
            aria-label={label}
            title={label}
            onClick={() => setEnabled(!enabled)}
            className={cn(
                "h-11 min-w-11 cursor-pointer [touch-action:manipulation]",
                enabled ? "text-primary bg-primary/10 hover:bg-primary/15" : "text-muted-foreground",
                className,
            )}
        >
            <Music2 className="h-5 w-5" aria-hidden="true" />
        </Button>
    )
}
