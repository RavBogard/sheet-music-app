import "server-only"

import type { BusAssignment } from "@/types/monitor"
import type { StagePlanSnapshot, StageRoom } from "@/types/stage"
import { MIXER_ORG_ID } from "@/lib/org/features-client"
import { logger } from "@/lib/logger"
import * as store from "@/lib/stage/store"
import { buildServiceSnapshot, mirrorCoversService, type MirrorState } from "./service-snapshot"
import type { TimedService } from "./service-start"
import { coerceUsualMix, mergeUsualMix, toUsualMix, usualMixPath } from "./usual-mix"
import { deriveWedgeGrants } from "./wedge-grants"

/**
 * Saving the usual mix after each service (owner's decision, 2026-12-06:
 * automatic, last five kept, undo restores the previous one). Called by the
 * hourly `service-mix-snapshot` cron for each service that has ended.
 *
 * For each wedge bus the service's final plan granted to exactly ONE person
 * (console-linked CRC room only), the end-of-service mix from the mirror is
 * turned into relative form and merged into that person's usual mix. Shared
 * wedges are not saved. Unread sends (W9) are skipped, never saved as zero.
 * A dead desk (bridge without a desk for the service, or every send on the bus
 * down or off) saves nothing. Each service is saved once per person (`savedServices`), however often the
 * cron runs, and an undo is not overwritten by a later run for the same service.
 */

type DB = FirebaseFirestore.Firestore

export interface ServiceStageMap {
    room: StageRoom
    snapshot: StagePlanSnapshot
    /** bus -> stage-map occupants for this service. */
    grants: Map<number, BusAssignment[]>
}

/** The service's final plan on a console-linked CRC room, with its grants (window irrelevant here), or null. */
export async function stageMapForService(db: DB, setlistId: string): Promise<ServiceStageMap | null> {
    const plan = await store.getPlan(db, MIXER_ORG_ID, setlistId)
    if (!plan || !(plan.status === "final" || plan.finalSnapshot)) return null
    const room = await store.getRoom(db, MIXER_ORG_ID, plan.roomId)
    if (!room?.consoleLinked) return null
    const snapshot = plan.finalSnapshot ?? store.planSnapshot(plan)
    const { grants } = deriveWedgeGrants(room, { setlistId, revision: plan.revision ?? 0, finalSnapshot: snapshot }, { startsAt: 0, expiresAt: Number.MAX_SAFE_INTEGER })
    return { room, snapshot, grants }
}

export interface UsualMixSaveReport {
    saved: Array<{ uid: string; bus: number }>
    skipped: Array<{ bus: number; reason: "shared_wedge" | "no_mix_on_mirror" | "nothing_usable" | "already_saved" | "desk_not_connected" | "all_sends_down" }>
}

export async function saveUsualMixesForService(
    db: DB,
    service: TimedService,
    map: ServiceStageMap,
    state: MirrorState & { unconfirmed?: unknown; x32Connected?: unknown },
    mirrorMs: number,
    now: number,
): Promise<UsualMixSaveReport> {
    const report: UsualMixSaveReport = { saved: [], skipped: [] }
    // A dead desk is not a mix: the bridge had no desk for the service, so the
    // mirror holds stale or empty levels. Save nothing rather than overwrite.
    if (!mirrorCoversService(mirrorMs, service.startMs) || state.x32Connected === false) {
        for (const bus of [...map.grants.keys()].sort((a, b) => a - b)) report.skipped.push({ bus, reason: "desk_not_connected" })
        return report
    }
    const unconfirmed = Array.isArray(state.unconfirmed) ? state.unconfirmed.filter((k): k is string => typeof k === "string") : []
    for (const [bus, occupants] of [...map.grants.entries()].sort((a, b) => a[0] - b[0])) {
        if (occupants.length !== 1) {
            report.skipped.push({ bus, reason: "shared_wedge" })
            continue
        }
        const uid = occupants[0].userId
        const snap = buildServiceSnapshot(bus, state, mirrorMs)
        if (!snap) {
            report.skipped.push({ bus, reason: "no_mix_on_mirror" })
            continue
        }
        // Every send down or off reads as a desk that was off or reset, not a choice.
        if (snap.sends.length === 0 || snap.sends.every((x) => !x.on || x.level <= 0)) {
            report.skipped.push({ bus, reason: "all_sends_down" })
            continue
        }
        const part = toUsualMix(snap.sends, map.room, map.snapshot, bus, uid, unconfirmed)
        if (!part) {
            report.skipped.push({ bus, reason: "nothing_usable" })
            continue
        }
        const ref = db.doc(usualMixPath(uid))
        const wrote = await db.runTransaction(async (tx) => {
            const cur = await tx.get(ref)
            const prev = cur.exists ? coerceUsualMix(uid, cur.data()) : null
            if (prev?.savedServices?.includes(service.key)) return false
            const next = mergeUsualMix(prev, uid, part, { setlistId: service.setlistId, bus }, now, service.key)
            // Not a setlist write (the guard does not flag it): monitor-live/usual/people/{uid} (a person's usual wedge mix)
            tx.set(ref, next)
            return true
        })
        if (wrote) report.saved.push({ uid, bus })
        else report.skipped.push({ bus, reason: "already_saved" })
    }
    if (report.saved.length) logger.info("[usual-mix] saved %d usual mix(es) for %s", report.saved.length, service.key)
    return report
}
