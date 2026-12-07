import { deriveWedgeGrants, type NoAccountPerson } from "@/lib/monitor/wedge-grants"
import { deskSyncSummaryFor, type DeskSyncSummary } from "@/lib/monitor/desk-sync-summary"
import { mixerOn, MIXER_ORG_ID } from "@/lib/org/mixer"
import type { OrgId } from "@/lib/org/types"
import type { StagePlan, StageRoom } from "@/types/stage"
import * as store from "./store"

/**
 * What the plan page's sound view adds for a console-linked CRC room: who at a
 * wedge has not signed in (so cannot control it), and the desk-sync status. A
 * failure to read either leaves it out; the page never depends on it.
 */

type DB = FirebaseFirestore.Firestore

export interface SoundExtras {
    /** Position ids with a named person who has no app account, at a wedge on a personal mix. */
    unsigned: Array<Pick<NoAccountPerson, "positionId" | "name" | "bus">>
    desk: DeskSyncSummary | null
}

export async function loadSoundExtras(db: DB, org: OrgId, plan: StagePlan, room: StageRoom): Promise<SoundExtras | null> {
    if (org !== MIXER_ORG_ID || !room.consoleLinked) return null
    try {
        if (!(await mixerOn(org))) return null
        const { noAccount } = deriveWedgeGrants(
            room,
            { setlistId: plan.setlistId, revision: plan.revision ?? 0, finalSnapshot: store.planSnapshot(plan) },
            { startsAt: 0, expiresAt: Number.MAX_SAFE_INTEGER },
        )
        const desk = plan.status === "final" || plan.finalSnapshot ? await deskSyncSummaryFor(db, plan.setlistId, Date.now()).catch(() => null) : null
        return { unsigned: noAccount.map((n) => ({ positionId: n.positionId, name: n.name, bus: n.bus })), desk }
    } catch {
        return null
    }
}
