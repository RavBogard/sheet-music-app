import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { logger } from "@/lib/logger"
import { buildToday } from "@/lib/today/emit-today"

/** A run takes seconds; a lock older than this is a crashed run, not a peer. */
const LOCK_TTL_MS = 5 * 60 * 1000

/**
 * The emit-today soft lock (`cronLocks/<name>`): a cost guard, not a
 * correctness guard. Fails OPEN: a lock that cannot be read lets the run go.
 */
export async function claimSoftLock(db: Firestore, name: string, now: number): Promise<boolean> {
    const ref = db.collection("cronLocks").doc(name)
    try {
        return await db.runTransaction(async (tx) => {
            const snap = await tx.get(ref)
            const startedMs = snap.exists ? Number((snap.data() as { startedAtMs?: unknown }).startedAtMs) : 0
            if (Number.isFinite(startedMs) && startedMs && now - startedMs < LOCK_TTL_MS) return false
            tx.set(ref, { startedAtMs: now }, { merge: true })
            return true
        })
    } catch (err) {
        logger.warn(`[${name} cron] lock read failed — proceeding`, { err: err instanceof Error ? err.message : String(err) })
        return true
    }
}

/** Start times (epoch ms) of the tenant's services in the today feed (built fresh, never a guessed time). */
export async function startsFromToday(org: string, now: number): Promise<number[]> {
    const doc = await buildToday(org, new Date(now))
    return doc.services.map((s) => (s.startsAt ? Date.parse(s.startsAt) : NaN)).filter((ms) => Number.isFinite(ms))
}
