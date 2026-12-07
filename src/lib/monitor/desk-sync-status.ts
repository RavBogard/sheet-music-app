/**
 * The desk-sync status verdict (DESIGN-MONITORS.md 3.5 "honest status"). Pure and
 * client-safe: the MCP read, the engineer panel, the plan page and the
 * pre-service alert all use this one function so they cannot disagree.
 */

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
    | "not_reported"
    | "not_reported"

/** The bridge counts as seen within this long of its last heartbeat (as get_bridge_health). */
export const BRIDGE_SEEN_S = 120
/** A write pass stuck at `writing` longer than this was interrupted. */
/** A plan changed this recently is still being picked up by the bridge. */
export const CATCHUP_MS = 2 * 60_000
export const WRITING_STALE_MS = 2 * 60_000

/**
 * One status from the desk plan, the bridge's desk sync, and its heartbeat
 * (DESIGN-MONITORS.md 3.5 "honest status"). Pure.
 */
export function deskSyncStatus(
    plan: { generation?: unknown; updatedAt?: unknown } | null,
    sync: { generation?: unknown; phase?: unknown; at?: unknown } | null,
    bridge: { lastSeenAgeS: number | null; socketAlive: boolean | null },
    now: number,
): DeskSyncStatus {
    if (!plan || typeof plan.generation !== "number") return "no_plan"
    // The released bridge never writes desk-sync: say nothing is known, not "behind".
    if (!sync) return "not_reported"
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
    // A plan the bridge has had under CATCHUP_MS to pick up is still arriving, not behind.
    const planAt = typeof plan.updatedAt === "number" ? plan.updatedAt : null
    return planAt != null && now - planAt < CATCHUP_MS ? "writing" : "behind"
}

/** The `monitor.*` message key that words each status (the panel and the plan page share them). */
export const DESK_STATUS_KEYS: Record<DeskSyncStatus, string> = {
    no_plan: "monitor.deskNoPlan",
    confirmed: "monitor.deskConfirmed",
    waiting_for_bridge: "monitor.deskWaitingBridge",
    console_not_answering: "monitor.deskConsoleSilent",
    writing: "monitor.deskWriting",
    interrupted: "monitor.deskInterrupted",
    differences: "monitor.deskDifferences",
    frozen: "monitor.deskFrozen",
    behind: "monitor.deskBehind",
    not_reported: "monitor.deskNotReported",
}

/** One item of `desk-sync.items` that is not `ok`, in the parts a sentence needs. */
export interface DeskDifference {
    kind: "ch" | "bus"
    n: number
    field: string
    want: string
    got: string
    unconfirmed: boolean
}

/** "ch:7:name" and "bus:5:color" items that are not ok; anything else is ignored. */
export function deskDifferences(items: unknown): DeskDifference[] {
    if (!Array.isArray(items)) return []
    const out: DeskDifference[] = []
    for (const raw of items) {
        const i = raw as { target?: unknown; want?: unknown; got?: unknown; status?: unknown } | null
        if (!i || typeof i.target !== "string" || i.status === "ok") continue
        const m = /^(ch|bus):(\d+):(\w+)$/.exec(i.target)
        if (!m) continue
        out.push({
            kind: m[1] as "ch" | "bus",
            n: Number(m[2]),
            field: m[3],
            want: String(i.want ?? ""),
            got: i.got == null ? "" : String(i.got),
            unconfirmed: i.status === "unconfirmed" || i.got == null,
        })
    }
    return out
}

/** The bus of a load record (`<setlistId>[:<rev>]:<bus>:<uid>`), or null. */
export function loadBusOf(loadId: unknown): number | null {
    if (typeof loadId !== "string") return null
    const parts = loadId.split(":")
    const bus = Number(parts[parts.length - 2])
    return Number.isInteger(bus) ? bus : null
}
