import type {
    BusAssignment,
    MixerSnapshot,
    MonitorConfig,
} from "@/types/monitor"
import {
    richError,
    type RichErrorEnvelope,
} from "@/lib/mcp/error-envelopes"
import { getTenantAccess } from "@/lib/org/access"
import type { OrgId } from "@/lib/org/types"
import { bridgeConfigOrg, MIXER_ORG_ID } from "@/lib/org/mixer"
import { activeOccupants } from "@/lib/monitor/bus-index"

/**
 * Admin-SDK helpers shared by the MCP monitor tools.
 *
 * Mirrors the iPad client's transport model (see `firestore-monitor-client.ts`):
 *  - Reads come from `config/monitor` (assignments, bridge status) and
 *    `monitor-live/state` (the live mixer snapshot the bridge writes).
 *  - Writes are command docs appended to `monitor-live/commands/pending`; the
 *    bridge consumes and deletes them. The wire schema (and rule-enforced
 *    allow-list) lives in `src/types/monitor.ts :: ClientMessage`.
 *
 * Access model mirrors `useMonitorAccess`:
 *   hasAccess = isAdmin || soundEngineer flag || has at least one assigned bus.
 * Matrix outputs and writes that touch buses you don't own require admin OR
 * the soundEngineer flag — "FOH territory" for ride-faders during a service.
 */

type DB = FirebaseFirestore.Firestore

export interface MonitorUser {
    role: string | undefined
    soundEngineer: boolean
}

/**
 * Multi-tenant P2: the mixer belongs to the bridge tenant (CRC's X32), so the
 * caller's mixer rights are read from their membership THERE — never from the
 * MCP token's tenant. Multi-tenant phase 6: the mixer is CRC-only behind its
 * flag, so the MCP mixer tools now also refuse any caller whose TOKEN is not
 * crc's (tenant-tools.ts withFeatureGates); `config/monitor.orgId` (absent =
 * crc) must name this tenant too (loadMonitorConfig).
 */
export const BRIDGE_ORG: OrgId = MIXER_ORG_ID

export async function loadMonitorUser(db: DB, uid: string): Promise<MonitorUser> {
    const access = await getTenantAccess(uid, BRIDGE_ORG, { db })
    return {
        role: access.effectiveRole ?? undefined,
        soundEngineer: access.soundEngineer === true,
    }
}

/**
 * CRC's `config/monitor`, or null when absent or when it names a different
 * tenant than the bridge tenant (multi-tenant phase 6: the bridge config's
 * `orgId` must match; absent is crc).
 */
export async function loadMonitorConfig(db: DB): Promise<MonitorConfig | null> {
    const snap = await db.collection("config").doc("monitor").get()
    if (!snap.exists) return null
    const data = snap.data()
    if (bridgeConfigOrg(data) !== BRIDGE_ORG) return null
    return data as MonitorConfig
}

export interface MixerStateMeta {
    /** The mixer snapshot, or null when the bridge has never written state. */
    snapshot: MixerSnapshot | null
    /**
     * The freshness timestamp off the state doc (FirestoreDate-ish, or epoch
     * millis when the bridge published `deskSilentMs`), or null. This is the
     * desk's last real answer, not the bridge's last write.
     */
    updatedAt: unknown
}

/**
 * Load `monitor-live/state` returning BOTH the typed snapshot and the doc's
 * raw `updatedAt`. Single Firestore read; `loadMixerState` delegates here so
 * its existing callers' contract is unchanged. Cast mirrors the iPad client
 * (`firestore-monitor-client.ts`), which also reads `updatedAt` off the side.
 */
export async function loadMixerStateMeta(db: DB): Promise<MixerStateMeta> {
    const snap = await db.collection("monitor-live").doc("state").get()
    if (!snap.exists) return { snapshot: null, updatedAt: null }
    const data = snap.data() as MixerSnapshot & { updatedAt?: unknown; deskSilentMs?: unknown }
    // Judge freshness by when the desk last answered, not when the bridge last
    // wrote (see effectiveStateTime); identical to updatedAt on an older bridge.
    return { snapshot: data, updatedAt: effectiveStateTime(data.updatedAt ?? null, data.deskSilentMs) }
}

export async function loadMixerState(db: DB): Promise<MixerSnapshot | null> {
    return (await loadMixerStateMeta(db)).snapshot
}

/**
 * Staleness threshold for the live mixer snapshot (`monitor-live/state`).
 *
 * Why 90s: the bridge's `config/monitor` heartbeat advances every ~60s, but
 * `monitor-live/state` (the fader/mute values get_mix/list_monitor_buses
 * surface) is refreshed only on live X32 OSC echoes. After the v10.0.0 / BR-02
 * change removed the idle false-disconnect resync — the only thing that
 * periodically rewrote state on an idle desk — an idle desk's state stops
 * advancing while the heartbeat stays green ("green health + dead writes",
 * coder-2 F-1 FINDINGS). 90s leaves a comfortable margin over the 60s
 * heartbeat so a desk that IS refreshing state never reads stale; once a
 * bridge-side mixer-state heartbeat ships it will refresh well inside 90s.
 * Until then an idle desk reads stale — which is CORRECT and honest. Callers
 * also get the raw `stateAgeSeconds` to apply their own judgment.
 */
export const STALE_STATE_THRESHOLD_SECONDS = 90

/**
 * Coerce a FirestoreDate-ish value (admin Timestamp | Date | ISO string |
 * epoch millis | raw `{seconds, nanoseconds}`) to epoch millis; null when
 * absent or uncoercible.
 */
function firestoreDateToMillis(v: unknown): number | null {
    if (v == null) return null
    if (typeof v === "number") return Number.isFinite(v) ? v : null
    if (typeof v === "string") {
        const ms = Date.parse(v)
        return Number.isNaN(ms) ? null : ms
    }
    if (typeof v === "object") {
        const o = v as {
            toMillis?: () => number
            toDate?: () => Date
            seconds?: number
            nanoseconds?: number
        }
        if (typeof o.toMillis === "function") {
            try {
                return o.toMillis()
            } catch {
                return null
            }
        }
        if (typeof o.toDate === "function") {
            try {
                return o.toDate().getTime()
            } catch {
                return null
            }
        }
        if (typeof o.seconds === "number") {
            const nanos = typeof o.nanoseconds === "number" ? o.nanoseconds : 0
            return o.seconds * 1000 + Math.floor(nanos / 1e6)
        }
    }
    return null
}

/**
 * The moment the DESK last answered, as consumers should judge freshness.
 *
 * `updatedAt` is when the bridge last wrote the doc; the bridge re-writes its
 * cached snapshot every ~10s even when the desk is silent, so on its own it can
 * never age. Newer bridges also publish `deskSilentMs` (how long the desk had
 * been silent at write time, on the bridge's own clock). `updatedAt - deskSilentMs`
 * is then the last real desk contact, with no cross-machine clock agreement
 * needed. A bridge that does not publish the field (or publishes junk) yields
 * `updatedAt` unchanged, i.e. exactly the old behaviour. Pure.
 */
export function effectiveStateTime(updatedAt: unknown, deskSilentMs: unknown): unknown {
    if (typeof deskSilentMs !== "number" || !Number.isFinite(deskSilentMs) || deskSilentMs < 0) {
        return updatedAt
    }
    const ms = firestoreDateToMillis(updatedAt)
    return ms == null ? updatedAt : ms - deskSilentMs
}

/**
 * Age of the live mixer snapshot in whole seconds = (now − state.updatedAt).
 * Returns null when `updatedAt` is missing or uncoercible — the caller treats
 * null as stale (no timestamp ⇒ freshness can't be proven). `now` is
 * injectable for deterministic tests. Pure.
 */
export function computeStateAgeSeconds(
    updatedAt: unknown,
    now: number = Date.now(),
): number | null {
    const ms = firestoreDateToMillis(updatedAt)
    if (ms == null) return null
    return Math.round((now - ms) / 1000)
}

/** A snapshot with no timestamp, or older than the threshold, is stale. */
export function isStateStale(ageSeconds: number | null): boolean {
    return ageSeconds == null || ageSeconds > STALE_STATE_THRESHOLD_SECONDS
}

/**
 * Bus indices the user owns at `now`. `busAssignments` is keyed by bus index
 * (as stringified number) and each value is one or more BusAssignment objects.
 * A user may own multiple buses; a bus may be co-owned by multiple users.
 * Only entries whose window covers `now` count (`activeOccupants`): a stage-map
 * grant before 06:00 on the service day, or after it expired, owns nothing.
 */
export function getOwnedBuses(config: MonitorConfig, uid: string, now: number = Date.now()): number[] {
    const out: number[] = []
    const assignments = config.busAssignments || {}
    for (const [key, val] of Object.entries(assignments)) {
        if (!val) continue
        if (activeOccupants(val, now).some((a) => a.userId === uid)) {
            const idx = Number(key)
            if (!Number.isNaN(idx)) out.push(idx)
        }
    }
    return out.sort((a, b) => a - b)
}

/**
 * Authoritative set of bus indices a caller may target, DECOUPLED from the
 * (corruptible) live snapshot. Union of:
 *   - configured monitor buses (`config.monitorBuses`),
 *   - buses the caller owns (`getOwnedBuses` — passed in by the caller),
 *   - buses currently present in the live snapshot (additive evidence only).
 *
 * The live snapshot is NEVER the sole gate. Under bridge bug R3 the dot-path
 * delta writer corrupts `buses` ARRAY→MAP and drops owned/configured buses, so
 * gating writes/reads on it falsely refused `invalid_bus_index` for a bus the
 * caller genuinely owns and the command queue can still reach (DEFECT-REGISTER
 * C-5 / MCP-D2; caught live by the P0-B2 probe). Validate against THIS set
 * instead; demote live-snapshot absence to a soft warning. Sorted, unique, pure.
 */
export function validBusIndicesFor(
    config: MonitorConfig,
    ownedBuses: number[],
    liveBusIndices: number[] = [],
): number[] {
    const set = new Set<number>()
    const configured = Array.isArray(config.monitorBuses)
        ? config.monitorBuses
        : []
    for (const b of configured) if (typeof b === "number") set.add(b)
    for (const b of ownedBuses) set.add(b)
    for (const b of liveBusIndices) set.add(b)
    return [...set].sort((a, b) => a - b)
}

/**
 * Server `/monitor` page access gate — the SOLE predicate for whether a user
 * may load the mixer UI. Mirrors the client `useMonitorAccess` hook exactly by
 * reusing `getOwnedBuses` for the has-a-bus check, so the server gate and the
 * client hook (and the perform-toolbar QuickMonitorPanel that uses it) cannot
 * drift. Access = admin OR sound engineer OR owns >= 1 assigned bus.
 *
 * `busAssignments` is keyed by bus-index string, NOT by uid — a prior version
 * indexed it by uid (`busAssignments[uid]`) which never matched, denying every
 * non-privileged musician access to their own wedge bus (AUDIT-consumers C-1).
 */
export function hasMonitorPageAccess(
    privileged: { isAdmin: boolean; isSoundEngineer: boolean },
    config: MonitorConfig | null,
    uid: string,
    now: number = Date.now(),
): boolean {
    if (privileged.isAdmin || privileged.isSoundEngineer) return true
    if (!config) return false
    return getOwnedBuses(config, uid, now).length > 0
}

export type AccessOk = {
    ok: true
    user: MonitorUser
    ownedBuses: number[]
    config: MonitorConfig
}

/** Any-access gate (admin OR soundEngineer OR has-bus). REG-001b (cycle-2):
 * refusals return the canonical rich envelope so each MCP monitor tool can
 * pass the result straight through `jsonResult` without a prose-lift. */
export async function assertMonitorAccess(
    db: DB,
    uid: string,
): Promise<AccessOk | RichErrorEnvelope> {
    const [user, config] = await Promise.all([
        loadMonitorUser(db, uid),
        loadMonitorConfig(db),
    ])
    if (!config) {
        return richError(
            "monitor_unconfigured",
            "Monitor system is not configured for this deployment.",
            undefined,
            "Ask an admin to provision config/monitor before retrying.",
        )
    }
    const ownedBuses = getOwnedBuses(config, uid)
    if (!isPrivilegedMonitor(user) && ownedBuses.length === 0) {
        return richError(
            "monitor_access_denied",
            "You don't have monitor access — ask an admin to assign you a bus.",
            { callerRole: user.role ?? null, soundEngineer: user.soundEngineer },
            "Ask Rabbi Daniel or an admin to assign you a personal wedge bus.",
        )
    }
    return { ok: true, user, ownedBuses, config }
}

/** Privileged: admin OR sound engineer flag. */
export function isPrivilegedMonitor(user: MonitorUser): boolean {
    return user.role === "admin" || user.soundEngineer === true
}

/** Owns this bus, or is privileged (admin/SE). */
export function canControlBus(
    user: MonitorUser,
    ownedBuses: number[],
    busIndex: number,
): boolean {
    return isPrivilegedMonitor(user) || ownedBuses.includes(busIndex)
}

export type MonitorCommandType =
    | "set_bus_master"
    | "set_send_level"
    | "set_send_on"
    | "set_matrix_fader"
    | "set_matrix_on"

export interface MonitorCommand {
    type: MonitorCommandType
    busIndex?: number
    channelIndex?: number
    matrixIndex?: number
    value: number | boolean
}

/**
 * Append the X32 wire command to `monitor-live/commands/pending`. The bridge
 * consumes and deletes commands; this function does not await acknowledgment.
 * The `uid` + `createdAt` envelope is what the Firestore rules require on the
 * iPad path, mirrored here so the bridge's attribution logic is unchanged.
 */
export async function enqueueCommand(
    db: DB,
    uid: string,
    command: MonitorCommand,
): Promise<{ id: string }> {
    const ref = await db
        .collection("monitor-live")
        .doc("commands")
        .collection("pending")
        .add({
            ...command,
            uid,
            createdAt: Date.now(),
        })
    return { id: ref.id }
}

/** FirestoreDate (Timestamp | string | null) → ISO string | null for tool output. */
export function serializeLastSeen(v: unknown): string | null {
    if (!v) return null
    if (typeof v === "string") return v
    if (typeof v === "object" && v !== null && "toDate" in v) {
        try {
            return (v as { toDate(): Date }).toDate().toISOString()
        } catch {
            return null
        }
    }
    return null
}

// ─── P2-B (MCP-D3): command-ack surface for get_command_status ────────────

/**
 * Personal wedge monitor buses are 1-5 on the X32. Shared by the MCP-D4
 * assign/unassign tools (bus-range validation) and any caller that needs the
 * canonical bounds without re-deriving them.
 */
export const MONITOR_BUS_MIN = 1
export const MONITOR_BUS_MAX = 5

/**
 * Per-command ack document reference — the read target for `get_command_status`
 * (MCP-D3 / DEFECT-REGISTER B6). The bridge (Lane P2-A) writes the result of
 * each processed command here after its query-after-command confirmation
 * (P1-A's C2) resolves to applied / rejected / timeout.
 *
 * ⚠️ CROSS-LANE PATH COORDINATION (P2-A ↔ P2-B). The reserved spec string is
 * `monitor-live/acks/{commandId}` (firestore-transport.ts C4 comment +
 * DEFECT-REGISTER §3). That literal 3-segment string is NOT a valid Firestore
 * *document* path (odd segment count → it resolves to a collection ref). We
 * resolve it to a valid 4-segment doc under the EXISTING `monitor-live/commands`
 * container — `acks` as a sibling subcollection to `pending` — so all command
 * lifecycle data stays grouped and no new container doc is introduced. THIS is
 * the single source of truth for the path: if P2-A's ack-write lands on a
 * different concrete path, change it HERE only. Until acks are written live
 * (post the gated bridge release), `get_command_status` returns a clean
 * `pending` result and never throws.
 */
export function commandAckRef(
    db: DB,
    commandId: string,
): FirebaseFirestore.DocumentReference {
    return db
        .collection("monitor-live")
        .doc("commands")
        .collection("acks")
        .doc(commandId)
}

export type CommandAckStatus =
    | "applied"
    | "rejected"
    | "timeout"
    | "pending"
    | "unknown"

export interface CommandAck {
    /**
     * `applied` | `rejected` | `timeout` come from the bridge; `pending` means
     * no ack document exists yet (the bridge hasn't reported, or acks aren't
     * being written until the P2-A release); `unknown` means an ack doc exists
     * but carries an unrecognized status value.
     */
    status: CommandAckStatus
    /** The X32-confirmed value (query-after-command), when the bridge supplied it. */
    confirmedValue: number | boolean | null
    /** Human reason for a rejection/timeout, when supplied. */
    reason: string | null
    /** ISO timestamp the bridge stamped the ack, when coercible. */
    at: string | null
    /** Whether an ack document actually existed (false ⇒ status:'pending'). */
    found: boolean
}

const KNOWN_ACK_STATUSES = new Set(["applied", "rejected", "timeout"])

/**
 * Coerce a raw ack document (the `{ status, confirmedValue?, reason?, at }`
 * shape P1-A reserved) into a typed CommandAck. Pure + total — NEVER throws:
 *  - absent (undefined/null) → `{ status:'pending', found:false }`
 *  - present with a known status → that status, `found:true`
 *  - present with a missing/unrecognized status → `unknown`
 * confirmedValue keeps only number|boolean; reason keeps only strings; `at`
 * is coerced to ISO (Timestamp | Date | epoch-millis | ISO string) or null.
 */
export function coerceCommandAck(
    raw: Record<string, unknown> | undefined | null,
): CommandAck {
    if (!raw) {
        return {
            status: "pending",
            confirmedValue: null,
            reason: null,
            at: null,
            found: false,
        }
    }
    const rawStatus = typeof raw.status === "string" ? raw.status : ""
    const status: CommandAckStatus = KNOWN_ACK_STATUSES.has(rawStatus)
        ? (rawStatus as CommandAckStatus)
        : "unknown"
    const cv = raw.confirmedValue
    const confirmedValue =
        typeof cv === "number" || typeof cv === "boolean" ? cv : null
    const reason = typeof raw.reason === "string" ? raw.reason : null
    const atMs = firestoreDateToMillis(raw.at)
    const at = atMs == null ? null : new Date(atMs).toISOString()
    return { status, confirmedValue, reason, at, found: true }
}

// ─── P2-B (MCP-D4): bus-assignment mutation for assign/unassign_monitor_bus ─

/**
 * Normalize a `config/monitor.busAssignments[busIndex]` slot — which may be a
 * single object (legacy), an array (the shape BusAssignmentPanel writes), or
 * null/undefined — into a clean array. Mirrors the in-app panel's
 * `getAssignments` so producer↔consumer can't drift.
 */
export function normalizeBusAssignmentList(
    raw: BusAssignment | BusAssignment[] | null | undefined,
): BusAssignment[] {
    if (!raw) return []
    return (Array.isArray(raw) ? raw : [raw]).filter(
        (a): a is BusAssignment => !!a && typeof a.userId === "string",
    )
}

export interface BusAssignmentMutation {
    /**
     * The new per-bus assignment list. The caller writes `next.length ? next :
     * null` to `config/monitor` — `null`-when-empty mirrors BusAssignmentPanel.
     */
    next: BusAssignment[]
    /** add: the uid was already on this bus; remove: the uid was on this bus. */
    matched: boolean
    /** Whether the list actually changed — drives idempotent no-op writes. */
    changed: boolean
}

/**
 * Add `entry` to a bus's assignment list, idempotently + co-ownership-safe
 * (multiple users can share one bus). If the uid is already present its
 * `userName` is refreshed (keeps the denormalized name current) and `changed`
 * reflects whether that refresh altered anything. Pure.
 */
export function computeBusAssignmentAdd(
    raw: BusAssignment | BusAssignment[] | null | undefined,
    entry: BusAssignment,
): BusAssignmentMutation {
    const current = normalizeBusAssignmentList(raw)
    // A stage-map grant is the plan's, rebuilt by the reconcile: a manual
    // entry for the same person sits beside it rather than replacing it.
    const sameSource = (a: BusAssignment) => (a.source === "stage-map") === (entry.source === "stage-map")
    const idx = current.findIndex((a) => a.userId === entry.userId && sameSource(a))
    if (idx >= 0) {
        if (sameAssignment(current[idx], entry)) {
            return { next: current, matched: true, changed: false }
        }
        const next = current.slice()
        next[idx] = entry
        return { next, matched: true, changed: true }
    }
    return { next: [...current, entry], matched: false, changed: true }
}

function sameAssignment(a: BusAssignment, b: BusAssignment): boolean {
    return (
        a.userId === b.userId &&
        a.userName === b.userName &&
        a.source === b.source &&
        a.expiresAt === b.expiresAt &&
        a.startsAt === b.startsAt
    )
}

/**
 * Remove a uid from a bus's assignment list. Idempotent — a no-op when the uid
 * wasn't assigned (`matched:false, changed:false`). Pure.
 */
export function computeBusAssignmentRemove(
    raw: BusAssignment | BusAssignment[] | null | undefined,
    uid: string,
): BusAssignmentMutation {
    const current = normalizeBusAssignmentList(raw)
    const next = current.filter((a) => a.userId !== uid)
    const matched = next.length !== current.length
    return { next, matched, changed: matched }
}
