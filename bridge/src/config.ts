/**
 * Config Manager
 * 
 * Reads monitor configuration from Firestore (config/monitor) and watches
 * for live changes. When the admin updates bus assignments or authorized
 * users in the web app, this picks it up instantly.
 */

import * as admin from "firebase-admin"
import type { BusAssignment, MonitorConfig } from "./types"
import type { BridgeDiagnostics } from "./bridge-control"
import type { LaunchReason } from "./launch-info"
import { canStealLease, type LeaseIdentity, type LeaseRecord } from "./lease-identity"

const DEFAULT_CONFIG: MonitorConfig = {
    bridgeUrl: "wss://localhost:9001",
    x32Address: "192.168.1.100",
    x32Port: 10023,
    monitorBuses: [1, 2, 3, 4],
    busAssignments: {},
}

/**
 * The occupants of one bus slot whose grant window covers `now`. An entry with
 * no window is always active; a window field that is present but not a finite
 * number makes the grant inactive. Copy of `activeOccupants` in
 * src/lib/monitor/bus-index.ts: the bridge enforces expiry itself, so a missed
 * server clean-up never leaves someone with a wedge they no longer stand at.
 * Both ends of the window are inclusive.
 */
export function activeOccupants(
    slot: BusAssignment | BusAssignment[] | null | undefined,
    now: number = Date.now(),
): BusAssignment[] {
    if (!slot) return []
    const list = Array.isArray(slot) ? slot : [slot]
    return list.filter(
        (a) =>
            !!a &&
            // A window field that is present but not a finite number makes the grant inactive.
            (a.startsAt === undefined || (Number.isFinite(a.startsAt) && typeof a.startsAt === "number" && now >= a.startsAt)) &&
            (a.expiresAt === undefined || (Number.isFinite(a.expiresAt) && typeof a.expiresAt === "number" && now <= a.expiresAt)),
    )
}

export class ConfigManager {
    private db: admin.firestore.Firestore
    private config: MonitorConfig = DEFAULT_CONFIG
    private unsubscribe: (() => void) | null = null
    private listeners: Array<(config: MonitorConfig, prev: MonitorConfig) => void> = []
    // R5 — set true by stopWatching so a pending resubscribe-on-error timer does
    // not re-attach the listener after a graceful shutdown.
    private watchStopped = false

    constructor() {
        // Initialize Firebase Admin
        if (!admin.apps.length) {
            const serviceAccountPath = process.env.FIREBASE_SA_KEY_PATH
            if (serviceAccountPath) {
                const serviceAccount = require(serviceAccountPath)
                admin.initializeApp({
                    credential: admin.credential.cert(serviceAccount),
                })
            } else {
                // Application Default Credentials (for GCP environments)
                admin.initializeApp()
            }
        }
        this.db = admin.firestore()
    }

    async loadConfig(): Promise<MonitorConfig> {
        const doc = await this.db.collection("config").doc("monitor").get()
        if (doc.exists) {
            const data = doc.data() as Partial<MonitorConfig>
            this.config = { ...DEFAULT_CONFIG, ...data }
        } else {
            // Create default config doc
            await this.db.collection("config").doc("monitor").set(DEFAULT_CONFIG)
            this.config = DEFAULT_CONFIG
        }
        console.log("[Config] Loaded:", JSON.stringify({
            x32: `${this.config.x32Address}:${this.config.x32Port}`,
            buses: this.config.monitorBuses,
        }))
        return this.config
    }

    startWatching(): void {
        this.watchStopped = false
        this.unsubscribe = this.db.collection("config").doc("monitor")
            .onSnapshot((snap) => {
                if (snap.exists) {
                    const data = snap.data() as Partial<MonitorConfig>
                    const prev = this.config
                    this.config = { ...DEFAULT_CONFIG, ...data }
                    console.log("[Config] Updated live — buses:", this.config.monitorBuses)
                    this.listeners.forEach(fn => fn(this.config, prev))
                }
            }, (err) => {
                console.error("[Config] Watch error:", err.message)
                // R5 — the remote-recovery channel (bridgeControl) rides THIS
                // listener; if it dies silently the bridge stops reacting to config
                // changes AND to recovery commands for the rest of the unattended
                // window. Firestore drops the listener on error, so re-establish it
                // after a short delay (mirrors the command-listener resubscribe in
                // firestore-transport.ts). Clear the stale handle first so a later
                // stopWatching can't invoke a dead unsubscribe.
                this.unsubscribe = null
                if (!this.watchStopped) {
                    setTimeout(() => {
                        if (!this.watchStopped) this.startWatching()
                    }, 5000)
                }
            })
    }

    stopWatching(): void {
        this.watchStopped = true
        if (this.unsubscribe) {
            this.unsubscribe()
            this.unsubscribe = null
        }
    }

    /**
     * Watch `monitor-live/desk-plan` (what the desk should look like). Calls
     * `onPlan` with the raw document data on every change, including the first
     * snapshot; a missing doc is passed as null. Re-subscribes after an error,
     * like `startWatching`. Returns a stop function.
     */
    watchDeskPlan(onPlan: (raw: unknown) => void): () => void {
        let stopped = false
        let unsub: (() => void) | null = null
        const attach = () => {
            unsub = this.db.doc("monitor-live/desk-plan").onSnapshot(
                (snap) => {
                    try {
                        onPlan(snap.exists ? snap.data() : null)
                    } catch (err) {
                        console.error("[Config] desk-plan handler failed:", (err as Error).message)
                    }
                },
                (err) => {
                    console.error("[Config] desk-plan watch error:", err.message)
                    unsub = null
                    if (!stopped) setTimeout(() => { if (!stopped) attach() }, 5000)
                },
            )
        }
        attach()
        return () => {
            stopped = true
            if (unsub) unsub()
            unsub = null
        }
    }

    getConfig(): MonitorConfig {
        return this.config
    }

    onChange(fn: (config: MonitorConfig, prev: MonitorConfig) => void): void {
        this.listeners.push(fn)
    }

    /**
     * Check if a user is authorized for monitor access.
     * Authorized if: admin role, soundEngineer claim, or has a bus assigned.
     */
    isAuthorized(uid: string, role?: string, soundEngineer?: boolean): boolean {
        if (role === "admin") return true
        if (soundEngineer) return true
        if (this.getUserBuses(uid).length > 0) return true
        return false
    }

    /**
     * Get which bus is assigned to a user.
     *
     * `busAssignments[bus]` may be a single `BusAssignment`, an ARRAY of them
     * (the shape the in-app BusAssignmentPanel actually writes — supports
     * co-owning a bus), or `null`. Normalize all three so a regular musician's
     * fader command isn't silently rejected (BR-04). Mirrors the canonical
     * `getOwnedBuses` semantics in `src/lib/mcp/server-monitor.ts`.
     *
     * Returns the first matching bus index (a user may own several; the
     * command authorizer checks the specific bus per command).
     */
    getUserBus(uid: string): number | null {
        for (const [busStr, assignment] of Object.entries(this.config.busAssignments)) {
            const occupants = activeOccupants(assignment)
            if (occupants.some((a) => a?.userId === uid)) {
                return parseInt(busStr)
            }
        }
        return null
    }

    /**
     * Every bus assigned to a user (sorted). A person may hold more than one
     * (e.g. a wedge and a side fill); the command authorizer must honour all of
     * them, not just the first. Same normalization as `getUserBus`.
     */
    getUserBuses(uid: string, now: number = Date.now()): number[] {
        const out: number[] = []
        for (const [busStr, assignment] of Object.entries(this.config.busAssignments ?? {})) {
            const occupants = activeOccupants(assignment, now)
            if (occupants.some((a) => a?.userId === uid)) {
                const idx = parseInt(busStr)
                if (!Number.isNaN(idx)) out.push(idx)
            }
        }
        return out.sort((a, b) => a - b)
    }

    /** Get Firebase Admin instance for other uses */
    getAdmin(): typeof admin {
        return admin
    }

    /** Update the X32 address in Firestore (called after auto-discovery) */
    async updateX32Address(address: string): Promise<void> {
        try {
            await this.db.collection("config").doc("monitor").update({ x32Address: address })
            this.config.x32Address = address
        } catch (err) {
            console.error("[Config] Failed to update X32 address:", err)
        }
    }

    /** Update the bridge URL in Firestore (called on startup with actual IP) */
    async updateBridgeUrl(url: string): Promise<void> {
        try {
            await this.db.collection("config").doc("monitor").update({ bridgeUrl: url })
            this.config.bridgeUrl = url
            console.log(`[Config] Bridge URL published: ${url}`)
        } catch (err) {
            console.error("[Config] Failed to update bridge URL:", err)
        }
    }

    /**
     * Write heartbeat to Firestore. Fire-and-forget with timeout.
     *
     * O2 (v10.0.4): optional `diagnostics` adds extra `bridge.*` map fields so a
     * remote observer can split socket-dead from state-wedged and see uptime /
     * queue-depth / error-count / last-error at a glance. The existing keys
     * (status / x32Connected / clients / version / lastSeen / localIp) keep their
     * exact semantics — consumers depend on them — these are purely additive.
     */
    async writeHeartbeat(data: {
        x32Connected: boolean
        clients: number
        localIp: string | null
        diagnostics?: BridgeDiagnostics
        /** MIXER-12 — why this process started, and whether the watchdog task exists. */
        launch?: { launchReason: LaunchReason; watchdogInstalled: boolean | null }
        /** W4 — command-listener canary result (epoch ms; 0/absent = never). */
        commandCanary?: { sentAt: number; okAt: number }
    }): Promise<void> {
        try {
            const update: Record<string, unknown> = {
                "bridge.lastSeen": admin.firestore.FieldValue.serverTimestamp(),
                "bridge.status": "online",
                "bridge.x32Connected": data.x32Connected,
                "bridge.clients": data.clients,
                "bridge.localIp": data.localIp,
                "bridge.version": process.env.BRIDGE_VERSION || "2.0.0",
            }
            const d = data.diagnostics
            if (d) {
                // All values are pre-sanitized for Firestore by collectDiagnostics
                // (no Infinity/NaN/undefined; null is allowed).
                update["bridge.socketAlive"] = d.socketAlive
                update["bridge.stateAgeMs"] = d.stateAgeMs
                update["bridge.unconfirmedCount"] = d.unconfirmedCount
                update["bridge.lastOscRxAt"] = d.lastOscRxAt
                update["bridge.lastStateWriteAt"] = d.lastStateWriteAt
                update["bridge.startedAt"] = d.startedAt
                update["bridge.uptimeMs"] = d.uptimeMs
                update["bridge.queueDepth"] = d.queueDepth
                update["bridge.errCount"] = d.errCount
                update["bridge.lastError"] = d.lastError
            }
            if (data.commandCanary && data.commandCanary.sentAt > 0) {
                update["bridge.commandCanarySentAt"] = data.commandCanary.sentAt
                update["bridge.commandListenerOkAt"] = data.commandCanary.okAt > 0 ? data.commandCanary.okAt : null
            }
            if (data.launch) {
                update["bridge.launchReason"] = data.launch.launchReason
                if (typeof data.launch.watchdogInstalled === "boolean") update["bridge.watchdogInstalled"] = data.launch.watchdogInstalled
            }
            // 5s timeout — never let heartbeat block the bridge
            await Promise.race([
                this.db.collection("config").doc("monitor").update(update),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
            ])
        } catch (err) {
            // Swallow — heartbeat failure should never crash the bridge
            console.warn("[Heartbeat] Write failed:", (err as Error).message)
        }
    }

    /**
     * W2 — publish a desk connection change immediately (loss or recovery)
     * instead of waiting for the 60s heartbeat. Writes only the two fields the
     * consumers read for "can a command reach the desk"; the next heartbeat
     * re-derives the folded `x32Connected` with the state-freshness cross-check.
     * Same fire-and-forget contract as `writeHeartbeat`.
     */
    async writeConnectionState(data: { socketAlive: boolean }): Promise<void> {
        try {
            await Promise.race([
                this.db.collection("config").doc("monitor").update({
                    "bridge.socketAlive": data.socketAlive,
                    "bridge.x32Connected": data.socketAlive,
                    "bridge.connectionChangedAt": Date.now(),
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
            ])
        } catch (err) {
            console.warn("[Connection] Immediate publish failed:", (err as Error).message)
        }
    }

    /**
     * R1 — STANDBY liveness marker.
     *
     * A standby bridge deliberately writes NOTHING under `bridge.*`: that map is
     * the ACTIVE bridge's health doc, and `isBridgeOnline()` reads
     * `bridge.lastSeen`. A standby stamping it would report a desk that is
     * actually dark as online — the exact lie R1 is about. So standby liveness
     * gets its own field, `bridgeStandby`, and every consumer that means "is the
     * desk being driven?" keeps reading `bridge.*` untouched.
     *
     * What this buys the cloud: it can now tell "a bridge is up but not elected"
     * (a takeover in flight, or a second PC that should be shut down) apart from
     * "nothing is running at that venue at all" — two situations that used to
     * look identical, because a standby wrote no trace of itself anywhere.
     *
     * Same fire-and-forget contract as `writeHeartbeat`: 5s cap, never throws,
     * never blocks the bridge.
     */
    async writeStandbyHeartbeat(data: {
        instanceId: string
        machineId: string
        pid: number
        x32Connected: boolean
    }): Promise<void> {
        try {
            await Promise.race([
                this.db.collection("config").doc("monitor").update({
                    "bridgeStandby.lastSeen": admin.firestore.FieldValue.serverTimestamp(),
                    "bridgeStandby.instanceId": data.instanceId,
                    "bridgeStandby.machineId": data.machineId,
                    "bridgeStandby.pid": data.pid,
                    "bridgeStandby.x32Connected": data.x32Connected,
                    "bridgeStandby.version": process.env.BRIDGE_VERSION || "2.0.0",
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000)),
            ])
        } catch (err) {
            console.warn("[Standby] Marker write failed:", (err as Error).message)
        }
    }

    /**
     * R1 — clear our own standby marker (on promotion to ACTIVE, or on shutdown).
     *
     * Guarded by instanceId so a bridge that has just LOST the election can't wipe
     * the marker of the standby that is still sitting there. Best-effort: a
     * leftover marker is only ever a stale diagnostic, never a wrong health verdict.
     */
    async clearStandbyMarker(instanceId: string): Promise<void> {
        const ref = this.db.collection("config").doc("monitor")
        try {
            await this.db.runTransaction(async (tx) => {
                const snap = await tx.get(ref)
                const standby = snap.data()?.bridgeStandby as { instanceId?: string } | undefined
                if (standby?.instanceId === instanceId) {
                    tx.set(ref, { bridgeStandby: admin.firestore.FieldValue.delete() }, { merge: true })
                }
            })
        } catch {
            // Best-effort.
        }
    }

    /** Mark bridge as offline in Firestore (graceful shutdown). */
    async writeOffline(): Promise<void> {
        try {
            await Promise.race([
                this.db.collection("config").doc("monitor").update({
                    "bridge.status": "offline",
                    "bridge.lastSeen": admin.firestore.FieldValue.serverTimestamp(),
                }),
                new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000)),
            ])
        } catch {
            // Best-effort on shutdown
        }
    }

    /** Check if another bridge instance is running (recent heartbeat). */
    async checkForRunningInstance(): Promise<{ running: boolean; lastSeen?: Date; localIp?: string }> {
        try {
            const doc = await this.db.collection("config").doc("monitor").get()
            if (!doc.exists) return { running: false }
            const data = doc.data()
            const bridge = data?.bridge
            if (!bridge?.lastSeen) return { running: false }

            const lastSeen = bridge.lastSeen.toDate ? bridge.lastSeen.toDate() : new Date(bridge.lastSeen)
            const age = Date.now() - lastSeen.getTime()

            // If heartbeat is < 2 minutes old and status is "online", another instance is running
            return {
                running: age < 120_000 && bridge.status === "online",
                lastSeen,
                localIp: bridge.localIp,
            }
        } catch {
            return { running: false }
        }
    }

    /**
     * B10 — single-writer lease (election). `checkForRunningInstance` only WARNS;
     * two bridges on different PCs would then both drain `pending` and double-apply
     * commands. This acquires/renews an atomic lease at `config/monitor.bridgeLease`
     * via a Firestore transaction:
     *   - free / expired / already-ours  → acquire (write owner + new expiry), true
     *   - held by another, still live     → refuse, false (caller stays standby)
     *
     * Renew on an interval shorter than `ttlMs`; only the holder drains commands +
     * writes state. The expiry is wall-clock (`Date.now()`); the TTL is kept well
     * clear of realistic NTP skew between two NTP-synced PCs. Fails CLOSED (false)
     * on any transaction error so a bridge never assumes ownership it didn't win.
     *
     * R1 (v10.0.8) — optional `identity`. A bridge that crashes and relaunches
     * mints a NEW ownerId and would otherwise stand by for the whole TTL with the
     * desk dark. Passing an identity records machineId/pid/heartbeatAt on the
     * lease and lets `canStealLease` take back a lease this MACHINE left behind
     * when its holder is provably gone — near-instant recovery, with the
     * two-live-bridges guarantee intact (see lease-identity.ts for the rules and
     * why a cross-host steal is refused). Omit it and behavior is unchanged
     * except for the extra recorded fields.
     */
    async acquireOrRenewLease(
        ownerId: string,
        ttlMs: number,
        identity?: LeaseIdentity,
    ): Promise<boolean> {
        const ref = this.db.collection("config").doc("monitor")
        try {
            return await this.db.runTransaction(async (tx) => {
                const snap = await tx.get(ref)
                const lease = snap.exists
                    ? (snap.data()?.bridgeLease as LeaseRecord | undefined)
                    : undefined
                const now = Date.now()
                const heldByOther =
                    !!lease &&
                    lease.ownerId !== ownerId &&
                    typeof lease.expiresAt === "number" &&
                    lease.expiresAt > now
                if (heldByOther) {
                    const verdict = canStealLease(lease!, now, identity)
                    if (!verdict.steal) return false
                    console.warn(
                        `[Lease] Stealing lease from ${lease!.ownerId} — ${verdict.reason}`,
                    )
                }
                tx.set(
                    ref,
                    {
                        bridgeLease: {
                            ownerId,
                            machineId: identity?.machineId ?? null,
                            pid: identity?.pid ?? null,
                            acquiredAt: now,
                            // Renewed on every tick — this, not `expiresAt`, is what
                            // the same-host staleness test reads.
                            heartbeatAt: now,
                            expiresAt: now + ttlMs,
                        },
                    },
                    { merge: true },
                )
                return true
            })
        } catch (err) {
            console.error("[Lease] Acquire/renew failed:", (err as Error).message)
            return false
        }
    }

    /** B10 — release the lease iff we still own it (best-effort, on shutdown). */
    async releaseLease(ownerId: string): Promise<void> {
        const ref = this.db.collection("config").doc("monitor")
        try {
            await this.db.runTransaction(async (tx) => {
                const snap = await tx.get(ref)
                const lease = snap.data()?.bridgeLease as { ownerId?: string } | undefined
                if (lease?.ownerId === ownerId) {
                    tx.set(ref, { bridgeLease: admin.firestore.FieldValue.delete() }, { merge: true })
                }
            })
        } catch {
            // Best-effort on shutdown.
        }
    }
}
