import "server-only"

import { randomBytes } from "node:crypto"

import type { Firestore } from "firebase-admin/firestore"

import { ACTIONS, AUDIT, RECORDERS, REQUESTS, RETENTION_MS, recorderSub } from "@/lib/service-recordings/store"
import type { SweepReport } from "@/lib/service-recordings/sweep"
import type { Recorder, RecorderAlert, RecorderAuditRecord, StoredRecordRequest, StoredRecorderAction } from "@/types/service-recording"

/**
 * Service recording slice A2a: the recorder-watch cron's work, every 15
 * minutes. For each active recorder it sets `alert` when the heartbeat is
 * older than 10 minutes (or never came) or the last self-check failed, AND
 * one of its tenants (feature on) has an event starting within the next 90
 * minutes; otherwise it clears the alert. It marks open items that nobody
 * collected in time `expired` (with an audit row), and once a UTC day it runs
 * the abandoned-upload sweep for real.
 *
 * Safe if fired twice: an alert that is already right is not rewritten (its
 * `since` keeps the first time), expiry re-checks each item inside a
 * transaction, and the daily sweep is claimed in a transaction on
 * `config/recorderWatch`.
 */

export const STALE_HEARTBEAT_MS = 10 * 60 * 1000
export const ALERT_LOOKAHEAD_MS = 90 * 60 * 1000
/** A delivered, unacked item keeps this long past its expiry, so a late "started" ack can still land. */
export const DELIVERED_GRACE_MS = 30 * 60 * 1000

function expiredBy(d: { expiresAt: number; deliveredAt?: string }, now: number): boolean {
    if (typeof d.expiresAt !== "number") return true
    return now >= d.expiresAt + (d.deliveredAt ? DELIVERED_GRACE_MS : 0)
}
const WATCH_DOC = "recorderWatch"

export interface WatchDeps {
    db: Firestore
    now: number
    /** Tenants with the feature on. */
    tenantsOn: string[]
    /** Start times (epoch ms) of a tenant's upcoming events, from the today feed. */
    startsFor: (org: string) => Promise<number[]>
    sweep: () => Promise<SweepReport>
    /** The daily orphan pass (release.ts retryReleasedOrphans), tenants with the feature on only. */
    orphans?: (tenantsOn: string[]) => Promise<{ retried: number }>
}

export interface WatchReport {
    recorders: number
    alertsSet: string[]
    alertsCleared: string[]
    expired: number
    sweep: { ran: boolean; deletedRecords?: number; deletedObjects?: number; errors?: number; error?: string }
    orphans?: { retried: number } | { error: string }
}

/** The alert a recorder should carry now, or null. */
export function alertKind(r: Recorder, now: number): RecorderAlert["kind"] | null {
    const hb = r.lastHeartbeatAt ? Date.parse(r.lastHeartbeatAt) : NaN
    if (!Number.isFinite(hb) || now - hb > STALE_HEARTBEAT_MS) return "stale_heartbeat"
    if (r.lastSelfCheck && r.lastSelfCheck.ok === false) return "self_check_failed"
    return null
}

async function expireOpen(db: Firestore, recorderId: string, now: number): Promise<number> {
    let n = 0
    for (const sub of [REQUESTS, ACTIONS] as const) {
        const snap = await recorderSub(db, recorderId, sub).where("status", "==", "open").get()
        for (const doc of snap.docs) {
            const d = doc.data() as StoredRecordRequest | StoredRecorderAction
            if (!expiredBy(d, now)) continue
            const did = await db.runTransaction(async (tx) => {
                const fresh = await tx.get(doc.ref)
                const f = fresh.exists ? (fresh.data() as StoredRecordRequest | StoredRecorderAction) : null
                if (!f || f.status !== "open" || !expiredBy(f, now)) return false
                tx.update(doc.ref, { status: "expired" })
                const id = `au-${String(now).padStart(15, "0")}-${randomBytes(4).toString("hex")}`
                const row: RecorderAuditRecord = {
                    id,
                    orgId: f.orgId,
                    recorderId,
                    at: new Date(now).toISOString(),
                    event: "expired",
                    item: sub === REQUESTS ? "request" : "action",
                    itemId: f.id,
                    what: "kind" in f ? f.kind : f.action,
                    by: "watch",
                    status: "expired",
                    expireAt: new Date(now + RETENTION_MS),
                }
                tx.set(recorderSub(db, recorderId, AUDIT).doc(id), row)
                return true
            })
            if (did) n++
        }
    }
    return n
}

/** Claims today's sweep (UTC day) once, across concurrent runs. */
async function claimDailySweep(db: Firestore, now: number): Promise<boolean> {
    const day = new Date(now).toISOString().slice(0, 10)
    const ref = db.collection("config").doc(WATCH_DOC)
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const prev = snap.exists ? (snap.data() as { lastSweepDay?: string }).lastSweepDay : undefined
        if (prev === day) return false
        tx.set(ref, { lastSweepDay: day, lastSweepAt: new Date(now).toISOString() }, { merge: true })
        return true
    })
}

export async function runRecorderWatch(deps: WatchDeps): Promise<WatchReport> {
    const { db, now } = deps
    const on = new Set(deps.tenantsOn)
    const report: WatchReport = { recorders: 0, alertsSet: [], alertsCleared: [], expired: 0, sweep: { ran: false } }

    // A tenant's "event soon" is looked up once per run.
    const soonCache = new Map<string, Promise<boolean>>()
    const soon = (org: string) => {
        if (!soonCache.has(org)) {
            soonCache.set(
                org,
                deps
                    .startsFor(org)
                    .then((starts) => starts.some((t) => t >= now && t - now <= ALERT_LOOKAHEAD_MS))
                    .catch(() => false),
            )
        }
        return soonCache.get(org)!
    }

    const snap = await db.collection(RECORDERS).get()
    for (const doc of snap.docs) {
        const r = { ...(doc.data() as Recorder), id: doc.id }
        const tenants = (Array.isArray(r.tenants) ? r.tenants : []).filter((t) => on.has(t))
        report.recorders++

        let want: RecorderAlert["kind"] | null = null
        if (r.status === "active" && tenants.length) {
            const kind = alertKind(r, now)
            if (kind) {
                for (const t of tenants) {
                    if (await soon(t)) {
                        want = kind
                        break
                    }
                }
            }
            report.expired += await expireOpen(db, r.id, now)
        }

        const have = r.alert ?? null
        if (want && have?.kind !== want) {
            const alert: RecorderAlert = { kind: want, since: new Date(now).toISOString() }
            await doc.ref.update({ alert })
            report.alertsSet.push(r.id)
        } else if (!want && have) {
            await doc.ref.update({ alert: null })
            report.alertsCleared.push(r.id)
        }
    }

    if (on.size && (await claimDailySweep(db, now))) {
        try {
            const s = await deps.sweep()
            report.sweep = { ran: true, deletedRecords: s.deletedRecords, deletedObjects: s.deletedObjects, errors: s.errors.length }
        } catch (err) {
            report.sweep = { ran: true, error: String(err) }
        }
        // Public copies a release or unpublish could not delete: retried once a day, bounded.
        if (deps.orphans) {
            try {
                report.orphans = await deps.orphans([...on])
            } catch (err) {
                report.orphans = { error: String(err) }
            }
        }
    }
    return report
}
