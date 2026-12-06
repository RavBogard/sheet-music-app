import type { BusAssignment } from "@/types/monitor"
import type { PositionItem, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { monitorList } from "@/lib/stage/derive"

/**
 * Wedge control from the plan (DESIGN-MONITORS.md 3.3): who controls which
 * wedge mix, derived from a final stage plan. Pure: no Firestore, no clock.
 *
 * Each wedge on the plan whose house output is a `wedge` with a bus in 1-5
 * grants that bus to every person standing at a position wired to that wedge
 * who has an account (`userId`). Two people at one wedge share the mix; one
 * person at two wedges holds both. A person with no account gets no grant and
 * is listed in `noAccount`, so the plan's sound view can say who has not signed
 * in yet.
 */

/** Personal wedge buses on CRC's X32 (the same bounds as MONITOR_BUS_MIN/MAX). */
export const WEDGE_BUS_MIN = 1
export const WEDGE_BUS_MAX = 5

/** A grant stays valid this long after the service ends (start + 2 h). */
export const GRANT_AFTER_END_MS = 60 * 60_000

/** Control opens at this local wall-clock time on the service day (or at finalize, if later). */
export const GRANT_OPENS_LOCAL = "06:00"

export interface GrantWindow {
    /** Epoch ms; the grant is not valid before. */
    startsAt: number
    /** Epoch ms; the grant is not valid after. */
    expiresAt: number
}

/** The plan fields the derivation reads (a StagePlan satisfies it). */
export interface GrantPlan {
    setlistId: string
    revision: number
    finalSnapshot?: StagePlanSnapshot
}

export interface NoAccountPerson {
    positionId: string
    name: string
    bus: number
    wedgeLabel: string
}

export interface SkippedWedge {
    wedgeItemId: string
    label: string
    reason: "no_output" | "not_a_wedge_output" | "no_bus" | "bus_out_of_range"
    bus?: number
}

export interface WedgeGrants {
    /** Bus index to its occupants, in position order. Buses with nobody are absent. */
    grants: Map<number, BusAssignment[]>
    noAccount: NoAccountPerson[]
    skipped: SkippedWedge[]
}

type RoomLike = Pick<StageRoom, "canvas" | "patch">

/**
 * The grants a final plan makes. Reads only `plan.finalSnapshot` (an edit after
 * the final, which turns the plan back to draft, changes nothing until the next
 * finalize). A plan with no snapshot grants nothing.
 */
export function deriveWedgeGrants(room: RoomLike, plan: GrantPlan, window: GrantWindow): WedgeGrants {
    const out: WedgeGrants = { grants: new Map(), noAccount: [], skipped: [] }
    const snap = plan.finalSnapshot
    if (!snap) return out
    const outputs = new Map((room.patch?.outputs ?? []).map((o) => [o.id, o]))
    const positions = new Map(
        snap.items.filter((i): i is PositionItem => i.kind === "position").map((p) => [p.id, p]),
    )
    for (const row of monitorList(room, snap)) {
        const output = outputs.get(row.outputId)
        if (!output) {
            out.skipped.push({ wedgeItemId: row.wedgeItemId, label: row.label, reason: "no_output" })
            continue
        }
        if (output.kind !== "wedge") {
            out.skipped.push({ wedgeItemId: row.wedgeItemId, label: row.label, reason: "not_a_wedge_output" })
            continue
        }
        if (typeof output.bus !== "number") {
            out.skipped.push({ wedgeItemId: row.wedgeItemId, label: row.label, reason: "no_bus" })
            continue
        }
        const bus = output.bus
        if (!Number.isInteger(bus) || bus < WEDGE_BUS_MIN || bus > WEDGE_BUS_MAX) {
            out.skipped.push({ wedgeItemId: row.wedgeItemId, label: row.label, reason: "bus_out_of_range", bus })
            continue
        }
        for (const pos of row.positions) {
            if (!positions.has(pos.itemId)) continue
            const person = snap.people?.[pos.itemId]
            if (!person?.name) continue
            if (!person.userId) {
                out.noAccount.push({ positionId: pos.itemId, name: person.name, bus, wedgeLabel: row.label })
                continue
            }
            const list = out.grants.get(bus) ?? []
            if (list.some((a) => a.userId === person.userId)) continue
            list.push({
                userId: person.userId,
                userName: person.name,
                source: "stage-map",
                setlistId: plan.setlistId,
                planRevision: plan.revision,
                positionId: pos.itemId,
                startsAt: window.startsAt,
                expiresAt: window.expiresAt,
            })
            out.grants.set(bus, list)
        }
    }
    return out
}

/**
 * The control window (owner's decision, 2026-12-06): from the later of the
 * finalize time and 06:00 local on the service day, until an hour after the
 * service ends (start + 2 h + 1 h). `opensAtMs` is 06:00 local on the service
 * day, worked out by the caller in the tenant's zone.
 */
export function grantWindow(args: { serviceStartMs: number; opensAtMs: number; finalAtMs: number | null; serviceEndOffsetMs: number }): GrantWindow {
    const startsAt = Math.max(args.opensAtMs, args.finalAtMs ?? args.opensAtMs)
    return { startsAt, expiresAt: args.serviceStartMs + args.serviceEndOffsetMs + GRANT_AFTER_END_MS }
}

/**
 * Two services on one day never hold a bus at the same time: a later service's
 * window on a bus opens just after the earlier service's window on that bus
 * ends (and never before its own opening). When that would be after the later
 * service starts (services under three hours apart), the later one opens at its
 * start and the earlier one's window on that bus is cut to end just before.
 * Mutates the entries in place. Pure otherwise.
 */
export function separateServiceWindows(services: Array<{ serviceStartMs: number; grants: Map<number, BusAssignment[]> }>): void {
    const lastOnBus = new Map<number, BusAssignment[]>()
    for (const s of [...services].sort((a, b) => a.serviceStartMs - b.serviceStartMs)) {
        for (const [bus, entries] of s.grants) {
            const prev = lastOnBus.get(bus)
            if (prev?.length && entries.length) {
                const prevEnd = Math.max(...prev.map((a) => a.expiresAt ?? 0))
                let start = Math.max(...entries.map((a) => a.startsAt ?? 0), prevEnd + 1)
                if (start > s.serviceStartMs) {
                    start = Math.max(Math.min(...entries.map((a) => a.startsAt ?? 0)), s.serviceStartMs)
                    for (const a of prev) if ((a.expiresAt ?? 0) >= start) a.expiresAt = start - 1
                }
                for (const a of entries) a.startsAt = Math.max(a.startsAt ?? 0, start)
            }
            if (entries.length) lastOnBus.set(bus, entries)
        }
    }
}
