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
import { loadServiceSchedule } from "./load-service-schedule"
import { SERVICE_END_OFFSET_MS } from "./service-snapshot"
import { timedServices, type ServiceLike, type TimedService } from "./service-start"
import { coerceUsualMix, usualMixPath, type UsualMix } from "./usual-mix"
import { deriveWedgeGrants, grantWindow, GRANT_AFTER_END_MS, GRANT_OPENS_LOCAL, type NoAccountPerson, type SkippedWedge } from "./wedge-grants"

/**
 * Wedge control from the plan, the server writer (DESIGN-MONITORS.md 3.3).
 *
 * `reconcileWedgeGrants(db, now)` rebuilds, from CRC's final stage plans for
 * services whose control window has not ended, every `source: 'stage-map'`
 * entry in `config/monitor.busAssignments`, drops expired entries, and
 * republishes `monitor-live/desk-plan` for the next service. It is idempotent:
 * running it again with nothing changed writes nothing. Called after a finalize
 * (never failing it) and by the 15-minute `wedge-sync` cron, which opens windows
 * on time, closes expired ones, and repairs a missed call.
 *
 * CRC only, and only plans whose room has `consoleLinked: true`: any other
 * tenant or room is a no-op by construction (it only ever reads CRC's plans,
 * through the CRC-scoped store).
 *
 * Retiring hand assignment (logged, follows from the owner's decision): while a
 * stage-map grant is active on a bus, a manual entry there for a different
 * person with no `expiresAt` (a standing hand assignment from before stage maps)
 * is removed. A manual entry WITH an `expiresAt` is Drew's deliberate
 * one-service override and is kept until it expires.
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
    removedManual: Array<{ bus: number; userId: string; userName: string }>
    expiredDropped: number
    changedBuses: number[]
    deskPlan: { generation: number; changed: boolean; setlistId: string } | null
}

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

/** The final plans (CRC, console-linked rooms) for services whose control window has not ended. */
async function servicePlans(db: DB, now: number, deps: ReconcileDeps): Promise<ServicePlan[]> {
    const tz = deps.timeZone ?? orgTimeZone(MIXER_ORG_ID)
    let schedule: ServiceLike[] = []
    try {
        schedule = await (deps.loadSchedule ?? loadServiceSchedule)(now)
    } catch (err) {
        logger.warn("[wedge-grants] could not load the service schedule; treating as none:", err)
    }
    const live = timedServices(schedule, tz).filter((s) => now < s.startMs + SERVICE_END_OFFSET_MS + GRANT_AFTER_END_MS)
    const out: ServicePlan[] = []
    for (const service of live) {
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
        out.push({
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
    return out
}

export async function reconcileWedgeGrants(db: DB, now: number, deps: ReconcileDeps = {}): Promise<WedgeReconcileReport> {
    const report: WedgeReconcileReport = { ok: true, services: [], granted: 0, removedManual: [], expiredDropped: 0, changedBuses: [], deskPlan: null }
    const enabled = deps.mixerEnabled ? await deps.mixerEnabled() : await mixerOn(MIXER_ORG_ID)
    if (!enabled) return { ...report, skipped: "feature_off" }

    const plans = await servicePlans(db, now, deps)
    report.services = plans.map((p) => p.report)

    // All services' grants together: windows of different services do not
    // overlap, and activeOccupants picks the one in force.
    const wanted = new Map<number, BusAssignment[]>()
    for (const p of plans) {
        for (const [bus, list] of p.grants) wanted.set(bus, [...(wanted.get(bus) ?? []), ...list])
    }

    const ref = db.collection("config").doc("monitor")
    const outcome = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        if (!snap.exists) return { skipped: "monitor_unconfigured" as const }
        const data = snap.data() as Record<string, unknown>
        if (bridgeConfigOrg(data) !== MIXER_ORG_ID) return { skipped: "bridge_tenant_mismatch" as const }
        const current = (data.busAssignments ?? {}) as Record<string, unknown>
        const keys = new Set<string>([...Object.keys(current), ...[...wanted.keys()].map(String)])
        const updates: Array<[string, BusAssignment[] | null]> = []
        const removedManual: WedgeReconcileReport["removedManual"] = []
        let expiredDropped = 0
        let granted = 0
        for (const key of keys) {
            const bus = Number(key)
            const before = normalize(current[key])
            const grants = Number.isInteger(bus) ? (wanted.get(bus) ?? []) : []
            const activeGrantUids = new Set(activeOccupants(grants, now).map((a) => a.userId))
            const kept: BusAssignment[] = []
            for (const a of before) {
                if (a.source === "stage-map") continue
                if (isExpired(a, now)) {
                    expiredDropped++
                    continue
                }
                if (activeGrantUids.size > 0 && !activeGrantUids.has(a.userId) && typeof a.expiresAt !== "number") {
                    removedManual.push({ bus, userId: a.userId, userName: a.userName })
                    continue
                }
                kept.push(a)
            }
            const fresh = grants.filter((a) => !isExpired(a, now))
            expiredDropped += before.filter((a) => a.source === "stage-map" && isExpired(a, now)).length
            granted += fresh.length
            const next = [...kept, ...fresh]
            if (!sameList(before, next)) updates.push([key, next.length ? next : null])
        }
        if (updates.length > 0) {
            const [first, ...rest] = updates
            const flat: unknown[] = []
            for (const [k, v] of rest) flat.push(new FieldPath("busAssignments", k), v)
            // Not a setlist write (the guard does not flag it): config/monitor bus grants (wedge control from the stage plan)
            tx.update(ref, new FieldPath("busAssignments", first[0]), first[1], ...flat)
        }
        return { removedManual, expiredDropped, granted, changedBuses: updates.map(([k]) => Number(k)).sort((a, b) => a - b) }
    })
    if ("skipped" in outcome) return { ...report, skipped: outcome.skipped }
    Object.assign(report, outcome)

    try {
        report.deskPlan = await publishDeskPlan(db, now, plans)
    } catch (err) {
        logger.warn("[wedge-grants] desk plan not published (grants were):", err)
    }
    return report
}

/**
 * Publish `monitor-live/desk-plan` for the next service still under way or to
 * come (the earliest whose end, start + 2 h, has not passed). With no such
 * service the document is left as it is. `generation` bumps only when the
 * content changes, so the bridge's "same generation, confirmed" status holds.
 */
async function publishDeskPlan(db: DB, now: number, plans: ServicePlan[]): Promise<WedgeReconcileReport["deskPlan"]> {
    const next = plans
        .filter((p) => now < p.service.startMs + SERVICE_END_OFFSET_MS)
        .sort((a, b) => a.service.startMs - b.service.startMs)[0]
    if (!next) return null

    const uids = [...new Set([...next.grants.values()].filter((l) => l.length === 1).map((l) => l[0].userId))]
    const [monitorSnap, ...mixSnaps] = await Promise.all([
        db.collection("config").doc("monitor").get(),
        ...uids.map((u) => db.doc(usualMixPath(u)).get()),
    ])
    const mixes = new Map<string, UsualMix>()
    uids.forEach((u, i) => {
        const m = mixSnaps[i].exists ? coerceUsualMix(u, mixSnaps[i].data()) : null
        if (m) mixes.set(u, m)
    })
    const monitor = monitorSnap.data() as Record<string, unknown> | undefined
    const ceilings = monitor?.ceilings
    const monitorBuses = Array.isArray(monitor?.monitorBuses) ? (monitor!.monitorBuses as unknown[]).filter((b): b is number => typeof b === "number") : []
    const content: DeskPlanContent = deriveDeskPlan(next.room, next.snapshot, next.grants, mixes, ceilings, {
        setlistId: next.plan.setlistId,
        planRevision: next.plan.revision ?? 0,
        serviceStartMs: next.service.startMs,
        serviceEndMs: next.service.startMs + SERVICE_END_OFFSET_MS,
        monitorBuses,
    })
    // The bridge rejects the whole plan for one bad entry: never publish one.
    const problems = deskPlanProblems(content, monitorBuses)
    if (problems.length) {
        logger.warn("[wedge-grants] desk plan not published, malformed: %s", problems.join(", "))
        return null
    }
    const contentHash = writeInputHash(content as unknown as Record<string, unknown>)
    const ref = db.collection(DESK_PLAN_PATH[0]).doc(DESK_PLAN_PATH[1])
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const prev = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
        const prevGen = typeof prev?.generation === "number" ? prev.generation : 0
        if (prev && prev.contentHash === contentHash) return { generation: prevGen, changed: false, setlistId: content.setlistId }
        const generation = prevGen + 1
        // Not a setlist write (the guard does not flag it): monitor-live/desk-plan (what the console should show)
        tx.set(ref, { ...content, generation, contentHash, updatedAt: now })
        return { generation, changed: true, setlistId: content.setlistId }
    })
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
    const endOfTomorrow = startsAtFor(dayInZone(now + 24 * 60 * 60_000, tz), "23:59", tz)
    return endOfTomorrow ? Date.parse(endOfTomorrow) + 60_000 : now + 24 * 60 * 60_000
}
