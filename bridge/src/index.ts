/**
 * CentralReform X32 Monitor Bridge
 * 
 * This server runs on the production PC at CRC and bridges
 * WebSocket connections from iPads to OSC commands for the X32.
 * 
 * Setup:
 *   1. Copy .env.example → .env and fill in values
 *   2. npm install
 *   3. npm run dev  (development)  or  npm start  (production)
 * 
 * The bridge:
 *   - Connects to the X32 via OSC (UDP)
 *   - Reads config from Firestore (config/monitor)
 *   - Accepts WebSocket connections from authenticated iPads
 *   - Syncs fader state bidirectionally in real-time
 */

import * as dotenv from "dotenv"
dotenv.config()

import * as os from "os"
import { randomUUID } from "crypto"
import { X32Client } from "./x32-client"
import { ConfigManager } from "./config"
import { FirestoreTransport } from "./firestore-transport"
import { RemoteLogger } from "./remote-log"
import { BridgeControlDispatcher, collectDiagnostics } from "./bridge-control"
import { pickLocalIp } from "./get-local-ip"
import { getMachineId, type LeaseIdentity } from "./lease-identity"
import type { BridgeControl, MonitorConfig } from "./types"
import { AutoSnapshotWriter, fetchTodayServices } from "./auto-snapshots"
import { publishActiveHeartbeat } from "./heartbeat-health"
import { wireConnectionPublishing } from "./connection-publish"
import { createReconnectGuard } from "./reconnect-guard"
import { DeskSyncReconciler, createFirestoreDeskSyncStore } from "./desk-sync"
import { detectWatchdogInstalled, isLaunchReason, type LaunchReason } from "./launch-info"

/**
 * R4 — process-restart hook. main.ts (Electron) injects
 * `() => { app.relaunch(); app.exit(0) }` via setRestartHandler so a remote
 * `bridgeControl.action === "restart"` can relaunch the unattended bridge. Off
 * Electron (dev / tests) it stays null and the dispatcher logs a no-op.
 */
let restartHandler: (() => void) | null = null
export function setRestartHandler(fn: () => void): void {
    restartHandler = fn
}

/**
 * Max age of the last successful monitor-live/state write before the bridge is
 * considered unhealthy even with a live socket (C5/B3). Generously above the 10s
 * state heartbeat so a healthy idle desk never trips it; it fires only when the
 * state-write path is actually wedged while the config heartbeat still runs.
 */
const STATE_LIVENESS_THRESHOLD_MS = 30_000

/**
 * B10 — single-writer lease (election). The active bridge holds a lease at
 * config/monitor.bridgeLease for LEASE_TTL_MS and renews every LEASE_RENEW_MS;
 * a bridge that can't hold it stands by (listens but does not drain commands or
 * write state). TTL ≫ renew interval so one missed renewal doesn't drop it; TTL
 * also ≫ realistic NTP skew between two PCs.
 *
 * R1 (v10.0.8) — TTL cut 90s → 20s, renew 20s → 6s. The old TTL sized the window
 * for a crash-relaunch, and it made that window ~110s of dark desk (90s TTL + up
 * to one 20s retry tick) with nobody able to intervene mid-service. Same-host
 * relaunch no longer waits at all (the lease is STOLEN back — see
 * lease-identity.ts), so the TTL now only has to cover the genuinely-cross-host
 * case, where ~26s worst case is the right trade. 20/6 still gives a healthy
 * bridge three renewals inside one TTL, so two consecutive Firestore hiccups
 * can't drop a lease it is entitled to.
 */
const LEASE_TTL_MS = 20_000
const LEASE_RENEW_MS = 6_000

/**
 * R1 — a same-machine lease whose holder hasn't renewed for this long is treated
 * as abandoned. 2× the renew cadence: a live bridge renews every 6s, so this
 * cannot fire against one that is merely slow, and it only ever applies to a
 * holder on THIS machine (cross-host steals are refused outright).
 */
const LEASE_STALE_HEARTBEAT_MS = 2 * LEASE_RENEW_MS

/**
 * R1 — minimum spacing between `bridgeStandby` marker writes. The marker rides
 * the 6s lease tick so a takeover in flight is visible in the cloud within
 * seconds, but a bridge wrongly left standing by on a second PC would then burn
 * a Firestore write every 6s forever. 15s keeps the marker well inside any
 * human's "is anything running there?" window at a tenth of that cost.
 */
const STANDBY_MARKER_MIN_INTERVAL_MS = 15_000

/**
 * O4 (passive cadence) — periodic selftest write interval. The dispatcher's
 * `selftest` action writes `monitor-live/selftest` on demand; this passive
 * cadence guarantees the most recent forensic snapshot is never stale by more
 * than this window even without an MCP dispatch. 10 min is well below the
 * humanly-tolerable "is the bridge alive?" question window, well above the 60s
 * heartbeat cadence + 20s lease renew so it doesn't crowd Firestore writes, and
 * matches the bridge-analysis FINDINGS TOP-10 #4 prescription.
 */
const SELFTEST_CADENCE_MS = 10 * 60_000

/**
 * Detect this machine's LAN IP address.
 *
 * Real impl lives in `./get-local-ip` (testable; rejects Hyper-V / WSL /
 * Docker / VirtualBox / VMware virtual adapters per coder-6 FINDINGS
 * TOP-10 #10). This wrapper just binds it to the live `os.networkInterfaces`.
 */
function getLocalIp(): string | null {
    return pickLocalIp(() => os.networkInterfaces())
}

async function main() {
    const startedAt = Date.now()
    const version = process.env.BRIDGE_VERSION || "2.0.0"
    console.log("╔═══════════════════════════════════════════╗")
    console.log(`║  CentralReform X32 Monitor Bridge v${version}  ║`)
    console.log("╚═══════════════════════════════════════════╝")
    console.log()

    // 1. Load config from Firestore
    const config = new ConfigManager()
    // The ConfigManager constructor initializes firebase-admin, so the admin SDK
    // is available from here on.
    const adminRef = config.getAdmin()
    const db = adminRef.firestore()

    // O1 — remote error/event ring buffer. Wrap console.error/warn to ALSO record
    // into a bounded, rate-limited, fail-open Firestore log so a crash/error at
    // hour 30 of the unattended window leaves a remote trace (the bridge's only
    // diagnostics are otherwise console-only → local Electron UI). The wrap
    // composes on top of main.ts's UI redirect: each saves the current console.*
    // and calls it, so both the UI send and the ring capture happen.
    const remoteLogger = new RemoteLogger(db)
    const baseError = console.error.bind(console)
    const baseWarn = console.warn.bind(console)
    console.error = (...args: unknown[]) => {
        baseError(...args)
        try { remoteLogger.record("error", args.map(String).join(" ")) } catch { /* fail-open */ }
    }
    console.warn = (...args: unknown[]) => {
        baseWarn(...args)
        try { remoteLogger.record("warn", args.map(String).join(" ")) } catch { /* fail-open */ }
    }

    const monitorConfig = await config.loadConfig()

    // 1b. Check for another running bridge instance
    const existing = await config.checkForRunningInstance()
    if (existing.running) {
        console.warn(`[Bridge] ⚠ Another bridge instance appears to be running!`)
        console.warn(`         Last seen: ${existing.lastSeen?.toISOString()}`)
        console.warn(`         IP: ${existing.localIp}`)
        console.warn(`         Continuing anyway — this instance will take over.`)
        console.warn()
    }

    // 2. Discover or use configured X32 address
    let x32Address = monitorConfig.x32Address
    const x32Port = monitorConfig.x32Port

    console.log("[X32] Scanning network for X32 mixer...")
    const discovered = await X32Client.discover(5000, x32Port)

    if (discovered) {
        console.log(`[X32] ✓ Found ${discovered.name} (${discovered.model}) at ${discovered.address}`)
        console.log(`[X32]   Firmware: ${discovered.firmware}`)
        x32Address = discovered.address
        internalStatus.x32Address = x32Address;

        // Update Firestore config if address changed
        if (discovered.address !== monitorConfig.x32Address) {
            console.log(`[X32]   Updating saved address: ${monitorConfig.x32Address} → ${discovered.address}`)
            await config.updateX32Address(discovered.address)
        }
    } else {
        console.log(`[X32] ✗ No X32 found via broadcast — falling back to configured address: ${x32Address}`)
    }

    // 3. Connect to X32
    const x32 = new X32Client({
        address: x32Address,
        port: x32Port,
    })

    // 5. X32 reconnect handling — re-sync state when mixer comes back
    // B1 — CRASH GUARD. An EventEmitter "error" with NO listener THROWS → uncaught
    // → the bridge process crashes with no relaunch. The most plausible unattended
    // trigger is exactly this window's scenario: the board powers off while the
    // bridge keeps probing it, Windows delivers UDP ECONNRESET to the socket, and
    // x32-client emits "error" (x32-client.ts socket "error" handler). Attaching a
    // listener turns that fatal path into a swallowed log; the keepalive/health
    // loop + reconnect machinery handle the actual recovery. Pure-additive, zero
    // behavior change when healthy. Highest-value fix in this build.
    x32.on("error", (err: Error) => {
        console.error(
            "[Bridge] X32 socket error (swallowed — reconnect loop will recover):",
            err?.message ?? String(err),
        )
    })
    x32.on("disconnected", () => {
        console.warn("[Bridge] X32 connection lost — fader changes will not work until reconnected")
    })
    // The reconnect handler is attached BEFORE the first connect so a reconnect
    // during start-up is not missed; the guard defers the resync until start-up
    // is done (markInitialised, below), then resyncs once if one was seen.
    // Desk sync (monitors from the map). Created after the transport; the
    // reconnect handler below reaches it through this binding.
    let deskSync: DeskSyncReconciler | null = null
    const reconnectGuard = createReconnectGuard(async () => {
        console.log("[Bridge] X32 reconnected — resyncing mixer state")
        // Current bus list, not the one captured at startup (config may have changed).
        await x32.syncFullState(config.getConfig().monitorBuses)
        // Then catch the desk up with the desk plan (no-op unless lease held and socket alive).
        await deskSync?.run("reconnected")
    })
    x32.on("reconnected", reconnectGuard.onReconnected)

    try {
        await x32.connect()
    } catch (err) {
        console.error("\n❌ Could not connect to X32!")
        console.error("   Check that:")
        console.error(`   • The X32 is powered on and at ${x32Address}`)
        console.error(`   • Port ${x32Port} is accessible (default: 10023)`)
        console.error(`   • This PC is on the same network as the X32`)
        console.error()
        console.error("   The bridge will start anyway and retry when iPads connect.")
        console.error("   Update the X32 IP in the CentralReform admin panel.\n")
    }

    // 3b. B10 — acquire the single-writer lease. If another bridge already holds
    //     it, this one starts in STANDBY: it still listens, but won't drain
    //     commands or write state (the transport's isActiveBridge gate). The renew
    //     loop below promotes it to active if the lease later frees up.
    //     R1 — the instance ID is per-LAUNCH (it carries the pid + a uuid), which
    //     is exactly why a relaunched bridge used to be a stranger to its own
    //     lease. The machine ID is per-INSTALL and persisted to disk, so the new
    //     process can prove the lease it is looking at is one this box left
    //     behind and take it straight back.
    const bridgeInstanceId = `${os.hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`
    const machineId = getMachineId()
    const leaseIdentity: LeaseIdentity = {
        machineId,
        pid: process.pid,
        staleAfterMs: LEASE_STALE_HEARTBEAT_MS,
    }
    let leaseHeld = await config.acquireOrRenewLease(bridgeInstanceId, LEASE_TTL_MS, leaseIdentity)
    if (leaseHeld) {
        console.log(`[Bridge] Single-writer lease ACQUIRED (${bridgeInstanceId}) — this bridge is ACTIVE`)
    } else {
        console.warn(`[Bridge] Single-writer lease held by another bridge — entering STANDBY (will not drive the X32)`)
    }

    /**
     * R1 — publish the STANDBY liveness marker (throttled; `force` bypasses the
     * throttle for the transitions worth seeing immediately). Writes only
     * `bridgeStandby.*`; `bridge.lastSeen` stays the ACTIVE bridge's word alone,
     * so a standby can never hold `isBridgeOnline()` true over a dark desk.
     */
    let lastStandbyMarkerAt = 0
    const publishStandbyMarker = async (force = false) => {
        const now = Date.now()
        if (!force && now - lastStandbyMarkerAt < STANDBY_MARKER_MIN_INTERVAL_MS) return
        lastStandbyMarkerAt = now
        await config.writeStandbyHeartbeat({
            instanceId: bridgeInstanceId,
            machineId,
            pid: process.pid,
            x32Connected: x32.isConnected(),
        })
    }
    if (!leaseHeld) await publishStandbyMarker(true)

    // 4. Start the Firestore transport FIRST (B2) so its state_synced listener is
    //    attached BEFORE syncFullState emits — otherwise the initial event is lost.
    //    iPads read state from and write commands to Firestore — zero config on devices.
    //    B10 — the transport drains commands + writes state only while we hold the lease.
    const transport = new FirestoreTransport(x32, config, () => leaseHeld)
    transport.start()

    // Desk sync: reconcile the desk with monitor-live/desk-plan. Plan changes
    // are fed in by the watcher; runs start only after start-up (runFirst).
    deskSync = new DeskSyncReconciler({
        desk: x32,
        store: createFirestoreDeskSyncStore(db),
        isActive: () => leaseHeld,
        getMonitorBuses: () => config.getConfig().monitorBuses ?? [],
        getCeilings: () => (config.getConfig() as unknown as { ceilings?: unknown }).ceilings,
        wasBusTouchedSince: (bus, since) => transport.wasBusTouchedSince(bus, since),
        getBusTouches: () => transport.getBusTouches(),
        bridgeVersion: process.env.BRIDGE_VERSION || "2.0.0",
        // Names and colours read back during a pass already refreshed the mirror; publish it.
        onWritten: () => transport.writeFullState(),
    })
    const stopDeskPlanWatch = config.watchDeskPlan((raw) => deskSync?.setPlan(raw))

    // MIXER-12 — launch reason (decided by main.ts before startup). Whether the
    // watchdog task exists is detected LATER, detached, after the heartbeat and
    // lease intervals are running (S3); until then the heartbeat omits it.
    const envReason = process.env.BRIDGE_LAUNCH_REASON
    const launchReason: LaunchReason = isLaunchReason(envReason) ? envReason : "manual"
    let watchdogInstalled: boolean | null = null
    console.log(`[Bridge] Launch reason: ${launchReason}`)

    // 4b. Sync full mixer state, then publish it. The first full-state `.set()`
    //     also HEALS any corrupted (array→map) live state left by the old delta writer.
    if (x32.isConnected()) {
        await x32.syncFullState(monitorConfig.monitorBuses)
        await transport.writeFullState()
    }

    // Publish this bridge's URL to Firestore so iPads find it automatically
    let currentIp = getLocalIp()
    if (currentIp) {
        // Since we no longer use WSS, we'll establish a pseudo-url to identify this instance
        const bridgeUrl = `firestore://${currentIp}`
        internalStatus.bridgeUrl = bridgeUrl
        await config.updateBridgeUrl(bridgeUrl)
    } else {
        console.warn("[Bridge] ⚠ Could not detect local IP — iPads will use the last saved bridge URL")
    }

    // W2 — loss and recovery reach Firestore immediately, not on the next 60s tick.
    wireConnectionPublishing(x32, {
        isActive: () => leaseHeld,
        publish: (state) => config.writeConnectionState(state),
    })

    // ── Heartbeat + DHCP Guard + Sleep Detection (shared 60s loop) ──

    let lastTick = Date.now()

    const heartbeatLoop = async () => {
        const now = Date.now()
        const elapsed = now - lastTick
        lastTick = now

        // Sleep/wake detection: if >90s since last tick, we probably slept
        if (elapsed > 90_000) {
            console.log(`[Bridge] ⏰ Wake detected (${Math.round(elapsed / 1000)}s gap) — reinitializing`)

            // Re-detect IP
            const newIp = getLocalIp()
            if (newIp && newIp !== currentIp) {
                currentIp = newIp
                await config.updateBridgeUrl(`firestore://${currentIp}`)
                console.log(`[Bridge] IP changed after wake: ${currentIp}`)
            }

            // X32 will reconnect via its own health check loop
            // Just log the wake event
        }

        // DHCP guard: check if IP changed
        const newIp = getLocalIp()
        if (newIp && newIp !== currentIp) {
            console.log(`[Bridge] 🔄 IP changed: ${currentIp} → ${newIp}`)
            currentIp = newIp
            await config.updateBridgeUrl(`firestore://${currentIp}`)
        }

        // C5/B3 — liveness from (socket-alive AND state-fresh), not socket chatter
        // alone. The bridge can hold a live socket while the state-write path is
        // wedged; publishing x32Connected=true then is the "green health + dead
        // writes" trap. state-age cross-checks that writes are actually flowing.
        // B3 (verify-only): this state-age cross-check IS the state-freshness
        // liveness B3 asked for (landed in P1-A's C5) — no further change needed.
        // (sampled below, AFTER the canary wait, so a drop during it is not overwritten)

        // B13 — real connected-client count (distinct recently-commanding clients),
        // replacing the hardcoded 0 that misled dashboards.
        const clients = transport.getActiveClientCount()

        internalStatus.connectedClients = clients

        // B10 — only the ACTIVE (lease-holding) bridge publishes the heartbeat and
        // cleans up commands; a standby must not claim "online" or delete another
        // bridge's pending docs.
        if (leaseHeld) {
            // O2 — additive diagnostics (raw socketAlive, stateAgeMs, unconfirmed
            // count, last OSC rx / state write, uptime, queue depth, error count +
            // last error). Pure reads of state the bridge already holds; lets a
            // remote observer split socket-dead from state-wedged at a glance.
            // W4 — prove the command listener still delivers, THEN sample health
            // (see heartbeat-health.ts), then publish what consumers read.
            await publishActiveHeartbeat({
                runCommandCanary: () => transport.runCommandCanary(),
                isConnected: () => x32.isConnected(),
                getStateAgeMs: () => transport.getStateAgeMs(),
                stateLivenessMs: STATE_LIVENESS_THRESHOLD_MS,
                publish: async ({ socketAlive, healthy }) => {
                    // Local Electron UI shows the raw socket state ("connected to X32").
                    internalStatus.x32Connected = socketAlive
                    const diagnostics = collectDiagnostics({ x32, transport, logger: remoteLogger, startedAt })
                    await config.writeHeartbeat({
                        x32Connected: healthy,
                        clients,
                        localIp: currentIp,
                        diagnostics,
                        launch: { launchReason, watchdogInstalled },
                        commandCanary: transport.getCommandCanary(),
                    })
                },
            })

            // Clean up stale commands (safety net) + TTL-sweep acks.
            await transport.cleanupStaleCommands()
        } else {
            internalStatus.x32Connected = x32.isConnected()
            // R1 — a standby used to write NOTHING, anywhere, for its whole
            // window: from the cloud it was indistinguishable from an unplugged
            // PC. Publish the standby-only marker instead. Still not one byte
            // under `bridge.*`.
            await publishStandbyMarker()
        }
    }

    // First heartbeat immediately
    await heartbeatLoop()
    // Then every 60 seconds
    const heartbeatInterval = setInterval(heartbeatLoop, 60_000)

    // B10 — renew (or, if standing by, try to acquire) the single-writer lease.
    // On a standby→active transition, resync the desk so the now-active bridge
    // publishes fresh state instead of waiting for the 30s re-query.
    const leaseInterval = setInterval(async () => {
        const held = await config.acquireOrRenewLease(bridgeInstanceId, LEASE_TTL_MS, leaseIdentity)
        if (held && !leaseHeld) {
            console.log("[Bridge] Single-writer lease ACQUIRED — promoting to ACTIVE")
            // R1 — we are the active bridge now; drop our standby marker so the
            // cloud doesn't keep reading a standby that no longer exists.
            await config.clearStandbyMarker(bridgeInstanceId)
            leaseHeld = true
            if (x32.isConnected()) {
                await x32.syncFullState(config.getConfig().monitorBuses)
                await transport.writeFullState()
                void deskSync?.onLeaseAcquired()
            }
            // Publish health immediately rather than waiting out the rest of the
            // 60s heartbeat tick: a takeover that isn't visible for another minute
            // still reads as an outage to everyone watching (R1).
            await heartbeatLoop()
        } else if (!held && leaseHeld) {
            console.warn("[Bridge] Single-writer lease LOST — another bridge is ACTIVE; standing by")
            await publishStandbyMarker(true)
        } else if (!held) {
            await publishStandbyMarker()
        }
        leaseHeld = held
    }, LEASE_RENEW_MS)

    // ── Optional work, started only AFTER the heartbeat and lease intervals are
    // running (S3). Every piece is detached with its own catch, so a slow
    // schtasks call, a hung today.json fetch or a slow Firestore snapshot write
    // can never delay or block the heartbeat, the lease or command handling.

    // MIXER-12 — whether the watchdog scheduled task exists (hourly re-check).
    const refreshWatchdog = () => {
        detectWatchdogInstalled()
            .then((v) => {
                if (v !== watchdogInstalled) console.log(`[Bridge] Watchdog installed: ${v}`)
                watchdogInstalled = v
            })
            .catch(() => { /* stays as it was */ })
    }
    refreshWatchdog()
    const watchdogCheckInterval = setInterval(refreshWatchdog, 60 * 60_000)

    // BET-4 — auto snapshots of each owned bus at service end (or nightly at
    // 23:00). ACTIVE bridge only; the writer never overlaps its own ticks and
    // caps every Firestore call at 5s.
    const snapshotWriter = new AutoSnapshotWriter({
        db,
        isConnected: () => x32.isConnected(),
        getState: () => ({ channels: x32.channels, buses: x32.buses }),
        getBusAssignments: () => config.getConfig().busAssignments,
        fetchToday: () => fetchTodayServices(),
    })
    const snapshotInterval = setInterval(() => {
        if (!leaseHeld) return
        void snapshotWriter.tick().catch((err) =>
            console.warn("[Snapshots] tick failed:", (err as Error)?.message ?? String(err)),
        )
    }, 60_000)

    // O4 (passive cadence) — periodic selftest write so the most recent forensic
    // snapshot at monitor-live/selftest is never older than SELFTEST_CADENCE_MS
    // without an MCP dispatch. Mirrors the dispatcher's `selftest` action body
    // (collectDiagnostics + ts + bridgeVersion → set monitor-live/selftest).
    // Fail-open: a Firestore write failure logs + drops the tick; the next tick
    // tries again. No lease gate — matches the on-demand path (both bridges
    // in a rare two-bridge window would write; selftest is diagnostic, not
    // user-visible state). See FINDINGS §3.4 / TOP-10 #4 / §4 Lane #4.
    const selftestInterval = setInterval(async () => {
        try {
            await db.doc("monitor-live/selftest").set({
                ...collectDiagnostics({ x32, transport, logger: remoteLogger, startedAt }),
                ts: Date.now(),
                bridgeVersion: process.env.BRIDGE_VERSION || "2.0.0",
                updatedAt: adminRef.firestore.FieldValue.serverTimestamp(),
            })
        } catch (err) {
            console.error("[Control] periodic selftest write failed:", (err as Error).message)
        }
    }, SELFTEST_CADENCE_MS)

    // R1 — remote control & diagnostics channel. The dispatcher rides the EXISTING
    // config listener (below): an admin writes config/monitor.bridgeControl
    // {action, nonce, ...} and the bridge dispatches by action, deduped by nonce.
    // This is the only remote lever for a box that is ON but physically unreachable.
    const controlDispatcher = new BridgeControlDispatcher({
        x32,
        transport,
        logger: remoteLogger,
        getMonitorBuses: () => config.getConfig().monitorBuses,
        // R4 — relaunch via the Electron app (injected by main.ts); no-op off Electron.
        restart: () => {
            if (restartHandler) restartHandler()
            else console.warn("[Control] restart requested but no restart handler (non-Electron context)")
        },
        // O4 — selftest snapshot target (valid 2-segment doc path). Fail-open.
        writeSelftest: async (snapshot) => {
            try {
                await db.doc("monitor-live/selftest").set({
                    ...snapshot,
                    updatedAt: adminRef.firestore.FieldValue.serverTimestamp(),
                })
            } catch (err) {
                console.error("[Control] selftest write failed:", (err as Error).message)
            }
        },
        // v10.0.5 — clear the persisted bridgeControl field BEFORE the restart
        // hook fires. The dispatcher wraps this call in try/catch and proceeds
        // with `restart()` either way; we raise here so the dispatcher's log
        // line surfaces the real cause. set+merge with FieldValue.delete keeps
        // the rest of config/monitor intact + tolerates a missing doc (we use
        // set not update to avoid throwing if the doc was ever removed).
        clearBridgeControl: async () => {
            await db.doc("config/monitor").set(
                {
                    bridgeControl: adminRef.firestore.FieldValue.delete(),
                },
                { merge: true },
            )
        },
        startedAt,
    })

    // 6. Watch for config changes
    config.startWatching()

    // Re-sync only when X32-relevant config changes (not heartbeat, defaultChannels, etc.)
    config.onChange(async (newConfig, prevConfig) => {
        if (!x32.isConnected()) return

        const busesChanged = JSON.stringify(newConfig.monitorBuses) !== JSON.stringify(prevConfig.monitorBuses)
        const x32Changed = newConfig.x32Address !== prevConfig.x32Address || newConfig.x32Port !== prevConfig.x32Port

        if (busesChanged || x32Changed) {
            console.log("[Bridge] X32-relevant config changed — resyncing buses:", newConfig.monitorBuses)
            await x32.syncFullState(newConfig.monitorBuses)
        }
    })

    // R1 — dispatch the remote control channel on every config snapshot. The
    // bridge's own 60s heartbeat re-fires this listener with the SAME
    // bridgeControl, so the dispatcher's nonce dedup (not this callback) is what
    // makes it idempotent. bridgeControl is bridge-only, read off the live doc via
    // a cast rather than widening the canonical MonitorConfig.
    config.onChange((newConfig) => {
        const ctrl = (newConfig as MonitorConfig & { bridgeControl?: BridgeControl }).bridgeControl
        void controlDispatcher.handle(ctrl).catch((err) =>
            console.error("[Control] bridgeControl dispatch failed:", (err as Error).message),
        )
    })

    // Status logging
    setInterval(() => {
        console.log(`[Bridge] Monitor Active | X32: ${x32.isConnected() ? "✓" : "✗"}`)
    }, 60000)

    // Start-up is done: let a deferred reconnect resync run (once) and later ones run at once.
    await reconnectGuard.markInitialised()
    // Once after the first full sync (skipped if a deferred reconnect already ran one).
    await deskSync.runFirst()

    // Graceful shutdown
    const shutdown = async () => {
        console.log("\n[Bridge] Shutting down...")
        clearInterval(heartbeatInterval)
        clearInterval(leaseInterval)
        stopDeskPlanWatch()
        deskSync?.stop()
        clearInterval(selftestInterval)
        clearInterval(watchdogCheckInterval)
        clearInterval(snapshotInterval)
        transport.stop()
        remoteLogger.stop()
        // R1 — `writeOffline` stamps bridge.status AND bridge.lastSeen, which are
        // the ACTIVE bridge's fields. A standby calling it would both declare the
        // real active bridge offline and refresh `lastSeen` on its way out — a
        // standby write keeping `isBridgeOnline()` true, which is precisely what
        // must never happen. Only the lease holder speaks for `bridge.*`.
        if (leaseHeld) {
            await config.writeOffline()
            // B10 — release the lease so a standby bridge can take over immediately
            // (rather than waiting out the TTL).
            await config.releaseLease(bridgeInstanceId)
        } else {
            await config.clearStandbyMarker(bridgeInstanceId)
        }
        config.stopWatching()
        x32.disconnect()
        process.exit(0)
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)

    console.log()
    console.log(`[Bridge] Ready!`)
    console.log(`  X32:       ${x32Address}:${x32Port}`)
    console.log(`  Buses:     ${monitorConfig.monitorBuses.join(", ")}`)
    console.log(`  Heartbeat: Every 60s → Firestore`)
    console.log(`  DHCP Guard: Monitoring IP changes`)
    if (currentIp) {
        console.log(`  Published: iPads will auto-connect via Firestore`)
        console.log(`  Transport: Firestore (zero iPad config required)`)
    }
    console.log()
}

export interface BridgeInternalStatus {
    x32Connected: boolean;
    x32Address: string;
    connectedClients: number;
    bridgeUrl: string | null;
}

const internalStatus: BridgeInternalStatus = {
    x32Connected: false,
    x32Address: 'Not Scanned',
    connectedClients: 0,
    bridgeUrl: null
};

export function getBridgeStatus() {
    return internalStatus;
}

export { main }

// Auto-run when executed directly (not when required by launcher or electron)
if (require.main === module) {
    main().catch((err) => {
        console.error("Fatal error:", err)
        process.exit(1)
    })
}
