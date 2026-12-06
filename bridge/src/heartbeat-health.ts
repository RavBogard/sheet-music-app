/**
 * Active-bridge heartbeat core: run the command canary, THEN sample desk health,
 * then publish. Sampling after the (up to 8s) canary wait means a desk drop
 * during the wait is reported, not overwritten by a stale healthy=true.
 */
export interface HeartbeatHealthDeps {
    runCommandCanary: () => Promise<boolean>
    isConnected: () => boolean
    getStateAgeMs: () => number
    stateLivenessMs: number
    publish: (h: { socketAlive: boolean; healthy: boolean }) => Promise<void>
}

export async function publishActiveHeartbeat(d: HeartbeatHealthDeps): Promise<{ socketAlive: boolean; healthy: boolean }> {
    await d.runCommandCanary().catch(() => false)
    const socketAlive = d.isConnected()
    const healthy = socketAlive && d.getStateAgeMs() < d.stateLivenessMs
    await d.publish({ socketAlive, healthy })
    return { socketAlive, healthy }
}
