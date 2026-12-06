import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { assertEditor } from "@/lib/mcp/server-tracks-write"
import { BRIDGE_ORG, computeStateAgeSeconds, isPrivilegedMonitor, loadMonitorConfig, loadMonitorUser } from "@/lib/mcp/server-monitor"
import { previewDigest } from "@/lib/mcp/confirm-token"
import { DESK_PLAN_PATH, DESK_SYNC_PATH } from "@/lib/monitor/wedge-grants-server"
import { coerceUsualMix, undoUsualMix, usualMixPath, type UsualMix, type UsualMixVersion } from "@/lib/monitor/usual-mix"
import type { OrgId } from "@/lib/org/types"
import { confirmed, freshPreviewHint, shown, type ConfirmArgs } from "./confirm-actions"

/**
 * Monitors from the map, the MCP reads and the one write (DESIGN-MONITORS.md
 * 3.4, 3.5). All three are mixer tools (CRC only).
 *
 *  - get_usual_mix: a person's usual wedge mix. Your own, or anyone's for the
 *    sound engineer and admins.
 *  - get_desk_sync: whether the desk plan is on the console, in one status.
 *  - undo_usual_mix: "undo last week", your OWN usual mix only (Claude never
 *    changes someone else's), in two calls through confirm-token.ts.
 */

type DB = FirebaseFirestore.Firestore

function db(): DB {
    initAdmin()
    return getFirestore()
}

function internalError(tool: string, err: unknown): RichErrorEnvelope {
    const msg = err instanceof Error ? err.message : String(err)
    return richError("internal_error", `${tool} internal error: ${msg}`, { tool })
}

function versionView(v: UsualMixVersion) {
    return {
        meDb: v.meDb,
        sources: Object.entries(v.others)
            .map(([key, e]) => ({ key, offsetDb: e.offsetDb, on: e.on }))
            .sort((a, b) => a.key.localeCompare(b.key)),
        updatedAt: v.updatedAt ? new Date(v.updatedAt).toISOString() : null,
        updatedFrom: v.updatedFrom,
    }
}

function mixView(m: UsualMix) {
    return { ...versionView(m), historyCount: m.history.length, previous: m.history[0] ? versionView(m.history[0]) : null }
}

async function crcMember(d: DB, uid: string) {
    const user = await loadMonitorUser(d, uid)
    return { user, member: !!user.role || user.soundEngineer }
}

// ── get_usual_mix ───────────────────────────────────────────────────────────

export async function getUsualMix(uid: string, args: { uid?: string }) {
    try {
        const d = db()
        const { user, member } = await crcMember(d, uid)
        const target = args?.uid || uid
        if (!member) return richError("monitor_access_denied", "You are not a member of the congregation that owns the mixer.", undefined)
        if (target !== uid && !isPrivilegedMonitor(user)) {
            return richError(
                "monitor_access_denied",
                "You can read only your own usual mix; the sound engineer and admins can read anyone's.",
                { uid: target },
                "Omit uid to read your own.",
            )
        }
        const snap = await d.doc(usualMixPath(target)).get()
        const mix = snap.exists ? coerceUsualMix(target, snap.data()) : null
        return {
            ok: true,
            uid: target,
            usualMix: mix ? mixView(mix) : null,
            note: mix
                ? "Levels are dB: meDb is the person's own inputs; each source is relative to it. person:<id> follows that person wherever they stand; input:<id> is a house input."
                : "No usual mix yet. It is saved automatically after a service where this person had a wedge of their own on the stage plan.",
        }
    } catch (err) {
        return internalError("get_usual_mix", err)
    }
}

// ── get_desk_sync ───────────────────────────────────────────────────────────

export type DeskSyncStatus =
    | "no_plan"
    | "confirmed"
    | "waiting_for_bridge"
    | "console_not_answering"
    | "writing"
    | "interrupted"
    | "differences"
    | "frozen"
    | "behind"

/** The bridge counts as seen within this long of its last heartbeat (as get_bridge_health). */
export const BRIDGE_SEEN_S = 120
/** A write pass stuck at `writing` longer than this was interrupted. */
export const WRITING_STALE_MS = 2 * 60_000

/**
 * One status from the desk plan, the bridge's desk sync, and its heartbeat
 * (DESIGN-MONITORS.md 3.5 "honest status"). Pure.
 */
export function deskSyncStatus(
    plan: { generation?: unknown } | null,
    sync: { generation?: unknown; phase?: unknown; at?: unknown } | null,
    bridge: { lastSeenAgeS: number | null; socketAlive: boolean | null },
    now: number,
): DeskSyncStatus {
    if (!plan || typeof plan.generation !== "number") return "no_plan"
    const seen = bridge.lastSeenAgeS != null && bridge.lastSeenAgeS <= BRIDGE_SEEN_S
    const sameGen = !!sync && sync.generation === plan.generation
    if (sync?.phase === "frozen") return "frozen"
    if (sameGen && sync?.phase === "confirmed") return "confirmed"
    if (sameGen && sync?.phase === "differences") return "differences"
    if (!seen) return "waiting_for_bridge"
    if (bridge.socketAlive === false) return "console_not_answering"
    if (sync?.phase === "writing") {
        const at = typeof sync.at === "number" ? sync.at : null
        return at != null && now - at > WRITING_STALE_MS ? "interrupted" : "writing"
    }
    return "behind"
}

export async function getDeskSync(uid: string) {
    try {
        const d = db()
        const user = await loadMonitorUser(d, uid)
        if (!isPrivilegedMonitor(user)) {
            const gate = await assertEditor(d, uid, BRIDGE_ORG)
            if (!gate.ok) return gate
        }
        const config = await loadMonitorConfig(d)
        if (!config) return richError("monitor_unconfigured", "Monitor system is not configured for this deployment.", undefined)
        const [planSnap, syncSnap] = await Promise.all([
            d.collection(DESK_PLAN_PATH[0]).doc(DESK_PLAN_PATH[1]).get(),
            d.collection(DESK_SYNC_PATH[0]).doc(DESK_SYNC_PATH[1]).get(),
        ])
        const plan = planSnap.exists ? (planSnap.data() as Record<string, unknown>) : null
        const sync = syncSnap.exists ? (syncSnap.data() as Record<string, unknown>) : null
        const now = Date.now()
        const bridge = config.bridge
        const lastSeenAgeS = computeStateAgeSeconds(bridge?.lastSeen, now)
        const socketAlive = typeof bridge?.socketAlive === "boolean" ? bridge.socketAlive : null
        const status = deskSyncStatus(plan, sync, { lastSeenAgeS, socketAlive }, now)
        const items = Array.isArray(sync?.items) ? (sync!.items as Array<Record<string, unknown>>) : []
        return {
            ok: true,
            status,
            plan: plan
                ? {
                      generation: plan.generation,
                      setlistId: plan.setlistId,
                      planRevision: plan.planRevision,
                      serviceStart: typeof plan.serviceStartMs === "number" ? new Date(plan.serviceStartMs).toISOString() : null,
                      channels: Array.isArray(plan.channels) ? plan.channels.length : 0,
                      buses: Array.isArray(plan.buses) ? plan.buses.length : 0,
                      loads: Array.isArray(plan.loads) ? plan.loads.length : 0,
                  }
                : null,
            sync: sync
                ? {
                      generation: sync.generation ?? null,
                      phase: sync.phase ?? null,
                      at: typeof sync.at === "number" ? new Date(sync.at).toISOString() : null,
                      differences: items.filter((i) => i.status && i.status !== "ok"),
                      loads: Array.isArray(sync.loads) ? sync.loads : [],
                      bridgeVersion: sync.bridgeVersion ?? null,
                  }
                : null,
            bridge: { lastSeenAgeS, socketAlive },
        }
    } catch (err) {
        return internalError("get_desk_sync", err)
    }
}

// ── undo_usual_mix ──────────────────────────────────────────────────────────

/** The bridge loads each person's usual mix once per service: an undo after that waits for the next one. */
export const UNDO_NOTE =
    "This changes your saved usual mix. If it was already loaded onto your wedge for this service, the wedge stays as it is; the change takes effect from the next service."

export async function undoUsualMixTool(uid: string, args: ConfirmArgs, org: OrgId) {
    const { confirmToken } = args ?? {}
    const d = db()
    const ref = d.doc(usualMixPath(uid))
    const read = async () => {
        const snap = await ref.get()
        return snap.exists ? coerceUsualMix(uid, snap.data()) : null
    }
    return confirmed({
        tool: "undo_usual_mix",
        uid,
        org,
        args: { confirmToken },
        describe: "changed in your usual mix",
        preview: async () => {
            const { member } = await crcMember(d, uid)
            if (!member) return richError("monitor_access_denied", "You are not a member of the congregation that owns the mixer.", undefined)
            const mix = await read()
            if (!mix) return { noop: { ok: true, confirmationRequired: false, message: "You have no usual mix yet. Nothing was changed." } }
            const restored = undoUsualMix(mix)
            if (!restored) return { noop: { ok: true, confirmationRequired: false, message: "There is no earlier version to go back to. Nothing was changed." } }
            const digest = previewDigest({ updatedAt: mix.updatedAt, history: mix.history.length })
            return { preview: shown({ current: versionView(mix), wouldRestore: versionView(restored), note: UNDO_NOTE, digest }, "digest"), pin: { digest } }
        },
        changed: () =>
            richError("changed_since_preview", "Your usual mix changed since the preview. Nothing was changed.", { tool: "undo_usual_mix" }, freshPreviewHint("undo_usual_mix")),
        execute: async () => {
            const out = await d.runTransaction(async (tx) => {
                const snap = await tx.get(ref)
                const mix = snap.exists ? coerceUsualMix(uid, snap.data()) : null
                const restored = mix ? undoUsualMix(mix) : null
                if (!restored) return null
                // Not a setlist write (the guard does not flag it): monitor-live/usual/people/{uid} (the caller's own usual mix)
                tx.set(ref, restored)
                return restored
            })
            if (!out) return richError("changed_since_preview", "There is no earlier version to go back to any more. Nothing was changed.", { tool: "undo_usual_mix" })
            return { ok: true, done: true, usualMix: mixView(out), note: UNDO_NOTE }
        },
    })
}
