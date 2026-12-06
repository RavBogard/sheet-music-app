import { describe, it, expect, vi, beforeEach, afterEach } from "vitest"
import { EventEmitter } from "events"

// W1 (desk-silence published with every state write), W4 (command-listener
// canary) and W5 (multi-bus authorization) at the FirestoreTransport level.

const stateWrites: Array<Record<string, unknown>> = []
const canarySets: Array<{ id: string; data: Record<string, unknown> }> = []
const deletes: string[] = []
let listenerCount = 0
let unsubCount = 0
let commandCb: ((snap: { docChanges: () => unknown[] }) => void) | null = null
// When true, writing the canary doc makes the "listener" deliver it back.
let deliverCanary = true
let hangWrite = false
let nextId = 0

vi.mock("firebase-admin", () => {
    const pendingCollection = () => ({
        orderBy: () => ({
            onSnapshot: (cb: (snap: { docChanges: () => unknown[] }) => void) => {
                listenerCount++
                commandCb = cb
                return () => { unsubCount++ }
            },
        }),
        doc: () => {
            const id = `canary-${++nextId}`
            const ref = {
                id,
                set: (data: Record<string, unknown>) => {
                    canarySets.push({ id, data })
                    if (hangWrite) return new Promise<void>(() => {})
                    if (deliverCanary && commandCb) {
                        const cb = commandCb
                        queueMicrotask(() =>
                            cb({ docChanges: () => [{ type: "added", doc: { data: () => data, ref, createTime: { toMillis: () => Date.now() } } }] }),
                        )
                    }
                    return Promise.resolve()
                },
                delete: () => { deletes.push(id); return Promise.resolve() },
            }
            return ref
        },
        where: () => ({ limit: () => ({ get: () => Promise.resolve({ empty: true, size: 0, docs: [] }) }) }),
    })
    const firestore = Object.assign(
        vi.fn(() => ({
            doc: (path: string) => ({
                set: (data: Record<string, unknown>) => {
                    if (path === "monitor-live/state") stateWrites.push(data)
                    return Promise.resolve()
                },
            }),
            collection: (p: string) =>
                p === "monitor-live/commands/pending"
                    ? pendingCollection()
                    : p === "users"
                      ? { doc: () => ({ get: () => Promise.resolve({ exists: false, data: () => undefined }) }) }
                      : { where: () => ({ limit: () => ({ get: () => Promise.resolve({ empty: true, size: 0, docs: [] }) }) }) },
            batch: () => ({ delete: vi.fn(), update: vi.fn(), commit: () => Promise.resolve() }),
        })),
        { FieldValue: { serverTimestamp: () => "<server-ts>" } },
    )
    return { apps: [{ name: "[DEFAULT]" }], firestore }
})

import { FirestoreTransport } from "../firestore-transport"
import { publishActiveHeartbeat } from "../heartbeat-health"
import type { X32Client } from "../x32-client"
import type { ConfigManager } from "../config"

function makeX32(lastMessageAt: number) {
    const e = new EventEmitter() as unknown as Record<string, unknown>
    e.channels = []
    e.buses = []
    e.matrices = []
    e.getUnconfirmed = () => []
    e.isConnected = () => true
    e.syncFullState = vi.fn().mockResolvedValue(undefined)
    e.setBusFader = vi.fn()
    e.getLastMessageAt = () => lastMessageAt
    return e as unknown as X32Client
}
const config = (buses: number[]) =>
    ({ getUserBuses: () => buses, getConfig: () => ({ monitorBuses: [1, 2, 3, 4, 5] }) }) as unknown as ConfigManager

describe("transport honesty fixes", () => {
    beforeEach(() => {
        stateWrites.length = 0
        canarySets.length = 0
        deletes.length = 0
        listenerCount = 0
        unsubCount = 0
        commandCb = null
        deliverCanary = true
        hangWrite = false
        vi.useFakeTimers()
        vi.setSystemTime(new Date("2026-12-06T12:00:00Z"))
    })
    afterEach(() => {
        vi.useRealTimers()
    })

    it("W1: every state write says how long the desk has been silent, so rewriting a frozen cache cannot look fresh", async () => {
        const heard = Date.now() - 45_000
        const t = new FirestoreTransport(makeX32(heard), config([]))
        await t.writeFullState()
        expect(stateWrites[0].deskHeardAt).toBe(heard)
        expect(stateWrites[0].deskSilentMs).toBe(45_000)
        // A later write of the SAME cache carries a larger silence: age keeps growing.
        vi.advanceTimersByTime(10_000)
        await t.writeFullState()
        expect(stateWrites[1].deskSilentMs).toBe(55_000)
    })

    it("W1: a desk never heard from counts silence from process start, not from zero", async () => {
        const t = new FirestoreTransport(makeX32(0), config([]))
        vi.advanceTimersByTime(30_000)
        await t.writeFullState()
        expect(stateWrites[0].deskHeardAt).toBeNull()
        expect(stateWrites[0].deskSilentMs).toBe(30_000)
    })

    it("W4: a delivered canary is confirmed, deleted, and never treated as a command", async () => {
        const x32 = makeX32(Date.now())
        const t = new FirestoreTransport(x32, config([5]))
        t.start()
        const ok = await t.runCommandCanary(1000)
        expect(ok).toBe(true)
        const { sentAt, okAt } = t.getCommandCanary()
        expect(sentAt).toBeGreaterThan(0)
        expect(okAt).toBeGreaterThanOrEqual(sentAt)
        expect(deletes).toContain(canarySets[0].id)
        expect(canarySets[0].data.type).toBe("__canary")
        expect(canarySets[0].data.createdAt).toEqual(expect.any(Number))
        // Never reached the desk or the auth path.
        await vi.advanceTimersByTimeAsync(50)
        expect((x32 as unknown as { setBusFader: ReturnType<typeof vi.fn> }).setBusFader).not.toHaveBeenCalled()
        t.stop()
    })

    it("W4: a canary that never comes back fails, leaves okAt behind sentAt, and re-establishes the listener", async () => {
        deliverCanary = false
        const t = new FirestoreTransport(makeX32(Date.now()), config([]))
        t.start()
        expect(listenerCount).toBe(1)
        const p = t.runCommandCanary(1000)
        await vi.advanceTimersByTimeAsync(1100)
        expect(await p).toBe(false)
        const { sentAt, okAt } = t.getCommandCanary()
        expect(sentAt).toBeGreaterThan(okAt)
        expect(unsubCount).toBe(1)
        expect(listenerCount).toBe(2)
        t.stop()
    })

    it("W4: a standby bridge writes no canary", async () => {
        const t = new FirestoreTransport(makeX32(Date.now()), config([]), () => false)
        t.start()
        expect(await t.runCommandCanary(1000)).toBe(true)
        expect(canarySets).toHaveLength(0)
        t.stop()
    })

    it("W5: a person on buses 2 and 5 can drive bus 5 (not just their first), but not bus 3", async () => {
        const x32 = makeX32(Date.now())
        const t = new FirestoreTransport(x32, config([2, 5]))
        t.start()
        const mk = (id: string, busIndex: number) => ({
            type: "added",
            doc: {
                data: () => ({ type: "set_bus_master", busIndex, value: 0.2, uid: "dan", createdAt: Date.now() }),
                ref: { id, path: `monitor-live/commands/pending/${id}` },
                createTime: { toMillis: () => Date.now() },
            },
        })
        commandCb!({ docChanges: () => [mk("c5", 5), mk("c3", 3)] })
        await vi.advanceTimersByTimeAsync(50)
        const fader = (x32 as unknown as { setBusFader: ReturnType<typeof vi.fn> }).setBusFader
        expect(fader).toHaveBeenCalledWith(5, 0.2)
        expect(fader).not.toHaveBeenCalledWith(3, expect.anything())
        t.stop()
    })

    it("canary overlap: concurrent runs share one doc and one result (no false 'not landing')", async () => {
        const t = new FirestoreTransport(makeX32(Date.now()), config([]))
        t.start()
        const [a, b] = await Promise.all([t.runCommandCanary(1000), t.runCommandCanary(1000)])
        expect(a).toBe(true)
        expect(b).toBe(true)
        expect(canarySets).toHaveLength(1)
        const { sentAt, okAt } = t.getCommandCanary()
        expect(okAt).toBeGreaterThanOrEqual(sentAt)
        t.stop()
    })

    it("canary overlap: a second call during a stalled first still gets the first's verdict", async () => {
        deliverCanary = false
        const t = new FirestoreTransport(makeX32(Date.now()), config([]))
        t.start()
        const first = t.runCommandCanary(1000)
        await vi.advanceTimersByTimeAsync(500)
        const second = t.runCommandCanary(1000)
        await vi.advanceTimersByTimeAsync(600)
        expect(await first).toBe(false)
        expect(await second).toBe(false)
        expect(canarySets).toHaveLength(1)
        t.stop()
    })

    it("canary is bounded as a whole: a write that never resolves still returns false", async () => {
        const t = new FirestoreTransport(makeX32(Date.now()), config([]))
        t.start()
        hangWrite = true
        const p = t.runCommandCanary(1000)
        await vi.advanceTimersByTimeAsync(1100)
        expect(await p).toBe(false)
        t.stop()
    })

    it("listener restart is single-flight: restarting during a pending error-retry leaves one live subscription", async () => {
        deliverCanary = false
        const t = new FirestoreTransport(makeX32(Date.now()), config([]))
        t.start()
        expect(listenerCount).toBe(1)
        const p = t.runCommandCanary(100)
        await vi.advanceTimersByTimeAsync(200)
        await p
        // restart unsubscribed the old one before subscribing the new one
        expect(listenerCount - unsubCount).toBe(1)
        t.stop()
    })

    it("heartbeat samples desk health AFTER the canary wait, so a drop during it is published", async () => {
        let connected = true
        const published: Array<{ socketAlive: boolean; healthy: boolean }> = []
        await publishActiveHeartbeat({
            runCommandCanary: async () => { connected = false; return false },
            isConnected: () => connected,
            getStateAgeMs: () => 1000,
            stateLivenessMs: 30_000,
            publish: async (h) => { published.push(h) },
        })
        expect(published).toEqual([{ socketAlive: false, healthy: false }])
    })
})
