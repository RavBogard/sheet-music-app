import { computeStateAgeSeconds, loadMonitorConfig } from "@/lib/mcp/server-monitor"
import { deskSyncStatus, type DeskSyncStatus } from "./desk-sync-status"

/**
 * The desk-sync status of a given service's plan, for the plan page's sound
 * view (read on the server; the plan page is open to every member, the
 * `monitor-live/*` documents are not). Null when there is no desk plan for that
 * service, so the page says nothing rather than something about another week.
 */

type DB = FirebaseFirestore.Firestore

export interface DeskSyncSummary {
    status: DeskSyncStatus
    /** When the bridge last reported (epoch ms), for "checked 9:42". */
    at: number | null
}

export async function deskSyncSummaryFor(db: DB, setlistId: string, now: number): Promise<DeskSyncSummary | null> {
    const [planSnap, syncSnap, config] = await Promise.all([
        db.doc("monitor-live/desk-plan").get(),
        db.doc("monitor-live/desk-sync").get(),
        loadMonitorConfig(db),
    ])
    const plan = planSnap.exists ? (planSnap.data() as Record<string, unknown>) : null
    if (!plan || plan.setlistId !== setlistId) return null
    const sync = syncSnap.exists ? (syncSnap.data() as Record<string, unknown>) : null
    const bridge = config?.bridge
    const status = deskSyncStatus(
        plan,
        sync,
        { lastSeenAgeS: computeStateAgeSeconds(bridge?.lastSeen, now), socketAlive: typeof bridge?.socketAlive === "boolean" ? bridge.socketAlive : null },
        now,
    )
    return { status, at: typeof sync?.at === "number" ? sync.at : null }
}
