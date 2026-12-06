import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import {
    assertMonitorAccess,
    isPrivilegedMonitor,
    loadMonitorUser,
    coerceCommandAck,
    commandAckRef,
    MONITOR_BUS_MAX,
    MONITOR_BUS_MIN,
    type CommandAck,
} from "@/lib/mcp/server-monitor"
import type { BusAssignment } from "@/types/monitor"
import { manualOverrideExpiry } from "@/lib/monitor/wedge-grants-server"
import { changeBusSlot } from "@/lib/monitor/bus-assignment-server"

/** How a bus occupant is shown in a tool result: who, where the grant came from, and its window. */
export interface AssignedToEntry {
    userId: string
    userName: string
    source: "stage-map" | "manual"
    startsAt?: string
    expiresAt?: string
    /** stage-map: the plan position, for "from the map". */
    positionId?: string
}

export function assignedToEntry(a: BusAssignment): AssignedToEntry {
    return {
        userId: a.userId,
        userName: a.userName,
        source: a.source === "stage-map" ? "stage-map" : "manual",
        ...(typeof a.startsAt === "number" ? { startsAt: new Date(a.startsAt).toISOString() } : {}),
        ...(typeof a.expiresAt === "number" ? { expiresAt: new Date(a.expiresAt).toISOString() } : {}),
        ...(a.positionId ? { positionId: a.positionId } : {}),
    }
}

/**
 * Who may hand out a wedge over MCP: the sound engineer, admins and band
 * leaders (as before stage maps). Musicians get their wedge from the plan.
 */
async function assertCanAssign(db: FirebaseFirestore.Firestore, uid: string): Promise<{ ok: true } | RichErrorEnvelope> {
    const user = await loadMonitorUser(db, uid)
    if (isPrivilegedMonitor(user) || user.role === "band_leader") return { ok: true }
    return richError(
        "monitor_access_denied",
        "Only the sound engineer, an admin or a band leader can hand out a wedge. Musicians get their wedge from the final stage plan.",
        { callerRole: user.role ?? null, soundEngineer: user.soundEngineer },
        "Put the person on the stage plan at a position wired to that wedge and finalize it, or ask Drew, a band leader or an admin.",
    )
}

/**
 * Monitor Overhaul Phase 2 — MCP observability + bus-assignment tools (Lane
 * P2-B). Kept in a NEW file (not tools/monitor.ts) so the Phase-2 surface
 * lands disjoint from the bridge (P2-A) + iPad (P3-A) planes with no merge
 * contention. Server helpers live in server-monitor.ts; errors flow through
 * the canonical rich envelope ([[feedback_mcp_validation_shape]]).
 *
 *  - get_command_status (MCP-D3): reads the bridge's per-command ack doc.
 *  - assign_monitor_bus / unassign_monitor_bus (MCP-D4): write the
 *    config/monitor.busAssignments array-form the in-app BusAssignmentPanel
 *    writes — so Daniel + David can grant wedge buses via Claude (the ~5/29
 *    rollout) without opening the /monitor admin UI.
 */

const VALID_MONITOR_BUS_INDICES = Array.from(
    { length: MONITOR_BUS_MAX - MONITOR_BUS_MIN + 1 },
    (_, i) => MONITOR_BUS_MIN + i,
)

function isValidBusIndex(busIndex: unknown): busIndex is number {
    return (
        typeof busIndex === "number" &&
        Number.isInteger(busIndex) &&
        busIndex >= MONITOR_BUS_MIN &&
        busIndex <= MONITOR_BUS_MAX
    )
}

function invalidBusIndexError(busIndex: unknown): RichErrorEnvelope {
    return richError(
        "invalid_bus_index",
        `busIndex must be an integer in [${MONITOR_BUS_MIN}..${MONITOR_BUS_MAX}].`,
        {
            busIndex: typeof busIndex === "number" ? busIndex : null,
            validBusIndices: VALID_MONITOR_BUS_INDICES,
        },
        "Personal wedge monitor buses are 1-5; pass one of those.",
    )
}

// ─── get_command_status (MCP-D3) ─────────────────────────────────────────────

export interface GetCommandStatusArgs {
    /** The commandId returned by a monitor write tool (set_bus_fader, etc). */
    commandId: string
}

/**
 * Read the result of a previously-issued monitor command. The monitor write
 * tools are fire-and-forget — they return `confidence:"queued"`, not whether
 * the X32 actually applied the change. Once the bridge's query-after-command
 * confirmation (P1-A's C2) resolves, it writes an ack doc the bridge keys by
 * commandId; this tool reads it so an agent can close the loop ("did my fader
 * move land?").
 *
 * Same monitor-access gating as the other monitor READ tools (admin OR sound
 * engineer OR has-an-assigned-bus). Never throws — a malformed or absent ack
 * degrades to a clean `pending`/`unknown` result via `coerceCommandAck`.
 *
 * **Ack surface is LIVE** (the bridge ack-writer shipped in the v10.0.3 bridge
 * release; see bridge/src/ack-writer.ts). A real `applied`/`rejected`/`timeout`
 * ack normally lands within a couple of seconds of the command; until the bridge
 * reports (or if it's offline) this returns `{status:'pending', found:false}`.
 * Acks are TTL-swept after ~5 minutes, so read the status promptly.
 */
export async function getCommandStatus(
    uid: string,
    args: GetCommandStatusArgs,
): Promise<({ ok: true; commandId: string } & CommandAck) | RichErrorEnvelope> {
    try {
        if (!args?.commandId || typeof args.commandId !== "string") {
            return richError(
                "invalid_argument",
                "`commandId` must be a non-empty string.",
                { field: "commandId" },
                "Pass the commandId a monitor write tool returned (e.g. set_bus_fader).",
            )
        }
        initAdmin()
        const db = getFirestore()

        const access = await assertMonitorAccess(db, uid)
        if (!access.ok) return access

        const snap = await commandAckRef(db, args.commandId).get()
        const raw = snap.exists ? (snap.data() as Record<string, unknown>) : undefined
        // MIXER-17: like the iPad rules, a musician reads only the acks of
        // their own commands; admins and sound engineers read any.
        const visible =
            raw && (isPrivilegedMonitor(access.user) || raw.uid === uid) ? raw : undefined
        const ack = coerceCommandAck(visible)
        return { ok: true, commandId: args.commandId, ...ack }
    } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err)
        return richError(
            "internal_error",
            `get_command_status internal error: ${msg}`,
            { tool: "get_command_status" },
            "Retry; if the error persists, check the bridge connection.",
        )
    }
}

// ─── assign_monitor_bus (MCP-D4) ─────────────────────────────────────────────

export interface AssignMonitorBusArgs {
    busIndex: number
    uid: string
    /** When true, return the plan without writing config/monitor. */
    dryRun?: boolean
}

export interface AssignMonitorBusResult {
    ok: true
    busIndex: number
    uid: string
    userName: string
    /** The resulting assignment list for this bus after the (planned) write. */
    assignedTo: AssignedToEntry[]
    /** When this override stops (ISO): the end of the current or next service. */
    expiresAt: string
    /** The uid was already assigned to this bus before this call. */
    alreadyAssigned: boolean
    /** The write changed something (false ⇒ idempotent no-op). */
    changed: boolean
    /** The bus is in config.monitorBuses (a configured monitor bus). */
    configuredBus: boolean
    dryRun: boolean
    committed: boolean
    /** Present when the bus is valid (1-5) but not in config.monitorBuses. */
    warning?: string
}

/**
 * Assign a user to a personal wedge monitor bus — writes
 * `config/monitor.busAssignments` in the array form the in-app
 * BusAssignmentPanel uses (co-ownership supported: a bus may hold several
 * users). Sound engineer, admins and band leaders (an override; musicians get wedges from the plan); the entry is `source: "manual"` with an `expiresAt` at the end of the current or next service.
 * Validates the bus is 1-5 and the uid is a real user (admin-SDK
 * `users/{uid}` lookup; the assignee's `displayName` is denormalized into the
 * assignment, matching the UI). Idempotent: re-assigning an already-assigned
 * user is a no-op (`changed:false`) except to refresh a changed displayName.
 *
 * `dryRun:true` returns the full plan without writing
 * ([[feedback_dryrun_is_observability]]). It defaults to FALSE (commit) —
 * unlike assign_musician, a bus assignment fires NO email/SMS/push cascade and
 * is trivially reversible via unassign_monitor_bus, so the rollout ergonomic
 * ("assign David to bus 4") shouldn't require a second forcing call. The
 * config-write itself only touches the one bus's slot (FieldPath update), so it
 * can't clobber a concurrent edit to another bus.
 */
export async function assignMonitorBus(
    callerUid: string,
    args: AssignMonitorBusArgs,
): Promise<AssignMonitorBusResult | RichErrorEnvelope> {
    try {
        if (!isValidBusIndex(args?.busIndex)) {
            return invalidBusIndexError(args?.busIndex)
        }
        if (!args?.uid || typeof args.uid !== "string") {
            return richError(
                "invalid_argument",
                "`uid` must be a non-empty string.",
                { field: "uid" },
                "Discover candidate uids via list_musicians.",
            )
        }
        initAdmin()
        const db = getFirestore()

        // Multi-tenant P2: bus assignment is a mixer decision — bridge tenant (crc).
        // The sound engineer, admins and band leaders.
        const gate = await assertCanAssign(db, callerUid)
        if (!gate.ok) return gate

        // Validate the assignee is a real user (admin-SDK lookup) + resolve the
        // denormalized display name the UI/iPad consumers read off the bus.
        const userSnap = await db.collection("users").doc(args.uid).get()
        if (!userSnap.exists) {
            return richError(
                "user_not_found",
                `User '${args.uid}' was not found.`,
                { uid: args.uid },
                "Verify the uid via list_musicians; only existing users can be assigned a bus.",
            )
        }
        const userData = userSnap.data() ?? {}
        const userName =
            typeof userData.displayName === "string" &&
            userData.displayName.trim()
                ? userData.displayName
                : "Unknown"

        const expiresAt = await manualOverrideExpiry(Date.now())
        const entry: BusAssignment = { userId: args.uid, userName, source: "manual", expiresAt }
        const dryRun = args.dryRun === true
        // One transaction: read the slot, change it, write only that bus.
        const { config, mutation } = await changeBusSlot(db, args.busIndex, { kind: "add", entry }, { dryRun })
        if (!config) {
            return richError(
                "monitor_unconfigured",
                "Monitor system is not configured for this deployment.",
                undefined,
                "Ask an admin to provision config/monitor before assigning buses.",
            )
        }
        const configuredBuses = Array.isArray(config.monitorBuses)
            ? config.monitorBuses
            : []
        const configuredBus = configuredBuses.includes(args.busIndex)
        const warning = configuredBus
            ? undefined
            : `Bus ${args.busIndex} is valid (1-5) but is not in config.monitorBuses${
                  configuredBuses.length ? ` [${configuredBuses.join(", ")}]` : ""
              }; the assignment was still recorded. Add it to monitorBuses if it should appear as a configured bus.`

        const base = {
            ok: true as const,
            busIndex: args.busIndex,
            uid: args.uid,
            userName,
            assignedTo: mutation.next.map(assignedToEntry),
            expiresAt: new Date(expiresAt).toISOString(),
            alreadyAssigned: mutation.matched,
            changed: mutation.changed,
            configuredBus,
            ...(warning ? { warning } : {}),
        }

        if (dryRun) {
            return { ...base, dryRun: true, committed: false }
        }
        return { ...base, dryRun: false, committed: true }
    } catch (err: unknown) {
        return internalError("assign_monitor_bus", err)
    }
}

// ─── unassign_monitor_bus (MCP-D4) ───────────────────────────────────────────

export interface UnassignMonitorBusArgs {
    busIndex: number
    uid: string
    /** When true, return the plan without writing config/monitor. */
    dryRun?: boolean
}

export interface UnassignMonitorBusResult {
    ok: true
    busIndex: number
    uid: string
    /** The resulting assignment list for this bus after the (planned) write. */
    assignedTo: AssignedToEntry[]
    /** The uid was assigned to this bus before this call. */
    previouslyAssigned: boolean
    /** Present when a removed entry came from the stage plan: it comes back at the next wedge sync unless the plan changes. */
    warning?: string
    /** The write changed something (false ⇒ idempotent no-op). */
    changed: boolean
    dryRun: boolean
    committed: boolean
}

/**
 * Remove a user from a personal wedge monitor bus. Sound engineer, admins and band leaders. The
 * assignee is NOT existence-checked (so you can clean up an orphaned
 * assignment for a deleted user). Idempotent: removing a uid that isn't
 * assigned is a safe no-op (`changed:false`). `dryRun:true` previews without
 * writing; defaults to FALSE (commit) — symmetric with assign_monitor_bus.
 * Writes only the one bus's slot (FieldPath), clearing it to `null` when the
 * last user is removed (mirrors BusAssignmentPanel).
 */
export async function unassignMonitorBus(
    callerUid: string,
    args: UnassignMonitorBusArgs,
): Promise<UnassignMonitorBusResult | RichErrorEnvelope> {
    try {
        if (!isValidBusIndex(args?.busIndex)) {
            return invalidBusIndexError(args?.busIndex)
        }
        if (!args?.uid || typeof args.uid !== "string") {
            return richError(
                "invalid_argument",
                "`uid` must be a non-empty string.",
                { field: "uid" },
                "Pass the uid currently assigned to this bus (see list_monitor_buses).",
            )
        }
        initAdmin()
        const db = getFirestore()

        const gate = await assertCanAssign(db, callerUid)
        if (!gate.ok) return gate

        const dryRun = args.dryRun === true
        // One transaction: read the slot, change it, write only that bus.
        const { config, before, mutation } = await changeBusSlot(db, args.busIndex, { kind: "remove", uid: args.uid }, { dryRun })
        if (!config) {
            return richError(
                "monitor_unconfigured",
                "Monitor system is not configured for this deployment.",
                undefined,
                "Ask an admin to provision config/monitor before changing assignments.",
            )
        }
        const fromMap = before.some((a) => a.userId === args.uid && a.source === "stage-map")

        const base = {
            ok: true as const,
            busIndex: args.busIndex,
            uid: args.uid,
            assignedTo: mutation.next.map(assignedToEntry),
            previouslyAssigned: mutation.matched,
            changed: mutation.changed,
            ...(fromMap
                ? { warning: "This person has the wedge from the final stage plan; the next wedge sync (within 15 minutes) gives it back unless the plan changes." }
                : {}),
        }

        if (dryRun) {
            return { ...base, dryRun: true, committed: false }
        }
        return { ...base, dryRun: false, committed: true }
    } catch (err: unknown) {
        return internalError("unassign_monitor_bus", err)
    }
}

// ─── error helpers ────────────────────────────────────────────

function internalError(tool: string, err: unknown): RichErrorEnvelope {
    const msg = err instanceof Error ? err.message : String(err)
    return richError(
        "internal_error",
        `${tool} internal error: ${msg}`,
        { tool },
        "Retry; if the error persists, check config/monitor.",
    )
}
