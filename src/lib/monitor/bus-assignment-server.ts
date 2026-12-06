import "server-only"

import { FieldPath } from "firebase-admin/firestore"
import type { BusAssignment, MonitorConfig } from "@/types/monitor"
import { bridgeConfigOrg, MIXER_ORG_ID } from "@/lib/org/mixer"
import { computeBusAssignmentAdd, computeBusAssignmentRemove, type BusAssignmentMutation } from "@/lib/mcp/server-monitor"

/**
 * Hand assignment of one wedge bus (Drew's override), the one server writer for
 * the MCP tools and the /monitor panel. It reads `config/monitor` and updates
 * only that bus's slot in a single transaction, so two people changing the same
 * bus at once cannot lose a change, and another bus is never touched.
 */

type DB = FirebaseFirestore.Firestore

export type SlotOp = { kind: "add"; entry: BusAssignment } | { kind: "remove"; uid: string }

export interface SlotChange {
    /** null when config/monitor is missing or belongs to another tenant (nothing written). */
    config: MonitorConfig | null
    before: BusAssignment[]
    mutation: BusAssignmentMutation
    committed: boolean
}

function slotList(raw: unknown): BusAssignment[] {
    if (!raw) return []
    return (Array.isArray(raw) ? raw : [raw]).filter((a): a is BusAssignment => !!a && typeof (a as BusAssignment).userId === "string")
}

export async function changeBusSlot(db: DB, busIndex: number, op: SlotOp, opts: { dryRun?: boolean } = {}): Promise<SlotChange> {
    const ref = db.collection("config").doc("monitor")
    const key = String(busIndex)
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const data = snap.exists ? (snap.data() as Record<string, unknown>) : null
        const empty: BusAssignmentMutation = { next: [], changed: false, matched: false }
        if (!data || bridgeConfigOrg(data) !== MIXER_ORG_ID) return { config: null, before: [], mutation: empty, committed: false }
        const config = data as unknown as MonitorConfig
        const raw = config.busAssignments?.[key]
        const mutation = op.kind === "add" ? computeBusAssignmentAdd(raw, op.entry) : computeBusAssignmentRemove(raw, op.uid)
        const write = !opts.dryRun && mutation.changed
        if (write) {
            // Not a setlist write (the guard does not flag it): config/monitor, one bus slot (hand assignment)
            tx.update(ref, new FieldPath("busAssignments", key), mutation.next.length ? mutation.next : null)
        }
        return { config, before: slotList(raw), mutation, committed: write }
    })
}
