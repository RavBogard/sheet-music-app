import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { EventEmitter } from "events"

// ── Bridge honesty fixes: W2 immediate publish, W3 desk-off-at-boot, W5 multi-bus,
// W6 xremote renewal. (W1 and W4 are covered in honesty-transport.test.ts.)

const socketHandlers = new Map<string, (...args: unknown[]) => void>()
const mockSocket = {
    on: vi.fn((event: string, handler: (...args: unknown[]) => void) => {
        socketHandlers.set(event, handler)
        return mockSocket
    }),
    once: vi.fn(),
    bind: vi.fn((_port: number, cb: () => void) => cb()),
    send: vi.fn(),
    close: vi.fn(),
    address: vi.fn(() => ({ port: 12345 })),
}
vi.mock("dgram", () => ({ createSocket: vi.fn(() => mockSocket) }))
vi.mock("firebase-admin", () => ({
    apps: [{ name: "[DEFAULT]" }],
    firestore: vi.fn(() => ({})),
}))

import { X32Client } from "../x32-client"
import { ConfigManager } from "../config"
import { wireConnectionPublishing } from "../connection-publish"
import type { MonitorConfig } from "../types"

function xinfoBuffer(): Buffer {
    const a = Buffer.alloc(8); a.write("/xinfo", "ascii")
    const t = Buffer.alloc(8); t.write(",ssss", "ascii")
    const s1 = Buffer.alloc(16); s1.write("192.168.1.1", "ascii")
    const s2 = Buffer.alloc(4); s2.write("X32", "ascii")
    const s3 = Buffer.alloc(4); s3.write("X32", "ascii")
    const s4 = Buffer.alloc(8); s4.write("4.06", "ascii")
    return Buffer.concat([a, t, s1, s2, s3, s4])
}
const sentAddresses = () =>
    (mockSocket.send as ReturnType<typeof vi.fn>).mock.calls.map((c) => {
        const b = c[0] as Buffer
        return b.toString("ascii", 0, b.indexOf(0))
    })

describe("W2 — connection changes publish immediately", () => {
    it("publishes loss and recovery while active, nothing while standby", async () => {
        const x32 = new EventEmitter()
        const publish = vi.fn(async () => {})
        let active = true
        wireConnectionPublishing(x32, { isActive: () => active, publish })
        x32.emit("disconnected")
        x32.emit("reconnected")
        expect(publish.mock.calls.map((c) => (c as unknown[])[0])).toEqual([
            { socketAlive: false },
            { socketAlive: true },
        ])
        active = false
        x32.emit("disconnected")
        expect(publish).toHaveBeenCalledTimes(2)
    })

    it("a failing publish never throws into the event emitter", () => {
        const x32 = new EventEmitter()
        wireConnectionPublishing(x32, { isActive: () => true, publish: () => Promise.reject(new Error("boom")) })
        expect(() => x32.emit("disconnected")).not.toThrow()
    })
})

describe("W3 / W6 — X32Client with the desk off at boot, and /xremote renewal", () => {
    beforeEach(() => {
        vi.useFakeTimers()
        socketHandlers.clear()
        ;(mockSocket.send as ReturnType<typeof vi.fn>).mockClear()
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it("starts the keepalive/reconnect loop even when the first connect times out, then recovers", async () => {
        const client = new X32Client({ address: "192.168.1.1", port: 10023 })
        const reconnected = vi.fn()
        client.on("reconnected", reconnected)

        const p = client.connect().catch((e: Error) => e)
        await vi.advanceTimersByTimeAsync(5000)
        expect(await p).toBeInstanceOf(Error)
        expect(client.isConnected()).toBe(false)

        // Loops are running: /xremote is renewed on its interval despite no connection.
        ;(mockSocket.send as ReturnType<typeof vi.fn>).mockClear()
        await vi.advanceTimersByTimeAsync(9000)
        expect(sentAddresses()).toContain("/xremote")

        // Health check notices "not connected, nothing retrying" and probes /xinfo.
        await vi.advanceTimersByTimeAsync(6000)
        expect(sentAddresses().filter((a) => a === "/xinfo").length).toBeGreaterThan(0)

        // Failed attempts do not leave their one-shot listeners behind (at most the
        // attempt currently waiting for a reply is registered).
        await vi.advanceTimersByTimeAsync(30_000)
        expect(client.listenerCount("raw_message")).toBeLessThanOrEqual(1)

        // The desk is powered on: the next probe is answered -> reconnected is emitted
        // (so index.ts resyncs) and /xremote is renewed immediately.
        ;(mockSocket.send as ReturnType<typeof vi.fn>).mockClear()
        socketHandlers.get("message")!(xinfoBuffer())
        await vi.advanceTimersByTimeAsync(20_000)
        socketHandlers.get("message")!(xinfoBuffer())
        await vi.advanceTimersByTimeAsync(100)
        expect(client.isConnected()).toBe(true)
        expect(reconnected).toHaveBeenCalledTimes(1)
        client.disconnect()
    })

    it("renews /xremote well inside the X32's 10s expiry, and again right after a reconnect", async () => {
        const client = new X32Client({ address: "192.168.1.1", port: 10023 })
        const connecting = client.connect()
        socketHandlers.get("message")!(xinfoBuffer())
        await connecting
        ;(mockSocket.send as ReturnType<typeof vi.fn>).mockClear()

        await vi.advanceTimersByTimeAsync(8100)
        expect(sentAddresses()).toContain("/xremote")

        const c = client as unknown as { connected: boolean; attemptReconnect: () => Promise<void> }
        c.connected = false
        ;(mockSocket.send as ReturnType<typeof vi.fn>).mockClear()
        const r = c.attemptReconnect()
        await vi.advanceTimersByTimeAsync(10)
        socketHandlers.get("message")!(xinfoBuffer())
        await vi.advanceTimersByTimeAsync(10)
        await r
        expect(sentAddresses()).toContain("/xremote")
        client.disconnect()
    })
})

describe("W5 — a person on several buses can drive all of them", () => {
    function managerWith(busAssignments: MonitorConfig["busAssignments"]): ConfigManager {
        const cm = new ConfigManager()
        ;(cm as unknown as { config: MonitorConfig }).config = {
            bridgeUrl: "", x32Address: "x", x32Port: 1, monitorBuses: [1, 2, 3, 4], busAssignments,
        }
        return cm
    }
    const dan = { userId: "dan", userName: "Dan" }
    const sue = { userId: "sue", userName: "Sue" }

    it("returns every assigned bus, from single and array shapes, sorted", () => {
        const cm = managerWith({ "5": dan, "2": [sue, dan], "3": [sue], "4": null })
        expect(cm.getUserBuses("dan")).toEqual([2, 5])
        expect(cm.getUserBuses("sue")).toEqual([2, 3])
        expect(cm.getUserBuses("nobody")).toEqual([])
    })

    it("isAuthorized still true for someone whose only bus is not the first", () => {
        const cm = managerWith({ "1": [sue], "3": [dan] })
        expect(cm.isAuthorized("dan")).toBe(true)
        expect(cm.isAuthorized("nobody")).toBe(false)
    })
})
