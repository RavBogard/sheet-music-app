"use client"

import { useCallback, useEffect, useState } from "react"
import { apiFetch } from "@/lib/api-client"
import { useAuth } from "@/lib/auth-context"
import type { RecallPreviewChange } from "@/hooks/use-saved-mixes"

/**
 * The musician's own wedges and usual mix (Monitors from the map, slice C):
 * `/api/monitor/my-wedges` for the labels, `/api/monitor/mixes/recall` with
 * `source: "usual"` for "Load my usual mix", `/api/monitor/usual-mix` for
 * "Save this as my usual mix". The server decides everything (ownership,
 * ceilings, shared wedges); this hook only carries the answers.
 */

export interface MyWedge {
    busIndex: number
    position?: string
    wedge?: string
    shared: boolean
    fromPlan: boolean
    expiresAt?: number
}

interface MyWedgesBody {
    ok: true
    wedges: MyWedge[]
    usual: { updatedAt: number } | null
}

export interface UsualPreview {
    changes: RecallPreviewChange[]
    newSourcesOff: number
    heldAtLimit: number
}

export type UsualResult<T = object> = ({ ok: true } & T) | { ok: false; code: string }

/** Concurrent callers (the wedge bar and the switcher) share one request. */
let inflight: Promise<MyWedgesBody | null> | null = null

async function fetchWedges(): Promise<MyWedgesBody | null> {
    if (!inflight) {
        inflight = (async () => {
            try {
                const res = await apiFetch("/api/monitor/my-wedges")
                const body = (await res.json().catch(() => null)) as MyWedgesBody | null
                return res.ok && body?.ok ? body : null
            } catch {
                return null
            }
        })().finally(() => {
            inflight = null
        })
    }
    return inflight
}

async function post(path: string, payload: unknown): Promise<{ ok: boolean; status: number; body: Record<string, unknown> | null }> {
    const res = await apiFetch(path, { method: "POST", body: JSON.stringify(payload) })
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null
    return { ok: res.ok, status: res.status, body }
}

function codeOf(body: Record<string, unknown> | null, status: number): string {
    const code = (body?.error as { machine_code?: unknown } | undefined)?.machine_code
    return typeof code === "string" ? code : `http_${status}`
}

/** Pass `enabled: false` to skip the request (a screen that will not show it). */
export function useMyWedges(enabled = true, refreshKey = "") {
    const { user } = useAuth()
    const [data, setData] = useState<MyWedgesBody | null>(null)
    const [loaded, setLoaded] = useState(false)
    const uid = user?.uid ?? null

    const reload = useCallback(async () => {
        if (!uid || !enabled) return
        setData(await fetchWedges())
        setLoaded(true)
    }, [uid, enabled])

    // Refetch when the set of buses changes (a grant opened or closed).
    useEffect(() => {
        void reload()
    }, [reload, refreshKey])

    const wedgeFor = useCallback((bus: number | null | undefined) => data?.wedges.find((w) => w.busIndex === bus) ?? null, [data])

    return { loaded, wedgeFor, usual: data?.usual ?? null, reload }
}

export async function previewUsualMix(busIndex: number): Promise<UsualResult<{ preview: UsualPreview }>> {
    try {
        const r = await post("/api/monitor/mixes/recall", { source: "usual", busIndex, dryRun: true })
        if (!r.ok || !r.body) return { ok: false, code: codeOf(r.body, r.status) }
        const usual = (r.body.usual ?? {}) as { newSourcesOff?: number; heldAtLimit?: number }
        return {
            ok: true,
            preview: {
                changes: Array.isArray(r.body.changes) ? (r.body.changes as RecallPreviewChange[]) : [],
                newSourcesOff: usual.newSourcesOff ?? 0,
                heldAtLimit: usual.heldAtLimit ?? 0,
            },
        }
    } catch {
        return { ok: false, code: "network" }
    }
}

export async function loadUsualMix(busIndex: number): Promise<UsualResult<{ partial: boolean }>> {
    try {
        const r = await post("/api/monitor/mixes/recall", { source: "usual", busIndex, dryRun: false })
        if (!r.ok || !r.body) return { ok: false, code: codeOf(r.body, r.status) }
        return { ok: true, partial: r.body.committed === "partial" }
    } catch {
        return { ok: false, code: "network" }
    }
}

export async function saveUsualMix(busIndex: number): Promise<UsualResult> {
    try {
        const r = await post("/api/monitor/usual-mix", { busIndex })
        return r.ok ? { ok: true } : { ok: false, code: codeOf(r.body, r.status) }
    } catch {
        return { ok: false, code: "network" }
    }
}
