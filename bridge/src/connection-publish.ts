/**
 * W2 — publish desk connection changes as they happen.
 *
 * The X32 client's "disconnected" event used to only log, so a lost desk reached
 * Firestore on the next 60s heartbeat (after the 20s detection window). Every
 * command sent in that gap went into a dead socket. This wires both transitions
 * (loss and recovery) to an immediate, fire-and-forget publish. Only the active
 * (lease-holding) bridge speaks for `bridge.*`.
 */
import type { EventEmitter } from "events"

export function wireConnectionPublishing(
    x32: EventEmitter,
    opts: {
        isActive: () => boolean
        publish: (state: { socketAlive: boolean }) => Promise<void>
    },
): void {
    const send = (socketAlive: boolean) => {
        if (!opts.isActive()) return
        void opts.publish({ socketAlive }).catch(() => { /* publish is best-effort */ })
    }
    x32.on("disconnected", () => send(false))
    x32.on("reconnected", () => send(true))
}
