import { NextResponse } from "next/server"
import { timingSafeEqual } from "crypto"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { captureException } from "@/lib/error-reporting"
import { env } from "@/env.mjs"
import { mixerOn, MIXER_ORG_ID } from "@/lib/org/mixer"
import { reconcileWedgeGrants } from "@/lib/monitor/wedge-grants-server"

/**
 * GET /api/cron/wedge-sync — wedge control from the stage plan, self-healing
 * (DESIGN-MONITORS.md 3.3).
 *
 * Rebuilds the `source: 'stage-map'` grants in `config/monitor.busAssignments`
 * from CRC's final stage plans, drops expired grants, and republishes
 * `monitor-live/desk-plan`. A finalize already does this at once; this run opens
 * windows on time (06:00 on the service day), closes expired ones, and repairs a
 * finalize whose reconcile failed. Idempotent: with nothing changed it writes
 * nothing.
 *
 * ## Schedule (vercel.json)
 *
 *   `*\/15 * * * *`   every 15 minutes
 *
 * CRC only (the monitor is CRC's and behind its `mixer` flag), and only plans
 * whose room is `consoleLinked`. Protected by the CRON_SECRET bearer token, like
 * every other cron here.
 */

function safeCompare(a: string, b: string): boolean {
    if (a.length !== b.length) return false
    return timingSafeEqual(Buffer.from(a), Buffer.from(b))
}

export const dynamic = "force-dynamic"
export const maxDuration = 60

export async function GET(req: Request) {
    const authHeader = req.headers.get("authorization")
    const cronSecret = env.CRON_SECRET
    if (!cronSecret || !authHeader || !safeCompare(authHeader, `Bearer ${cronSecret}`)) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    try {
        if (!initAdmin()) {
            return NextResponse.json({ error: "Server not ready" }, { status: 500 })
        }
        if (!(await mixerOn(MIXER_ORG_ID))) {
            return NextResponse.json({ success: true, skipped: "feature_off" })
        }
        const db = getFirestore()
        const report = await reconcileWedgeGrants(db, Date.now(), { mixerEnabled: async () => true })
        if (report.skipped) return NextResponse.json({ success: true, skipped: report.skipped })
        logger.info(
            "[Cron/WedgeSync] services=%d granted=%d changedBuses=%d expired=%d notYetOpen=%d overridden=%d stampedLegacy=%d deskPlan=%s",
            report.services.length,
            report.granted,
            report.changedBuses.length,
            report.expiredDropped,
            report.notYetOpen,
            report.overriddenBuses.length,
            report.stampedLegacy.length,
            report.deskPlan ? `${report.deskPlan.generation}${report.deskPlan.changed ? " (new)" : ""}` : "none",
        )
        return NextResponse.json({
            success: true,
            services: report.services.map((s) => ({ setlistId: s.setlistId, planRevision: s.planRevision, buses: s.buses.map((b) => b.bus) })),
            granted: report.granted,
            changedBuses: report.changedBuses,
            expiredDropped: report.expiredDropped,
            notYetOpen: report.notYetOpen,
            overriddenBuses: report.overriddenBuses,
            stampedLegacy: report.stampedLegacy.length,
            deskPlan: report.deskPlan,
        })
    } catch (error) {
        logger.error("[Cron/WedgeSync] Failed:", error)
        captureException(error, { source: "cron", location: "wedge-sync" })
        return NextResponse.json({ error: "Internal server error" }, { status: 500 })
    }
}
