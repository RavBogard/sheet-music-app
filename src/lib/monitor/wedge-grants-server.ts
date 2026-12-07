import "server-only"

import { FieldPath } from "firebase-admin/firestore"
import type { BusAssignment } from "@/types/monitor"
import type { StagePlan, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { toMillis } from "@/app/api/cron/bridge-watch/evaluate"
import { bridgeConfigOrg, mixerOn, MIXER_ORG_ID } from "@/lib/org/mixer"
import { dayInZone, orgTimeZone } from "@/lib/org/locale"
import { startsAtFor } from "@/lib/today/build-today"
import { logger } from "@/lib/logger"
import * as store from "@/lib/stage/store"
import { writeInputHash } from "@/lib/mcp/write-receipts"
import { activeOccupants } from "./bus-index"
import { deriveDeskPlan, deskPlanProblems, type DeskPlanContent } from "./desk-plan"
import { loadServiceSchedule, loadWedgeSchedule } from "./load-service-schedule"
import { SERVICE_END_OFFSET_MS } from "./service-snapshot"
import { timedServices, type ServiceLike, type TimedService } from "./service-start"
import { coerceUsualMix, usualMixPath, type UsualMix } from "./usual-mix"
import { deriveWedgeGrants, grantWindow, GRANT_AFTER_END_MS, GRANT_OPENS_LOCAL, separateServiceWindows, type NoAccountPerson, type SkippedWedge } from "./wedge-grants"

/**
 * Wedge control from the plan, the server writer (DESIGN-MONITORS.md 3.3).
 *
 * `reconcileWedgeGrants(db, now)` rebuilds, from CRC's final stage plans for
 * services whose control window has not ended, every `source: 'stage-map'`
 * entry in `config/monitor.busAssignments`, drops expired entries, and
 * republishes `monitor-live/desk-plan`, all in ONE transaction. Every read
 * (schedule, plans, rooms, usual mixes, config) happens first; any failed read
 * throws and nothing is written. It is idempotent: a second run with nothing
 * changed writes nothing. Called after a finalize (never failing it) and by the
 * 15-minute `wedge-sync` cron.
 *
 * The server enforces windows itself, without relying on the bridge: a grant
 * is written only once its window is open (now >= startsAt), and removed once
 * it has ended. Two services on one day never hold a bus at once
 * (`separateServiceWindows`).
 *
 * Hand assignments win: a manual entry is never deleted or replaced before its
 * `expiresAt`, and while one is active on a bus no plan grant is written there
 * (and the desk plan leaves that bus alone). A standing assignment (no
 * expiry: every entry made before stage maps) is never stamped, expired or
 * removed, and does not hold its bus against a plan grant.
 *
 * CRC only, and only plans whose room has `consoleLinked: true`: any other
 * tenant or room is a no-op by construction (it only ever reads CRC's plans,
 * through the CRC-scoped store).
 */

type DB = FirebaseFirestore.Firestore

export const DESK_PLAN_PATH = ["monitor-live", "desk-plan"] as const
export const DESK_SYNC_PATH = ["monitor-live", "desk-sync"] as const

export interface ReconcileDeps {
    loadSchedule?: (now: number) => Promise<ServiceLike[]>
    mixerEnabled?: () => Promise<boolean>
    timeZone?: string
}

export interface ServiceGrantReport {
    setlistId: string
    planRevision: number
    startsAt: number
    expiresAt: number
    buses: Array<{ bus: number; people: string[] }>
    noAccount: NoAccountPerson[]
    skipped: SkippedWedge[]
}

export interface WedgeReconcileReport {
    ok: true
    skipped?: "feature_off" | "monitor_unconfigured" | "bridge_tenant_mismatch"
    services: ServiceGrantReport[]
    /** Stage-map entries now in config/monitor. */
    granted: number
    /** Plan grants whose window has not opened yet (written by a later run). */
    notYetOpen: number
    /** Buses where an active hand assignment holds off the plan's grant. */
    overriddenBuses: number[]
    /** Legacy entries (no source, no expiry) given a manual expiry this run. */
    stampedLegacy: Array<{ bus: number; userId: string; userName: string; expiresAt: number }>
    expiredDropped: number
    changedBuses: number[]
    deskPlan: { generation: number; changed: boolean; setlistId: string; idle?: DeskIdleReason } | null
}

export type DeskIdleReason = "no_upcoming_service" | "invalid_plan"

interface ServicePlan {
    service: TimedService
    plan: StagePlan
    room: StageRoom
    snapshot: StagePlanSnapshot
    grants: Map<number, BusAssignment[]>
    report: ServiceGrantReport
}

function sameList(a: BusAssignment[], b: BusAssignment[]): boolean {
    return JSON.stringify(a) === JSON.stringify(b)
}

function isExpired(a: BusAssignment, now: number): boolean {
    // Inclusive end, as the bridge reads it; a present non-number is dead too.
    const e = (a as { expiresAt?: unknown }).expiresAt
    return e !== undefined && (typeof e !== "number" || now > e)
}

function normalize(raw: unknown): BusAssignment[] {
    if (!raw) return []
    return (Array.isArray(raw) ? raw : [raw]).filter((a): a is BusAssignment => !!a && typeof (a as BusAssignment).userId === "string")
}

/** The stamped-entry repair stops here (2026-12-07 06:00 UTC); a hand assignment made on 2026-12-06 with the same expiry is also made standing until then. */
const REPAIR_UNTIL_MS = Date.UTC(2026, 11, 7, 6)

/** The end of tomorrow, local (deterministic within a day). */
export function endOfTomorrow(now: number, tz: string): number {
    const iso = startsAtFor(dayInZone(now + 24 * 60 * 60_000, tz), "23:59", tz)
    return iso ? Date.parse(iso) + 60_000 : now + 24 * 60 * 60_000
}

/**
 * The final plans (CRC, console-linked rooms) for services whose control window
 * has not ended. A failed read throws: the run must change nothing.
 */
async function servicePlans(db: DB, now: number, deps: ReconcileDeps, tz: string): Promise<ServicePlan[]> {
    const schedule = await (deps.loadSchedule ?? ((n: number) => loadWedgeSchedule(n, tz)))(now)
    const all: ServicePlan[] = []
    for (const service of timedServices(schedule, tz)) {
        const plan = await store.getPlan(db, MIXER_ORG_ID, service.setlistId)
        if (!plan || !(plan.status === "final" || plan.finalSnapshot)) continue
        const room = await store.getRoom(db, MIXER_ORG_ID, plan.roomId)
        if (!room?.consoleLinked) continue
        const snapshot = plan.finalSnapshot ?? store.planSnapshot(plan)
        const opensIso = startsAtFor(dayInZone(service.startMs, tz), GRANT_OPENS_LOCAL, tz)
        const window = grantWindow({
            serviceStartMs: service.startMs,
            opensAtMs: opensIso ? Date.parse(opensIso) : service.startMs,
            finalAtMs: toMillis(plan.finalAt),
            serviceEndOffsetMs: SERVICE_END_OFFSET_MS,
        })
        const derived = deriveWedgeGrants(room, { setlistId: plan.setlistId, revision: plan.revision ?? 0, finalSnapshot: snapshot }, window)
        all.push({
            service,
            plan,
            room,
            snapshot,
            grants: derived.grants,
            report: {
                setlistId: plan.setlistId,
                planRevision: plan.revision ?? 0,
                startsAt: window.startsAt,
                expiresAt: window.expiresAt,
                buses: [...derived.grants.entries()].sort((a, b) => a[0] - b[0]).map(([bus, list]) => ({ bus, people: list.map((a) => a.userName) })),
                noAccount: derived.noAccount,
                skipped: derived.skipped,
            },
        })
    }
    // Over every scheduled service (ended ones too), so a window never moves
    // when an earlier service drops out of the list.
    separateServiceWindows(all.map((p) => ({ serviceStartMs: p.service.startMs, grants: p.grants })))
    for (const p of all) {
        const starts = [...p.grants.values()].flat().map((a) => a.startsAt ?? p.report.startsAt)
        if (starts.length) p.report.startsAt = Math.min(...starts)
    }
    return all.filter((p) => [...p.grants.values()].flat().some((a) => !isExpired(a, now)) || now < p.report.expiresAt)
}

export async function reconcileWedgeGrants(db: DB, now: number, deps: ReconcileDeps = {}): Promise<WedgeReconcileReport> {
    const report: WedgeReconcileReport = {
        ok: true,
        services: [],
        granted: 0,
        notYetOpen: 0,
        overriddenBuses: [],
        stampedLegacy: [],
        expiredDropped: 0,
        changedBuses: [],
        deskPlan: null,
    }
    const enabled = deps.mixerEnabled ? await deps.mixerEnabled() : await mixerOn(MIXER_ORG_ID)
    if (!enabled) return { ...report, skipped: "feature_off" }
    const tz = deps.timeZone ?? orgTimeZone(MIXER_ORG_ID)

    // ── every read before the transaction; a failure throws, nothing written ──
    const plans = await servicePlans(db, now, deps, tz)
    report.services = plans.map((p) => p.report)
    const next = plans
        .filter((p) => now < p.service.startMs + SERVICE_END_OFFSET_MS)
        .sort((a, b) => a.service.startMs - b.service.startMs)[0]
    const mixUids = next ? [...new Set([...next.grants.values()].filter((l) => l.length === 1).map((l) => l[0].userId))] : []
    const mixSnaps = await Promise.all(mixUids.map((u) => db.doc(usualMixPath(u)).get()))
    const mixes = new Map<string, UsualMix>()
    mixUids.forEach((u, i) => {
        const m = mixSnaps[i].exists ? coerceUsualMix(u, mixSnaps[i].data()) : null
        if (m) mixes.set(u, m)
    })

    // All services' grants together: separateServiceWindows keeps their
    // windows on one bus apart.
    const wanted = new Map<number, BusAssignment[]>()
    for (const p of plans) {
        for (const [bus, list] of p.grants) wanted.set(bus, [...(wanted.get(bus) ?? []), ...list])
    }

    const firstReleaseStamp = endOfTomorrow(Date.UTC(2026, 11, 6, 20), tz)

    const ref = db.collection("config").doc("monitor")
    const deskRef = db.collection(DESK_PLAN_PATH[0]).doc(DESK_PLAN_PATH[1])
    const outcome = await db.runTransaction(async (tx) => {
        const [snap, deskSnap] = await Promise.all([tx.get(ref), tx.get(deskRef)])
        if (!snap.exists) return { skipped: "monitor_unconfigured" as const }
        const data = snap.data() as Record<string, unknown>
        if (bridgeConfigOrg(data) !== MIXER_ORG_ID) return { skipped: "bridge_tenant_mismatch" as const }
        const current = (data.busAssignments ?? {}) as Record<string, unknown>
        const keys = new Set<string>([...Object.keys(current), ...[...wanted.keys()].map(String)])
        const updates: Array<[string, BusAssignment[] | null]> = []
        const stampedLegacy: WedgeReconcileReport["stampedLegacy"] = []
        const overridden: number[] = []
        let expiredDropped = 0
        let granted = 0
        let notYetOpen = 0
        for (const key of keys) {
            const bus = Number(key)
            const before = normalize(current[key])
            const grants = Number.isInteger(bus) ? (wanted.get(bus) ?? []) : []
            const kept: BusAssignment[] = []
            for (const a of before) {
                if (a.source === "stage-map") continue
                if (isExpired(a, now)) {
                    expiredDropped++
                    continue
                }
                // A standing assignment (no expiry: every entry made before
                // stage maps) is left exactly as it is. It never expires and
                // it does not hold the bus against a plan grant.
                // Repair: the first release stamped standing entries on
                // 2026-12-06 with an expiry at the end of the next day. Those
                // are put back as standing entries.
                if (now < REPAIR_UNTIL_MS && a.source === "manual" && a.expiresAt === firstReleaseStamp) {
                    const { source: _source, expiresAt: _expiresAt, ...standing } = a
                    kept.push(standing)
                    continue
                }
                kept.push(a)
            }
            expiredDropped += before.filter((a) => a.source === "stage-map" && isExpired(a, now)).length
            // An active hand assignment holds the bus: no plan grant there until it expires.
            const held = activeOccupants(kept.filter((a) => a.expiresAt !== undefined), now).length > 0
            if (held && grants.some((a) => !isExpired(a, now))) overridden.push(bus)
            const live = held ? [] : grants.filter((a) => !isExpired(a, now))
            const open = live.filter((a) => typeof a.startsAt !== "number" || now >= a.startsAt)
            notYetOpen += live.length - open.length
            granted += open.length
            const nextList = [...kept, ...open]
            if (!sameList(before, nextList)) updates.push([key, nextList.length ? nextList : null])
        }

        // ── the desk plan, from the same reads ──
        const monitorBuses = Array.isArray(data.monitorBuses) ? (data.monitorBuses as unknown[]).filter((b): b is number => typeof b === "number") : []
        const desk = deskPlanFor(next, overridden, mixes, data.ceilings, monitorBuses, now)
        const prev = deskSnap.exists ? (deskSnap.data() as Record<string, unknown>) : undefined
        const prevGen = typeof prev?.generation === "number" ? prev.generation : 0
        let deskPlan: WedgeReconcileReport["deskPlan"]
        if (prev && prev.contentHash === desk.contentHash) {
            deskPlan = { generation: prevGen, changed: false, setlistId: desk.content.setlistId, ...(desk.idle ? { idle: desk.idle } : {}) }
        } else {
            const generation = prevGen + 1
            // Not a setlist write (the guard does not flag it): monitor-live/desk-plan (what the console should show)
            tx.set(deskRef, { ...desk.content, generation, contentHash: desk.contentHash, updatedAt: now })
            deskPlan = { generation, changed: true, setlistId: desk.content.setlistId, ...(desk.idle ? { idle: desk.idle } : {}) }
        }

        if (updates.length > 0) {
            const [first, ...rest] = updates
            const flat: unknown[] = []
            for (const [k, v] of rest) flat.push(new FieldPath("busAssignments", k), v)
            // Not a setlist write (the guard does not flag it): config/monitor bus grants (wedge control from the stage plan)
            tx.update(ref, new FieldPath("busAssignments", first[0]), first[1], ...flat)
        }
        return {
            stampedLegacy,
            expiredDropped,
            granted,
            notYetOpen,
            overriddenBuses: overridden.sort((a, b) => a - b),
            changedBuses: updates.map(([k]) => Number(k)).sort((a, b) => a - b),
            deskPlan,
        }
    })
    if ("skipped" in outcome) return { ...report, skipped: outcome.skipped }
    return Object.assign(report, outcome)
}

/**
 * An idle desk plan: no channels, buses or loads, so old names and loads stop
 * applying. The bridge's parser accepts it (numeric generation and freezeAtMs,
 * empty lists). Its hash ignores the time, so it is written once per reason.
 */
function idleDeskPlan(reason: DeskIdleReason, now: number) {
    const content = { idle: reason, setlistId: "", planRevision: 0, serviceStartMs: now, freezeAtMs: now, channels: [], buses: [], loads: [] }
    return { content, contentHash: writeInputHash({ idle: reason }), idle: reason }
}

/**
 * The desk plan for the next service still under way or to come (the earliest
 * whose end, start + 2 h, has not passed), without the buses a hand assignment
 * holds. No such service, or a plan the bridge would reject, gives the idle plan
 * (the validation error is logged). `generation` bumps only when the content changes.
 */
function deskPlanFor(
    next: ServicePlan | undefined,
    overridden: number[],
    mixes: Map<string, UsualMix>,
    ceilings: unknown,
    monitorBuses: number[],
    now: number,
): { content: Record<string, unknown> & { setlistId: string }; contentHash: string; idle?: DeskIdleReason } {
    if (!next) return idleDeskPlan("no_upcoming_service", now)
    // A bus a hand assignment holds is neither named, coloured nor loaded.
    const grants = new Map([...next.grants].filter(([bus]) => !overridden.includes(bus)))
    const content: DeskPlanContent = deriveDeskPlan(next.room, next.snapshot, grants, mixes, ceilings as Parameters<typeof deriveDeskPlan>[4], {
        setlistId: next.plan.setlistId,
        planRevision: next.plan.revision ?? 0,
        serviceStartMs: next.service.startMs,
        serviceEndMs: next.service.startMs + SERVICE_END_OFFSET_MS,
        monitorBuses: monitorBuses.filter((b) => !overridden.includes(b)),
    })
    // The bridge rejects the whole plan for one bad entry: publish the idle plan instead.
    const problems = deskPlanProblems(content, monitorBuses)
    if (problems.length) {
        logger.error("[wedge-grants] desk plan for %s is malformed, idle plan published: %s", next.plan.setlistId, problems.join(", "))
        return idleDeskPlan("invalid_plan", now)
    }
    return { content: content as unknown as Record<string, unknown> & { setlistId: string }, contentHash: writeInputHash(content as unknown as Record<string, unknown>) }
}

/**
 * When a manual entry written now (Drew's override) stops: the end of the
 * current or next service in the schedule, plus the same hour a grant gets.
 * With no service in the next week, the end of tomorrow (local), so the same
 * call made twice in a day writes the same expiry.
 */
export async function manualOverrideExpiry(now: number, deps: Pick<ReconcileDeps, "loadSchedule" | "timeZone"> = {}): Promise<number> {
    const tz = deps.timeZone ?? orgTimeZone(MIXER_ORG_ID)
    let schedule: ServiceLike[] = []
    try {
        schedule = await (deps.loadSchedule ?? loadServiceSchedule)(now)
    } catch (err) {
        logger.warn("[wedge-grants] could not load the service schedule for an override expiry:", err)
    }
    const next = timedServices(schedule, tz).find((s) => now < s.startMs + SERVICE_END_OFFSET_MS)
    if (next) return next.startMs + SERVICE_END_OFFSET_MS + GRANT_AFTER_END_MS
    return endOfTomorrow(now, tz)
}
