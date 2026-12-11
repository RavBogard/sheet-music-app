import type { Trigger } from "./config"
import type { ScheduledService } from "./schedule"
import { HOUR, MINUTE } from "./util/time"
import type { RecorderRequest } from "./wire"

/**
 * When to start and stop. A pure function of its input: no clock, no I/O.
 * The agent feeds it the time, the schedule, the recording in progress, the
 * silence state and the start/stop requests delivered on the last poll, and
 * carries out the decisions in order.
 *
 * Rules (DESIGN §3, §3a):
 * - A scheduled service starts 20 minutes before `startsAt`.
 * - It stops at the later of start + 2 h 30, or 10 minutes of silence on every
 *   channel counted from start + 60 min; never later than start + 4 h.
 * - A recording from the Record button stops on a stop request, on the same
 *   silence rule (no 2 h 30 floor), or at the 4-hour cap.
 * - Two services in a day are two recordings: when the next scheduled
 *   service OF THE SAME TENANT reaches its start point during that tenant's
 *   scheduled recording, that one ends and the next begins. A recording is
 *   never cut for ANOTHER tenant's schedule: that service is skipped
 *   ("recorder in use"). A button recording is never cut for the schedule.
 * - A button start is refused while another tenant's scheduled service is
 *   in its window or starts recording within 30 minutes.
 * - Each recording belongs to ONE tenant, from its schedule entry or request.
 * - A stop for tenant A never stops tenant B's recording, unless the app
 *   delivered the stop with B in its `stopFor` (a leader of both tenants,
 *   authorised by the app) and B is a tenant this recorder serves.
 * - A start while recording is refused. Of several waiting starts the
 *   earliest-created wins; the others are refused.
 */

export const START_LEAD_MS = 20 * MINUTE
export const MIN_SCHEDULED_MS = 150 * MINUTE
export const SILENCE_COUNTS_AFTER_MS = 60 * MINUTE
export const SILENCE_RUN_MS = 10 * MINUTE
export const HARD_CAP_MS = 4 * HOUR
/** A button start is refused this long before another tenant's scheduled start point. */
export const OTHER_TENANT_GUARD_MS = 30 * MINUTE

export type Origin = { type: "schedule"; key: string } | { type: "request"; requestId: string }

export interface ActiveRecording {
    /** The agent's own id (folder name). */
    localId: string
    tenant: string
    origin: Origin
    startedAt: number
}

export interface ControllerInput {
    now: number
    /** The server's time (our clock plus the measured offset): judges request expiry. Defaults to `now`. */
    serverNow?: number
    trigger: Trigger
    /** Tenants the server lists for this recorder (feature on). */
    tenants: readonly string[]
    schedule: readonly ScheduledService[]
    /** Schedule keys already recorded or skipped. */
    done: ReadonlySet<string>
    active: ActiveRecording | null
    /** Since when every channel has been silent; null while any has signal, or when levels are unknown. */
    allSilentSince: number | null
    /** Delivered requests not handled before (the agent filters handled ids). */
    requests: readonly RecorderRequest[]
}

export type StopReason = "hard_cap" | "silence" | "request" | "next_service"

export interface StartDecision {
    type: "start"
    tenant: string
    origin: Origin
    name?: string
    setlistId?: string
    serviceType?: string
    eventDate?: string
}

export type Decision =
    | { type: "stop"; reason: StopReason; requestId?: string }
    | StartDecision
    | { type: "ack"; id: string; status: "done" | "failed"; message: string }
    | { type: "skip"; key: string; reason: "missed" | "superseded" | "in_use" }

/** A cross-tenant stop counts only when the app named the recording's tenant in `stopFor` and this recorder serves that tenant. */
function authorisedFor(r: RecorderRequest, tenant: string, tenants: readonly string[]): boolean {
    return Array.isArray(r.stopFor) && tenant !== r.tenant && tenants.includes(tenant) && r.stopFor.some((t) => typeof t === "string" && t === tenant)
}

export function silenceReached(a: ActiveRecording, allSilentSince: number | null, now: number): boolean {
    if (allSilentSince === null) return false
    const from = Math.max(allSilentSince, a.startedAt + SILENCE_COUNTS_AFTER_MS)
    return now - from >= SILENCE_RUN_MS
}

function stopReasonFor(a: ActiveRecording, input: ControllerInput): StopReason | null {
    const elapsed = input.now - a.startedAt
    if (elapsed >= HARD_CAP_MS) return "hard_cap"
    const quiet = silenceReached(a, input.allSilentSince, input.now)
    if (a.origin.type === "schedule") return elapsed >= MIN_SCHEDULED_MS && quiet ? "silence" : null
    return quiet ? "silence" : null
}

const usesSchedule = (t: Trigger) => t !== "button"
const usesButton = (t: Trigger) => t !== "schedule"

/** Scheduled services that may still start: tenant served, not done. */
function pending(input: ControllerInput): ScheduledService[] {
    if (!usesSchedule(input.trigger)) return []
    return input.schedule.filter((s) => input.tenants.includes(s.tenant) && !input.done.has(s.key))
}

export function decide(input: ControllerInput): Decision[] {
    const out: Decision[] = []
    const now = input.now
    let active = input.active

    // 1. The recording in progress: cap, silence, or the next service.
    if (active) {
        const reason = stopReasonFor(active, input)
        if (reason) {
            out.push({ type: "stop", reason })
            active = null
        } else if (active.origin.type === "schedule") {
            const current = active.origin.key
            const started = active.startedAt
            const tenant = active.tenant
            const next = pending(input).find((s) => {
                const from = s.startsAt - START_LEAD_MS
                return s.tenant === tenant && s.key !== current && from > started && from <= now && now < from + MIN_SCHEDULED_MS
            })
            if (next) {
                out.push({ type: "stop", reason: "next_service" })
                active = null
            }
        }
    }

    // 2. Requests, oldest first. Stops before starts, so "stop then start" in one poll works.
    const live: RecorderRequest[] = []
    const serverNow = input.serverNow ?? now
    for (const r of [...input.requests].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))) {
        if (!(r.expiresAt > serverNow)) out.push({ type: "ack", id: r.id, status: "failed", message: "The request expired before the recorder could act on it." })
        else if (!input.tenants.includes(r.tenant)) out.push({ type: "ack", id: r.id, status: "failed", message: "This recorder does not record for that organization." })
        else live.push(r)
    }
    for (const r of live.filter((x) => x.kind === "stop")) {
        if (active && (active.tenant === r.tenant || authorisedFor(r, active.tenant, input.tenants))) {
            out.push({ type: "stop", reason: "request", requestId: r.id })
            out.push({ type: "ack", id: r.id, status: "done", message: "Stopped." })
            active = null
        } else if (active) {
            out.push({ type: "ack", id: r.id, status: "failed", message: "The recording in progress belongs to another organization; not stopped." })
        } else {
            out.push({ type: "ack", id: r.id, status: "failed", message: "Not recording." })
        }
    }
    const starts = live.filter((x) => x.kind === "start")
    let startedByRequest = false
    const othersSoon = (tenant: string) =>
        pending(input).some((s) => {
            const from = s.startsAt - START_LEAD_MS
            return s.tenant !== tenant && now >= from - OTHER_TENANT_GUARD_MS && now < from + MIN_SCHEDULED_MS
        })
    starts.forEach((r, i) => {
        if (!usesButton(input.trigger)) {
            out.push({ type: "ack", id: r.id, status: "failed", message: "The Record button is off at this site." })
        } else if (i > 0) {
            out.push({ type: "ack", id: r.id, status: "failed", message: "An earlier start was waiting; this one was not used." })
        } else if (active) {
            out.push({ type: "ack", id: r.id, status: "failed", message: "Already recording; start ignored." })
        } else if (othersSoon(r.tenant)) {
            // Never name the other tenant: this message is stored under the requester's tenant.
            out.push({ type: "ack", id: r.id, status: "failed", message: "Another organization's scheduled service uses this recorder now or within 30 minutes." })
        } else {
            out.push({
                type: "start",
                tenant: r.tenant,
                origin: { type: "request", requestId: r.id },
                ...(r.name !== undefined ? { name: r.name } : {}),
                ...(r.setlistId !== undefined ? { setlistId: r.setlistId } : {}),
            })
            startedByRequest = true
        }
    })

    // 3. The schedule.
    const open: ScheduledService[] = []
    for (const s of pending(input)) {
        const from = s.startsAt - START_LEAD_MS
        if (active && active.origin.type === "schedule" && active.origin.key === s.key) continue
        if (now >= from + MIN_SCHEDULED_MS) out.push({ type: "skip", key: s.key, reason: "missed" })
        else if (now >= from && active && active.tenant !== s.tenant) out.push({ type: "skip", key: s.key, reason: "in_use" })
        else if (now >= from) open.push(s)
    }
    if (open.length && !active && !startedByRequest) {
        // Several open at once (the agent was down): the latest-starting one is the one still running.
        const pick = open[open.length - 1]
        for (const s of open.slice(0, -1)) out.push({ type: "skip", key: s.key, reason: "superseded" })
        out.push({
            type: "start",
            tenant: pick.tenant,
            origin: { type: "schedule", key: pick.key },
            name: pick.name,
            ...(pick.setlistId ? { setlistId: pick.setlistId } : {}),
            ...(pick.serviceType ? { serviceType: pick.serviceType } : {}),
            eventDate: pick.eventDate,
        })
    }
    return out
}

/** The next scheduled start the heartbeat announces (start point = startsAt − 20 min), or null. */
export function nextRecording(input: Pick<ControllerInput, "now" | "trigger" | "tenants" | "schedule" | "done" | "active">): { at: number; tenant: string } | null {
    const activeKey = input.active?.origin.type === "schedule" ? input.active.origin.key : null
    for (const s of pending(input as ControllerInput)) {
        if (s.key === activeKey) continue
        const from = s.startsAt - START_LEAD_MS
        if (input.now < from + MIN_SCHEDULED_MS) return { at: from, tenant: s.tenant }
    }
    return null
}

/** Self-checks run 60 and 25 minutes before each scheduled service. Returns the marks due now. */
export function selfChecksDue(
    input: Pick<ControllerInput, "now" | "trigger" | "tenants" | "schedule" | "done">,
    fired: ReadonlySet<string>,
): string[] {
    const due: string[] = []
    for (const s of pending(input as ControllerInput)) {
        for (const lead of [60, 25]) {
            const mark = `${s.key}@${lead}`
            const at = s.startsAt - lead * MINUTE
            if (!fired.has(mark) && input.now >= at && input.now < s.startsAt) due.push(mark)
        }
    }
    return due
}
