import { describe, it, expect, vi } from "vitest"
import { createReconnectGuard } from "../reconnect-guard"

describe("createReconnectGuard", () => {
    it("skips the resync before start-up finished, then resyncs once", async () => {
        const resync = vi.fn(async () => {})
        const g = createReconnectGuard(resync, () => {})
        await g.onReconnected()
        await g.onReconnected()
        expect(resync).not.toHaveBeenCalled()
        await g.markInitialised()
        expect(resync).toHaveBeenCalledTimes(1)
    })
    it("does not resync at initialisation when no reconnect was seen", async () => {
        const resync = vi.fn(async () => {})
        const g = createReconnectGuard(resync, () => {})
        await g.markInitialised()
        expect(resync).not.toHaveBeenCalled()
    })
    it("resyncs on every reconnect afterwards and swallows resync errors", async () => {
        const resync = vi.fn().mockRejectedValueOnce(new Error("x")).mockResolvedValue(undefined)
        const log = vi.fn()
        const g = createReconnectGuard(resync, log)
        await g.markInitialised()
        await expect(g.onReconnected()).resolves.toBeUndefined()
        await g.onReconnected()
        expect(resync).toHaveBeenCalledTimes(2)
        expect(log).toHaveBeenCalledTimes(1)
    })
})
