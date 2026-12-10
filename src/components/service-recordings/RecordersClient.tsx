"use client"

import { useState } from "react"
import { AlertTriangle } from "lucide-react"

import { apiFetch } from "@/lib/api-client"
import { RECORDER_ACTIONS, type RecorderActionName } from "@/types/service-recording"
import { S } from "@/lib/service-recordings/ui-strings"
import { ago, formatBytes, isOnline, recordingState, whenText, type RecorderSummary } from "@/lib/service-recordings/ui-format"
import { useRecorders } from "./useRecorders"

/** The fixed repair list (reprocess belongs to a service recording, not the recorder). */
const REPAIRS = RECORDER_ACTIONS.filter((a): a is Exclude<RecorderActionName, "reprocess"> => a !== "reprocess")

type Pending = { kind: "revoke"; id: string } | { kind: "action"; id: string; action: string } | null
type Note = { id: string; text: string; bad?: boolean }

async function refusal(res: Response, fallback: string): Promise<string> {
    try {
        const b = (await res.json()) as { message?: string; error?: string }
        return b.message || b.error || fallback
    } catch {
        return fallback
    }
}

const btn =
    "touch-hit inline-flex h-8 items-center rounded-md border border-border px-2.5 text-[12px] font-semibold hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"

function Field({ label, value }: { label: string; value: string }) {
    return (
        <div className="min-w-0">
            <dt className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{label}</dt>
            <dd className="tnum truncate text-[13px]">{value}</dd>
        </div>
    )
}

export function RecordersClient({ isAdmin, orgId }: { isAdmin: boolean; orgId: string }) {
    const { recorders, error, reload } = useRecorders(true)
    const [pending, setPending] = useState<Pending>(null)
    const [note, setNote] = useState<Note | null>(null)
    const [busy, setBusy] = useState(false)
    const [code, setCode] = useState<{ id: string; code: string; expiresAt: number } | null>(null)
    const [adding, setAdding] = useState(false)
    const [form, setForm] = useState({ name: "", site: "", tenants: orgId })
    const now = Date.now()

    async function post(path: string, body?: unknown): Promise<Response> {
        return apiFetch(path, { method: "POST", ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
    }

    async function runAction(id: string, action: string) {
        setBusy(true)
        setPending(null)
        try {
            // Never `override`: a busy recorder stays busy and its reason is shown.
            const res = await post(`/api/recorders/${encodeURIComponent(id)}/actions`, { action })
            if (res.ok) setNote({ id, text: S.actionSent(S.action[action] ?? action) })
            else setNote({ id, text: await refusal(res, S.actionRefused), bad: true })
        } catch {
            setNote({ id, text: S.actionRefused, bad: true })
        } finally {
            setBusy(false)
            reload()
        }
    }

    async function runRevoke(id: string) {
        setBusy(true)
        setPending(null)
        try {
            const res = await post(`/api/recorders/${encodeURIComponent(id)}/revoke`)
            if (!res.ok) setNote({ id, text: await refusal(res, S.actionRefused), bad: true })
        } catch {
            setNote({ id, text: S.actionRefused, bad: true })
        } finally {
            setBusy(false)
            reload()
        }
    }

    async function newCode(id: string) {
        setBusy(true)
        try {
            const res = await post(`/api/recorders/${encodeURIComponent(id)}/pairing-code`)
            if (!res.ok) return setNote({ id, text: await refusal(res, S.actionRefused), bad: true })
            const b = (await res.json()) as { pairingCode: string; expiresAt: number }
            setCode({ id, code: b.pairingCode, expiresAt: b.expiresAt })
        } catch {
            setNote({ id, text: S.actionRefused, bad: true })
        } finally {
            setBusy(false)
            reload()
        }
    }

    async function create() {
        setBusy(true)
        try {
            const tenants = [...new Set(form.tenants.split(",").map((t) => t.trim()).filter(Boolean))]
            const res = await post("/api/recorders", { name: form.name.trim(), site: form.site.trim(), tenants })
            if (!res.ok) return setNote({ id: "new", text: await refusal(res, S.addFailed), bad: true })
            const b = (await res.json()) as { recorderId: string; pairingCode: string; expiresAt: number }
            setCode({ id: b.recorderId, code: b.pairingCode, expiresAt: b.expiresAt })
            setAdding(false)
            setForm({ name: "", site: "", tenants: orgId })
            setNote(null)
        } catch {
            setNote({ id: "new", text: S.addFailed, bad: true })
        } finally {
            setBusy(false)
            reload()
        }
    }

    const list = recorders ?? []
    return (
        <div className="mx-auto w-full max-w-[1400px] px-4 py-3" data-testid="recorders-page">
            <header className="mb-3 flex items-start justify-between gap-3">
                <div>
                    <h1 className="text-base font-extrabold leading-tight">{S.pageTitle}</h1>
                    {recorders ? <p className="tnum text-[12px] font-medium text-muted-foreground">{S.pageMeta(list.length)}</p> : null}
                </div>
                {isAdmin ? (
                    <button type="button" className={btn} data-testid="recorder-add" onClick={() => setAdding((v) => !v)}>
                        {S.add}
                    </button>
                ) : null}
            </header>

            {isAdmin && adding ? (
                <form
                    className="mb-3 grid gap-2 rounded-[10px] border border-border bg-card p-3 sm:grid-cols-3"
                    data-testid="recorder-add-form"
                    onSubmit={(e) => {
                        e.preventDefault()
                        void create()
                    }}
                >
                    {(["name", "site", "tenants"] as const).map((k) => (
                        <label key={k} className="grid gap-1 text-[12px] font-semibold">
                            {k === "name" ? S.addName : k === "site" ? S.addSite : S.addTenants}
                            <input
                                required
                                maxLength={k === "tenants" ? 200 : 80}
                                value={form[k]}
                                onChange={(e) => setForm({ ...form, [k]: e.target.value })}
                                className="h-9 rounded-md border border-border bg-background px-2 text-[13px] font-normal"
                            />
                        </label>
                    ))}
                    <div className="flex gap-2 sm:col-span-3">
                        <button type="submit" disabled={busy} className={btn} data-testid="recorder-add-submit">
                            {S.addSubmit}
                        </button>
                        <button type="button" className={btn} onClick={() => setAdding(false)}>
                            {S.addCancel}
                        </button>
                    </div>
                    {note?.id === "new" ? <p role="alert" className="text-[12px] text-destructive sm:col-span-3">{note.text}</p> : null}
                </form>
            ) : null}

            {isAdmin && code ? (
                <div className="mb-3 rounded-[10px] border border-border bg-card p-3" role="status" data-testid="pairing-code-panel">
                    <p className="text-[12px] font-extrabold uppercase tracking-wide">{S.pairingTitle}</p>
                    <p className="tnum my-1 text-xl font-extrabold tracking-widest" data-testid="pairing-code">{code.code}</p>
                    <p className="text-[12px] text-muted-foreground">
                        {S.pairingHint} {S.pairingExpires(whenText(new Date(code.expiresAt).toISOString()) ?? "")}
                    </p>
                    <button type="button" className={`${btn} mt-2`} data-testid="pairing-code-done" onClick={() => setCode(null)}>
                        {S.pairingDone}
                    </button>
                </div>
            ) : null}

            {error && !recorders ? (
                <p role="alert" className="text-[13px] text-destructive" data-testid="recorders-error">
                    {S.loadFailed}{" "}
                    <button type="button" className="underline" onClick={reload}>
                        {S.retry}
                    </button>
                </p>
            ) : recorders === null ? (
                <p className="text-[13px] text-muted-foreground" role="status">{S.loading}</p>
            ) : list.length === 0 ? (
                <p className="rounded-[10px] border border-border bg-card p-4 text-[13px] text-muted-foreground" data-testid="recorders-empty">
                    {S.empty} {isAdmin ? S.emptyAdmin : ""}
                </p>
            ) : (
                <ul className="divide-y divide-border rounded-[10px] border border-border bg-card">
                    {list.map((r) => (
                        <RecorderRow
                            key={r.id}
                            r={r}
                            now={now}
                            isAdmin={isAdmin}
                            busy={busy}
                            pending={pending}
                            setPending={setPending}
                            note={note?.id === r.id ? note : null}
                            onAction={runAction}
                            onRevoke={runRevoke}
                            onNewCode={newCode}
                        />
                    ))}
                </ul>
            )}
        </div>
    )
}

function RecorderRow(props: {
    r: RecorderSummary
    now: number
    isAdmin: boolean
    busy: boolean
    pending: Pending
    setPending: (p: Pending) => void
    note: Note | null
    onAction: (id: string, a: string) => void
    onRevoke: (id: string) => void
    onNewCode: (id: string) => void
}) {
    const { r, now, isAdmin, busy, pending, setPending, note } = props
    const online = isOnline(r, now)
    const state = recordingState(r)
    const heard = ago(r.lastHeartbeatAt, now)
    const next = whenText(r.nextRecordingAt)
    const disk = formatBytes(r.freeDiskBytes)
    const q = r.uploadQueue
    const check = r.lastSelfCheck
    const mine = pending && pending.id === r.id ? pending : null
    const statusWord = r.status === "pending" ? S.pending : r.status === "revoked" ? S.revoked : online ? S.online : S.offline

    return (
        <li className="px-3 py-2" data-testid={`recorder-${r.id}`}>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                <h2 className="text-[14px] font-bold">{r.name}</h2>
                <span className="text-[12px] text-muted-foreground">{r.site}</span>
                <span className="text-[12px] font-semibold" data-testid={`recorder-${r.id}-online`}>
                    {statusWord}
                    {r.status === "active" ? <span className="font-normal text-muted-foreground"> · {heard ? S.lastHeard(heard) : S.neverHeard}</span> : null}
                </span>
                <span className="text-[12px] font-semibold" data-testid={`recorder-${r.id}-state`}>
                    {state === "other" ? S.inUseByOther : state === "recording" ? S.recording : S.idle}
                </span>
                {r.alert ? (
                    <span className="inline-flex items-center gap-1 text-[12px] font-bold text-destructive" role="alert" data-testid={`recorder-${r.id}-alert`}>
                        <AlertTriangle aria-hidden className="h-3.5 w-3.5" />
                        {r.alert.kind === "self_check_failed" ? S.alertSelfCheck : S.alertStale}
                        <span className="font-normal">{S.alertSince(ago(r.alert.since, now) ?? "")}</span>
                    </span>
                ) : null}
            </div>
            <dl className="mt-1 grid grid-cols-2 gap-x-4 gap-y-1 sm:grid-cols-4">
                <Field label={S.nextRecording} value={next ? (r.nextRecordingIsYours === false ? `${next} (${S.nextRecordingOther})` : next) : S.noneScheduled} />
                <Field label={S.freeDisk} value={disk ?? S.unknown} />
                <Field label={S.uploadQueue} value={q ? (q.count === 0 ? S.queueEmpty : S.queueCount(q.count, formatBytes(q.bytes) ?? "")) : S.unknown} />
                <Field label={S.selfCheck} value={check ? `${check.ok ? S.selfCheckOk : S.selfCheckFailed}, ${ago(check.at, now) ?? ""}` : S.selfCheckNone} />
            </dl>

            {isAdmin && r.status !== "revoked" ? (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{S.actionsLabel}</span>
                    {REPAIRS.map((a) => (
                        <button key={a} type="button" disabled={busy || r.status !== "active"} className={btn} data-testid={`recorder-${r.id}-action-${a}`} onClick={() => setPending({ kind: "action", id: r.id, action: a })}>
                            {S.action[a]}
                        </button>
                    ))}
                    <button type="button" disabled={busy} className={btn} data-testid={`recorder-${r.id}-newcode`} onClick={() => props.onNewCode(r.id)}>
                        {S.newCode}
                    </button>
                    <button type="button" disabled={busy} className={`${btn} text-destructive`} data-testid={`recorder-${r.id}-revoke`} onClick={() => setPending({ kind: "revoke", id: r.id })}>
                        {S.revoke}
                    </button>
                </div>
            ) : null}

            {mine ? (
                <div className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border bg-background p-2" role="alertdialog" aria-label="Confirm" data-testid={`recorder-${r.id}-confirm`}>
                    <p className="text-[13px]">
                        {mine.kind === "revoke" ? S.revokeConfirm(r.name) : S.actionConfirm(S.action[mine.action] ?? mine.action, r.name)}
                    </p>
                    <button
                        type="button"
                        className={btn}
                        data-testid={`recorder-${r.id}-confirm-yes`}
                        onClick={() => (mine.kind === "revoke" ? props.onRevoke(r.id) : props.onAction(r.id, mine.action))}
                    >
                        {mine.kind === "revoke" ? S.revokeYes : S.actionYes}
                    </button>
                    <button type="button" className={btn} onClick={() => setPending(null)}>
                        {S.actionNo}
                    </button>
                </div>
            ) : null}
            {note ? (
                <p role={note.bad ? "alert" : "status"} className={`mt-1 text-[12px] ${note.bad ? "text-destructive" : "text-muted-foreground"}`} data-testid={`recorder-${r.id}-note`}>
                    {note.text}
                </p>
            ) : null}
        </li>
    )
}
