import "server-only"

import type { BusAssignment } from "@/types/monitor"
import { richError } from "@/lib/mcp/error-envelopes"
import { isPrivilegedMonitor, loadMonitorUser } from "@/lib/mcp/server-monitor"
import { assignedToEntry } from "@/lib/mcp/tools/monitor-observability"
import { changeBusSlot } from "./bus-assignment-server"
import { manualOverrideExpiry } from "./wedge-grants-server"

type DB = FirebaseFirestore.Firestore

export interface HandAssignArgs {
    busIndex: number
    uid: string
    action: "add" | "remove"
}

/**
 * The /monitor panel's hand assignment (sound engineer or admin). Adds or
 * removes one person on one bus through `changeBusSlot` (a transaction on that
 * slot only); an added entry is `source: "manual"` with the override expiry.
 */
export async function handAssignBus(db: DB, callerUid: string, args: HandAssignArgs) {
    const caller = await loadMonitorUser(db, callerUid)
    if (!isPrivilegedMonitor(caller)) {
        return richError("monitor_access_denied", "Only the sound engineer or an admin can change bus assignments here.", undefined)
    }
    let change
    if (args.action === "add") {
        const userSnap = await db.collection("users").doc(args.uid).get()
        if (!userSnap.exists) return richError("invalid_argument", `User '${args.uid}' was not found.`, { uid: args.uid })
        const name = userSnap.data()?.displayName
        const entry: BusAssignment = {
            userId: args.uid,
            userName: typeof name === "string" && name.trim() ? name : "Unknown",
            source: "manual",
            expiresAt: await manualOverrideExpiry(Date.now()),
        }
        change = await changeBusSlot(db, args.busIndex, { kind: "add", entry })
    } else {
        change = await changeBusSlot(db, args.busIndex, { kind: "remove", uid: args.uid })
    }
    if (!change.config) return richError("monitor_unconfigured", "Monitor system is not configured for this deployment.", undefined)
    return {
        ok: true as const,
        busIndex: args.busIndex,
        assignedTo: change.mutation.next.map(assignedToEntry),
        changed: change.mutation.changed,
    }
}
