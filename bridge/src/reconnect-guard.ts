/**
 * The X32 "reconnected" handler is attached before the first connect attempt,
 * so a reconnect can fire while start-up (transport, lease, first sync) is
 * still running. Until `markInitialised()` the handler only records that a
 * reconnect happened; when start-up finishes, one resync runs if one was seen.
 * After that every reconnect resyncs at once. Resync errors are logged, never
 * thrown (an event handler must not take the process down).
 */
export function createReconnectGuard(resync: () => Promise<void>, log: (msg: string, err?: unknown) => void = console.warn) {
    let initialised = false
    let reconnectSeen = false
    const run = async () => {
        try {
            await resync()
        } catch (err) {
            log("[Bridge] resync after reconnect failed:", err)
        }
    }
    return {
        onReconnected: async (): Promise<void> => {
            if (!initialised) {
                reconnectSeen = true
                return
            }
            await run()
        },
        markInitialised: async (): Promise<void> => {
            initialised = true
            if (reconnectSeen) {
                reconnectSeen = false
                await run()
            }
        },
    }
}
