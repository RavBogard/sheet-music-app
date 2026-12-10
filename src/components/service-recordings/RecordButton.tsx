"use client"

import { useEffect, useState } from "react"
import { Circle, Square } from "lucide-react"

import { apiFetch } from "@/lib/api-client"
import { useAuth } from "@/lib/auth-context"
import { useFeature } from "@/lib/org/use-feature"
import { S } from "@/lib/service-recordings/ui-strings"
import { recordingState } from "@/lib/service-recordings/ui-format"
import { useRecorders } from "./useRecorders"

/** A request the recorder has not collected is dropped by the server after 2 minutes. */
const REQUEST_TTL_MS = 2 * 60 * 1000

/**
 * Record / Stop for band leaders, on the setlist page only (never in Perform:
 * nothing under /perform may import this). Renders nothing unless the feature
 * is on, the caller is a band leader and the tenant has a non-revoked recorder.
 */
export function RecordButton({ setlistId }: { setlistId: string }) {
    const on = useFeature("serviceRecordings")
    const { isBandLeader } = useAuth()
    if (!on || !isBandLeader) return null
    return <RecordControl setlistId={setlistId} />
}

function RecordControl({ setlistId }: { setlistId: string }) {
    const [picked, setPicked] = useState<string | null>(null)
    const [asked, setAsked] = useState<{ id: string; kind: "start" | "stop" } | null>(null)
    // Quick re-reads only while a request waits for the recorder; otherwise a slow one, so an open setlist page stays quiet.
    const { recorders, reload } = useRecorders(true, asked ? 10_000 : 120_000)
    const [message, setMessage] = useState<{ text: string; bad: boolean } | null>(null)
    const [busy, setBusy] = useState(false)

    const usable = (recorders ?? []).filter((r) => r.status !== "revoked")

    useEffect(() => {
        if (!asked) return
        const id = setTimeout(() => setAsked(null), REQUEST_TTL_MS)
        return () => clearTimeout(id)
    }, [asked])

    // The recorder's own report replaces the "requested" note.
    useEffect(() => {
        if (!asked) return
        const r = usable.find((x) => x.id === asked.id)
        if (!r) return
        const rec = r.recording === true
        if ((asked.kind === "start" && rec) || (asked.kind === "stop" && !rec)) {
            setAsked(null)
            setMessage(null)
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [recorders])

    if (usable.length === 0) return null
    const current = usable.find((r) => r.id === picked) ?? usable[0]
    const state = recordingState(current)
    const stopping = state === "recording"
    const other = state === "other"

    async function send(action: "start" | "stop") {
        setBusy(true)
        setMessage(null)
        try {
            const res = await apiFetch("/api/service-recordings/record-requests", {
                method: "POST",
                body: JSON.stringify({ recorderId: current.id, action, ...(action === "start" ? { setlistId } : {}) }),
            })
            if (res.ok) {
                setAsked({ id: current.id, kind: action })
                setMessage({ text: action === "start" ? S.recordRequested : S.stopRequested, bad: false })
            } else {
                let text: string = S.recordRefused
                try {
                    const b = (await res.json()) as { message?: string }
                    if (b.message) text = b.message
                } catch {
                    /* keep the generic refusal */
                }
                setMessage({ text, bad: true })
            }
        } catch {
            setMessage({ text: S.recordRefused, bad: true })
        } finally {
            setBusy(false)
            reload()
        }
    }

    const waiting = asked !== null && asked.id === current.id
    return (
        <div className="flex items-center gap-1.5" data-testid="record-control">
            {usable.length > 1 ? (
                <select
                    aria-label={S.recordPicker}
                    data-testid="record-picker"
                    value={current.id}
                    onChange={(e) => setPicked(e.target.value)}
                    className="h-9 max-w-[9rem] rounded-md border border-border bg-background px-1.5 text-[12px]"
                >
                    {usable.map((r) => (
                        <option key={r.id} value={r.id}>
                            {r.name}
                        </option>
                    ))}
                </select>
            ) : null}
            <button
                type="button"
                data-testid="record-button"
                disabled={busy || waiting || other}
                onClick={() => void send(stopping ? "stop" : "start")}
                className="touch-hit inline-flex h-9 items-center gap-1.5 rounded-md border border-border px-2.5 text-sm font-semibold hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
            >
                {stopping ? <Square aria-hidden className="h-3.5 w-3.5 fill-current" /> : <Circle aria-hidden className="h-3.5 w-3.5 fill-current text-destructive" />}
                <span>{busy ? S.recordWorking : stopping ? S.stop : S.record}</span>
            </button>
            {other ? (
                <span className="text-[12px] text-muted-foreground" data-testid="record-other">
                    {S.inUseByOther}
                </span>
            ) : null}
            {message ? (
                <span role={message.bad ? "alert" : "status"} className={`max-w-[16rem] truncate text-[12px] ${message.bad ? "text-destructive" : "text-muted-foreground"}`} title={message.text} data-testid="record-message">
                    {message.text}
                </span>
            ) : null}
        </div>
    )
}
