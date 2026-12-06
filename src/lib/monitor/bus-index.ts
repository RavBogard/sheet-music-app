import type { BusAssignment } from "@/types/monitor"

/**
 * Monitor bus-index helpers (iPad consumer plane).
 *
 * DEFECT-REGISTER C-11: bus index **0 is a valid bus**. Several call sites
 * gated their fader handlers on `if (!myBusIndex) return`, which silently
 * dropped every command for a musician assigned bus 0 (and conflated "bus 0"
 * with "no bus"). Use this predicate (or an explicit `== null` check) instead
 * of truthiness so 0 is treated as a real assignment.
 */
export function hasAssignedBus(busIndex: number | null | undefined): busIndex is number {
    return busIndex != null
}

/**
 * The occupants of one `config/monitor.busAssignments` slot whose window covers
 * `now` (DESIGN-MONITORS.md 3.2). A slot may be one entry (legacy), a list, or
 * null. An entry with no `startsAt` / `expiresAt` is always active (every manual
 * entry written before stage maps). Both ends are inclusive epoch ms; a field
 * that is present but not a number makes the entry inactive (the bridge's rule).
 * Every server and app reader of bus ownership goes through this (server-monitor,
 * service-snapshot, monitor-store, use-monitor-access). The server does not rely
 * on the bridge: a grant is written only once its window is open and the
 * wedge-sync cron removes it after it ends; the bridge applies the same rule
 * on its own side. Pure and client-safe.
 */
export function activeOccupants(
    slot: BusAssignment | BusAssignment[] | null | undefined,
    now: number,
): BusAssignment[] {
    if (!slot) return []
    const list = Array.isArray(slot) ? slot : [slot]
    return list.filter((a): a is BusAssignment => {
        if (!a || typeof a.userId !== "string" || a.userId.length === 0) return false
        const { startsAt, expiresAt } = a as { startsAt?: unknown; expiresAt?: unknown }
        if (startsAt !== undefined && (typeof startsAt !== "number" || !Number.isFinite(startsAt) || now < startsAt)) return false
        if (expiresAt !== undefined && (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || now > expiresAt)) return false
        return true
    })
}
