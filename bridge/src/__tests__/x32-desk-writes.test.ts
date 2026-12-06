import { describe, it, expect, vi } from "vitest"
import { buildOSCMessage, parseOSCMessage } from "./x32-mock-server"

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

import { X32Client } from "../x32-client"

function lastSent() {
    const calls = (mockSocket.send as ReturnType<typeof vi.fn>).mock.calls
    return parseOSCMessage(calls[calls.length - 1][0] as Buffer)!
}

describe("X32Client desk-sync writes", () => {
    const client = new X32Client({ address: "127.0.0.1", port: 10023 })

    it("writes names as OSC strings on the config addresses", () => {
        client.setChannelName(7, "Sarah Vox")
        expect(lastSent().address).toBe("/ch/07/config/name")
        expect(lastSent().args[0]).toMatchObject({ type: "s", value: "Sarah Vox" })
        client.setBusName(5, "Horn")
        expect(lastSent().address).toBe("/bus/05/config/name")
    })

    it("writes colours as an int clamped to 0-15", () => {
        client.setChannelColor(1, 3)
        expect(lastSent().address).toBe("/ch/01/config/color")
        expect(lastSent().args[0]).toMatchObject({ type: "i", value: 3 })
        client.setBusColor(2, 99)
        expect(lastSent().address).toBe("/bus/02/config/color")
        expect(lastSent().args[0]).toMatchObject({ type: "i", value: 15 })
    })

    it("an inbound channel colour reaches the state mirror", () => {
        const ch = { index: 4, name: "x", color: 0 }
        ;(client as unknown as { channels: unknown[] }).channels = [ch]
        socketHandlers.get("message")!(buildOSCMessage("/ch/04/config/color", [{ type: "i", value: 9 }]))
        expect(ch.color).toBe(9)
    })

    it("a send read with no numeric argument is unread, never level 0 or off", async () => {
        const lvl = client.querySendLevel(1, 5)
        socketHandlers.get("message")!(buildOSCMessage("/ch/01/mix/05/level", []))
        await expect(lvl).rejects.toThrow(/Bad reply/)
        const on = client.querySendOn(1, 5)
        socketHandlers.get("message")!(buildOSCMessage("/ch/01/mix/05/on", [{ type: "s", value: "x" }]))
        await expect(on).rejects.toThrow(/Bad reply/)
        const ok = client.querySendLevel(1, 5)
        socketHandlers.get("message")!(buildOSCMessage("/ch/01/mix/05/level", [{ type: "f", value: 0.25 }]))
        await expect(ok).resolves.toBeCloseTo(0.25, 3)
    })
})
