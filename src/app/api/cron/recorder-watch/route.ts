import { timingSafeEqual } from "crypto"

import { NextRequest, NextResponse } from "next/server"

import { env } from "@/env.mjs"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { httpError } from "@/lib/http/error-envelope"
import { logger } from "@/lib/logger"
import { tenantsWithFeature } from "@/lib/org/features"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { sweepAbandonedUploads } from "@/lib/service-recordings/sweep"
import { retryReleasedOrphans } from "@/lib/service-recordings/release"
import { claimSoftLock, startsFromToday } from "@/lib/service-recordings/watch-cron"
import { runRecorderWatch } from "@/lib/service-recordings/watch"

export const dynamic = "force-dynamic"
export const maxDuration = 60

function safeCompare(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

/**
 * GET /api/cron/recorder-watch: every 15 minutes (vercel.json).
 *
 * Sets or clears each active recorder's `alert` (stale heartbeat or failed
 * self-check, only when one of its tenants has an event starting within 90
 * minutes, from the today feed), marks uncollected requests and actions
 * expired, and once a day sweeps abandoned uploads for real and retries the
 * public copies released services still have waiting to be deleted (at most
 * 10 services). Tenants with
 * `serviceRecordings` off are left out. A soft lock (`cronLocks/recorder-watch`,
 * 5 minutes, fail-open) keeps a double fire from doing the work twice; the work
 * is idempotent anyway (see watch.ts).
 *
 * Auth: `Authorization: Bearer ${CRON_SECRET}`, as every cron here.
 */
export async function GET(req: NextRequest) {
    const authHeader = req.headers.get("authorization")
    const cronSecret = env.CRON_SECRET
    if (!cronSecret || !authHeader || !safeCompare(authHeader, `Bearer ${cronSecret}`)) {
        return httpError(
            401,
            "unauthenticated",
            "Cron route requires Vercel CRON_SECRET bearer auth.",
            {},
            "This endpoint is invoked by Vercel cron; manual probes will always 401.",
        )
    }

    try {
        initAdmin()
        const db = getFirestore()
        const now = Date.now()
        if (!(await claimSoftLock(db, "recorder-watch", now))) {
            logger.info("[recorder-watch cron] a run is already in flight — skipping")
            return NextResponse.json({ ok: true, skipped: "already_running" })
        }
        const tenantsOn = await tenantsWithFeature(FEATURE)
        const report = await runRecorderWatch({
            db,
            now,
            tenantsOn,
            startsFor: (org) => startsFromToday(org, now),
            sweep: () => sweepAbandonedUploads({ dryRun: false, db }),
            orphans: (tenants) => retryReleasedOrphans(db, tenants),
        })
        if (report.alertsSet.length) logger.warn("[recorder-watch cron] recorder alerts set", { recorders: report.alertsSet })
        return NextResponse.json({ ok: true, tenants: tenantsOn, ...report })
    } catch (err) {
        logger.error("[recorder-watch cron] failed", err)
        return httpError(500, "recorder_watch_failed", err instanceof Error ? err.message : String(err), {}, "Check Firestore connectivity; the next run retries.")
    }
}
