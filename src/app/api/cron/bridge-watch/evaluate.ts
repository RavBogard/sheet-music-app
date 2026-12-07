/**
 * Pure bridge-health verdict logic, extracted from `route.ts`.
 *
 * A Next.js App Router `route.ts` may export ONLY HTTP handlers and the
 * route-segment config fields; exporting `evaluateBridge` from it type-checks
 * under `tsc` but fails `next build` with "not a valid Route export field".
 * That is how it reached master unnoticed: `tsc --noEmit` is clean, and a full
 * local `npm run build` cannot COMPLETE here (`.env.local` carries no
 * NEXT_PUBLIC_FIREBASE_* and page-data collection throws), so the wave was
 * gated on tsc alone and the violation only surfaced on Vercel. The local
 * build's TypeScript phase DOES run to completion, and that phase is the one
 * that catches this — it is worth running even though the build then dies.
 *
 * The verdict function is unit-tested, so it needs a home the tests can import
 * from; a `route.ts` cannot be that home.
 */

import { deskDifferences, deskSyncStatus } from "@/lib/monitor/desk-sync-status"
import { ALERT_WINDOW_FAR_MIN, ALERT_WINDOW_NEAR_MIN } from "./service-window"

/** Two missed 60s heartbeats. Mirrors `BRIDGE_ALIVE_THRESHOLD_SECONDS`. */
const ALIVE_THRESHOLD_S = 120

/**
 * Live-state staleness. Mirrors the client's and the MCP's 90s threshold — the
 * three surfaces intentionally share one number so "stale" means one thing.
 */
const STATE_STALE_THRESHOLD_S = 90

/**
 * The remedy Michael can follow with no technical background. The studio PC is
 * switched on before each service, so a dead bridge almost always means the PC
 * is off or not signed in, or the tray app was closed.
 */
export const RESTART_STEPS =
    "The studio PC must be on and signed in to Windows; the bridge starts by itself. " +
    "If the tray icon isn't green, right-click it and choose Quit Bridge, then open CentralReform Bridge from the Start menu. " +
    "Also check the X32 is switched on."

/** "5 min ago", "3 hours ago", "2 days ago" — for a person reading a push. */
export function humanAge(seconds: number | null): string {
    if (seconds == null) return "never"
    const min = Math.round(seconds / 60)
    if (min < 90) return `${min} min ago`
    const hours = Math.round(min / 60)
    if (hours < 48) return `${hours} hours ago`
    return `${Math.round(hours / 24)} days ago`
}

/** Tolerant Firestore timestamp → ms. Same shape-tolerance as admin-consistency's. */
export function toMillis(raw: unknown): number | null {
    if (raw == null) return null
    if (raw instanceof Date) return raw.getTime()
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null
    if (typeof raw === "string") {
        const parsed = Date.parse(raw)
        return Number.isFinite(parsed) ? parsed : null
    }
    if (typeof raw === "object") {
        const o = raw as { toMillis?: unknown; toDate?: unknown; seconds?: unknown }
        if (typeof o.toMillis === "function") {
            try {
                const ms = (o.toMillis as () => number).call(o)
                return Number.isFinite(ms) ? ms : null
            } catch {
                return null
            }
        }
        if (typeof o.toDate === "function") {
            try {
                return (o.toDate as () => Date).call(o).getTime()
            } catch {
                return null
            }
        }
        if (typeof o.seconds === "number") return o.seconds * 1000
    }
    return null
}

export interface BridgeHeartbeat {
    status?: "online" | "offline"
    lastSeen?: unknown
    x32Connected?: boolean
    socketAlive?: boolean
    version?: string
    errCount?: number
    lastError?: { msg?: string; ts?: number }
}

export interface BridgeVerdict {
    healthy: boolean
    /** One line per thing that is wrong, in the order a human should read them. */
    problems: string[]
    /** The single action to take now. Empty when healthy. */
    remedy: string
    /** Stable identity of THIS problem set, for the re-notify guard. */
    signature: string
    lastSeenAgeS: number | null
    stateAgeS: number | null
    alive: boolean
    mixerReachable: boolean | null
    leaseExpired: boolean | null
}

/**
 * Pure verdict function — no Firestore, no notifications, so it is unit-testable
 * and so the wording of an alert can be pinned by test rather than by hope.
 *
 * Ordering matters: a dead bridge subsumes everything downstream (a dead process
 * cannot have a reachable mixer), so we report the ROOT cause and one remedy
 * rather than a wall of consequences.
 */
export function evaluateBridge(input: {
    bridge: BridgeHeartbeat | undefined
    stateUpdatedAt: unknown
    leaseExpiresAt: number | null
    now: number
}): BridgeVerdict {
    const { bridge, stateUpdatedAt, leaseExpiresAt, now } = input

    const lastSeenMs = toMillis(bridge?.lastSeen)
    const lastSeenAgeS = lastSeenMs != null ? Math.max(0, Math.round((now - lastSeenMs) / 1000)) : null
    const stateMs = toMillis(stateUpdatedAt)
    const stateAgeS = stateMs != null ? Math.max(0, Math.round((now - stateMs) / 1000)) : null
    const leaseExpired = leaseExpiresAt != null ? leaseExpiresAt < now : null

    // `socketAlive` is the raw OSC socket (bridge v10.0.4+); `x32Connected` is the
    // folded bit and can read false purely because state writes are stalling, so
    // it is only a fallback for older bridges.
    const mixerReachable =
        typeof bridge?.socketAlive === "boolean"
            ? bridge.socketAlive
            : typeof bridge?.x32Connected === "boolean"
              ? bridge.x32Connected
              : null

    const alive = lastSeenAgeS != null && lastSeenAgeS <= ALIVE_THRESHOLD_S

    const problems: string[] = []
    const parts: string[] = []
    let remedy = ""

    if (!bridge) {
        problems.push("The monitor bridge has never reported in from the studio PC.")
        remedy =
            "The studio PC must be on, with the CentralReform Bridge app installed and running (green tray icon). " +
            "If it has never been set up, an admin needs to finish the bridge setup. (Claude/admins: get_bridge_health shows what it last reported.)"
        parts.push("no-heartbeat")
    } else if (!alive) {
        problems.push(
            `The monitor bridge is DOWN — the studio PC is not running it (last heard from it ${humanAge(lastSeenAgeS)}).`,
        )
        // A command cannot reach a dead bridge, so the second sentence is only a way to check on it.
        remedy = `${RESTART_STEPS} (Claude/admins: get_bridge_health shows whether it has come back.)`
        parts.push("down")
    } else {
        // Alive — now the subtler failures, which only mean something on a live process.
        if (mixerReachable === false) {
            problems.push("The bridge is running but cannot reach the X32 — the desk is powered off, on another network, or its IP changed.")
            remedy = "Check the X32 is switched on and plugged into the network (the same router as the studio PC). (Claude/admins: bridge_reconnect once it is on.)"
            parts.push("mixer-unreachable")
        }
        if (stateAgeS != null && stateAgeS > STATE_STALE_THRESHOLD_S) {
            problems.push(
                `Live mixer state is stale (${stateAgeS}s old) even though the bridge is heartbeating — the state-write path is wedged.`,
            )
            if (!remedy) remedy = "Run bridge_resync; if the state age does not drop, run bridge_restart."
            parts.push("state-stale")
        }
        if (stateAgeS == null) {
            problems.push("The bridge is heartbeating but has never published a mixer snapshot.")
            if (!remedy) remedy = "Run bridge_resync to force a full desk read."
            parts.push("no-state")
        }
        if (leaseExpired === true) {
            problems.push(
                "The single-writer lease has expired while the bridge is alive — it may be stuck in standby and draining no commands.",
            )
            if (!remedy) remedy = "Run bridge_restart; a standby bridge writes no state and applies no fader moves."
            parts.push("lease-expired")
        }
        if (bridge.status === "offline") {
            problems.push("The bridge reports itself offline (graceful shutdown) but is still heartbeating.")
            if (!remedy) remedy = "Quit the bridge from its tray icon (right-click, Quit Bridge), then open CentralReform Bridge from the Start menu."
            parts.push("self-reported-offline")
        }
    }

    return {
        healthy: problems.length === 0,
        problems,
        remedy,
        signature: parts.sort().join("+"),
        lastSeenAgeS,
        stateAgeS,
        alive,
        mixerReachable,
        leaseExpired,
    }
}

// ─── Desk plan line ──────────────────────────────────────────────────────────

export interface DeskPlanCheck {
    /** One plain sentence for the alert. */
    line: string
    /** true: the plan is not confirmed on the desk, which the alert must say. false: only appended to an alert sent anyway. */
    problem: boolean
    /** A fragment for the alert's re-notify signature; empty when not a problem. */
    signature: string
}

/**
 * The desk-plan line of the pre-service check (DESIGN-MONITORS.md 3.5). Only
 * inside the check window (20 to 40 minutes before the service starts) and only
 * for the service the desk plan is for; outside it, or with no plan, there is no
 * line, so it can never speak after the service has started. Pure.
 *
 *  - confirmed on the desk: a good-news line, not a problem;
 *  - the bridge found differences: a problem (count given);
 *  - the bridge is not running: the bridge verdict already says so, so this is
 *    only a note;
 *  - anything else (not caught up, console silent, write stalled): a problem,
 *    "not confirmed".
 */
export function evaluateDeskPlan(input: {
    plan: { generation?: unknown; setlistId?: unknown; updatedAt?: unknown } | null
    sync: { generation?: unknown; phase?: unknown; at?: unknown; items?: unknown } | null
    bridge: BridgeHeartbeat | undefined
    serviceSetlistId: string
    serviceStartMs: number
    now: number
}): DeskPlanCheck | null {
    const { plan, sync, bridge, serviceSetlistId, serviceStartMs, now } = input
    const ahead = serviceStartMs - now
    if (ahead < ALERT_WINDOW_NEAR_MIN * 60_000 || ahead > ALERT_WINDOW_FAR_MIN * 60_000) return null
    if (!plan || plan.setlistId !== serviceSetlistId) return null
    const lastSeenMs = toMillis(bridge?.lastSeen)
    const status = deskSyncStatus(
        plan,
        sync,
        {
            lastSeenAgeS: lastSeenMs != null ? Math.max(0, Math.round((now - lastSeenMs) / 1000)) : null,
            socketAlive: typeof bridge?.socketAlive === "boolean" ? bridge.socketAlive : null,
        },
        now,
    )
    // No desk-sync document at all: the released bridge never writes one, so say nothing.
    if (status === "no_plan" || status === "not_reported") return null
    if (status === "confirmed") return { line: "Desk plan: published and confirmed on the desk.", problem: false, signature: "" }
    if (status === "differences") {
        const n = deskDifferences(sync?.items).length
        return {
            line: `Desk plan: published, but the desk shows ${n} ${n === 1 ? "difference" : "differences"} from the plan.`,
            problem: true,
            signature: "desk-differences",
        }
    }
    if (status === "writing") {
        return { line: "Desk plan: published; the bridge is putting it onto the desk now.", problem: false, signature: "" }
    }
    if (status === "waiting_for_bridge") {
        return { line: "Desk plan: published; it goes onto the desk when the bridge is running.", problem: false, signature: "" }
    }
    return { line: "Desk plan: published but not confirmed on the desk yet.", problem: true, signature: "desk-unconfirmed" }
}
