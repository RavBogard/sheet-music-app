"use client"

import { useCallback, useEffect, useState } from "react"

import { apiFetch } from "@/lib/api-client"
import type { RecorderSummary } from "@/lib/service-recordings/ui-format"

export interface RecordersState {
    recorders: RecorderSummary[] | null
    error: boolean
    reload: () => void
}

/**
 * Reads GET /api/recorders (leaders and engineers only) and re-reads on an
 * interval while the tab is visible. A plain poll: no realtime listener.
 * `enabled` false makes no request at all.
 */
export function useRecorders(enabled: boolean, intervalMs = 60_000): RecordersState {
    const [recorders, setRecorders] = useState<RecorderSummary[] | null>(null)
    const [error, setError] = useState(false)
    const [tick, setTick] = useState(0)
    const reload = useCallback(() => setTick((n) => n + 1), [])

    useEffect(() => {
        if (!enabled) return
        let live = true
        const load = async () => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return
            try {
                const res = await apiFetch("/api/recorders", { cache: "no-store" })
                if (!res.ok) throw new Error(String(res.status))
                const body = (await res.json()) as { recorders?: RecorderSummary[] }
                if (live) {
                    setRecorders(Array.isArray(body.recorders) ? body.recorders : [])
                    setError(false)
                }
            } catch {
                if (live) setError(true)
            }
        }
        void load()
        const id = setInterval(load, intervalMs)
        return () => {
            live = false
            clearInterval(id)
        }
    }, [enabled, intervalMs, tick])

    return { recorders, error, reload }
}
