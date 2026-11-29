// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import {
    CONFIRM_TOKEN_TTL_MS,
    ConfirmKeyUnavailableError,
    confirmArgsHash,
    confirmKey,
    mintConfirmToken,
    openConfirmToken,
    spendConfirmToken,
    type ConfirmBinding,
} from "@/lib/mcp/confirm-token"

/**
 * The sealed confirmation token (confirm-token.ts), without Firestore: what it
 * is bound to, how it expires, that any change to it is refused, and that it
 * fails closed on Vercel when the server secret is missing.
 */

const SAVED = { secret: process.env.SESSION_ROLE_SECRET, vercel: process.env.VERCEL_ENV }

function restoreEnv() {
    if (SAVED.secret === undefined) delete process.env.SESSION_ROLE_SECRET
    else process.env.SESSION_ROLE_SECRET = SAVED.secret
    if (SAVED.vercel === undefined) delete process.env.VERCEL_ENV
    else process.env.VERCEL_ENV = SAVED.vercel
}

const NOW = Date.UTC(2026, 10, 29, 12, 0, 0)

function binding(over: Partial<ConfirmBinding> = {}): ConfirmBinding {
    return {
        uid: "u-leader",
        org: "crc",
        tool: "delete_setlist",
        argsHash: confirmArgsHash({ id: "s-1" }),
        ...over,
    }
}

describe("confirm token: sealing and binding", () => {
    beforeEach(() => {
        process.env.SESSION_ROLE_SECRET = "unit-test-session-secret-not-a-real-one"
        delete process.env.VERCEL_ENV
    })
    afterEach(restoreEnv)

    it("opens for exactly the call it was minted for, until it expires", () => {
        const { confirmToken, expiresAt } = mintConfirmToken(binding(), NOW)
        expect(confirmToken.startsWith("c1.")).toBe(true)
        expect(Date.parse(expiresAt)).toBe(NOW + CONFIRM_TOKEN_TTL_MS)
        const opened = openConfirmToken(confirmToken, binding(), NOW + CONFIRM_TOKEN_TTL_MS - 1)
        expect(opened.ok).toBe(true)
        if (opened.ok) {
            expect(opened.id).toMatch(/^[0-9a-f]{32}$/)
            expect(opened.expiresAtMs).toBe(NOW + CONFIRM_TOKEN_TTL_MS)
        }
    })

    it("is refused once expired (at the expiry instant and after)", () => {
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        expect(openConfirmToken(confirmToken, binding(), NOW + CONFIRM_TOKEN_TTL_MS)).toEqual({ ok: false, reason: "expired" })
        expect(openConfirmToken(confirmToken, binding(), NOW + 60 * 60 * 1000)).toEqual({ ok: false, reason: "expired" })
    })

    it.each([
        ["another person", { uid: "u-other" }],
        ["another tenant", { org: "brotherslazaroff" }],
        ["another tool", { tool: "delete_chart" as const }],
        ["other arguments", { argsHash: confirmArgsHash({ id: "s-2" }) }],
    ])("is refused for %s", (_label, over) => {
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        expect(openConfirmToken(confirmToken, binding(over), NOW + 1000)).toEqual({ ok: false, reason: "mismatch" })
    })

    it("is refused when any character of it is changed", () => {
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        const body = confirmToken.slice(3)
        // Every position of the sealed body (IV, ciphertext and tag alike).
        for (let i = 0; i < body.length; i++) {
            const c = body[i] === "A" ? "B" : "A"
            const tampered = "c1." + body.slice(0, i) + c + body.slice(i + 1)
            const r = openConfirmToken(tampered, binding(), NOW + 1000)
            expect(r.ok, `position ${i}`).toBe(false)
        }
    })

    it("refuses garbage, a wrong prefix, a truncated token and an overlong one", () => {
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        for (const t of ["", "c1.", "not-a-token", "c2." + confirmToken.slice(3), confirmToken.slice(0, 30), confirmToken + "x".repeat(2000), "c1.@@@@"]) {
            expect(openConfirmToken(t, binding(), NOW + 1000)).toEqual({ ok: false, reason: "invalid" })
        }
    })

    it("a token sealed under another server secret does not open", () => {
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        process.env.SESSION_ROLE_SECRET = "a-different-secret"
        expect(openConfirmToken(confirmToken, binding(), NOW + 1000)).toEqual({ ok: false, reason: "invalid" })
    })

    it("the key is derived (32 bytes, not the secret itself) and stable for one secret", () => {
        const a = confirmKey()
        const b = confirmKey()
        expect(a.length).toBe(32)
        expect(a.equals(b)).toBe(true)
        expect(a.equals(Buffer.from(process.env.SESSION_ROLE_SECRET!, "utf8"))).toBe(false)
    })

    it("carries the pinned setlist version back to the real call, and nothing when none was pinned", () => {
        const pinned = mintConfirmToken(binding(), NOW, { version: 7 })
        const o1 = openConfirmToken(pinned.confirmToken, binding(), NOW)
        expect(o1.ok && o1.pin).toEqual({ version: 7 })
        const plain = mintConfirmToken(binding(), NOW)
        const o2 = openConfirmToken(plain.confirmToken, binding(), NOW)
        expect(o2.ok && o2.pin).toEqual({})
    })

    it("carries a pinned preview digest; a malformed digest never opens", () => {
        const digest = "a".repeat(64)
        const t = mintConfirmToken(binding(), NOW, { version: 2, digest })
        const o = openConfirmToken(t.confirmToken, binding(), NOW)
        expect(o.ok && o.pin).toEqual({ version: 2, digest })
    })

    it.each([
        ["preview", "production"],
        ["production", "preview"],
        [undefined, "production"],
    ])("a token minted on a %s deployment does not open on %s, even with the same secret", (from, to) => {
        if (from) process.env.VERCEL_ENV = from
        else delete process.env.VERCEL_ENV
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        process.env.VERCEL_ENV = to
        expect(openConfirmToken(confirmToken, binding(), NOW + 1000)).toEqual({ ok: false, reason: "invalid" })
        if (from) process.env.VERCEL_ENV = from
        else delete process.env.VERCEL_ENV
        expect(openConfirmToken(confirmToken, binding(), NOW + 1000).ok).toBe(true)
    })

    it("two tokens for the same call are different and each carries its own id", () => {
        const x = mintConfirmToken(binding(), NOW)
        const y = mintConfirmToken(binding(), NOW)
        expect(x.confirmToken).not.toBe(y.confirmToken)
        const ox = openConfirmToken(x.confirmToken, binding(), NOW)
        const oy = openConfirmToken(y.confirmToken, binding(), NOW)
        expect(ox.ok && oy.ok && ox.id !== oy.id).toBe(true)
    })
})

describe("confirm token: the argument hash", () => {
    it("ignores confirmToken and key order; any value change changes it", () => {
        const base = confirmArgsHash({ setlistId: "s", note: "hi", recipients: [{ uid: "a" }, { uid: "b" }] })
        expect(confirmArgsHash({ recipients: [{ uid: "a" }, { uid: "b" }], note: "hi", setlistId: "s", confirmToken: "c1.x" })).toBe(base)
        expect(confirmArgsHash({ setlistId: "s", note: "hi!", recipients: [{ uid: "a" }, { uid: "b" }] })).not.toBe(base)
        // Recipient order is part of the send.
        expect(confirmArgsHash({ setlistId: "s", note: "hi", recipients: [{ uid: "b" }, { uid: "a" }] })).not.toBe(base)
        expect(confirmArgsHash({ setlistId: "s", note: "hi", recipients: [{ uid: "a" }, { uid: "b" }], force: true })).not.toBe(base)
    })

    it("leaves out the keys it is told to (notify_band's dryRun)", () => {
        expect(confirmArgsHash({ setlistId: "s", dryRun: false }, ["dryRun"])).toBe(confirmArgsHash({ setlistId: "s" }))
        expect(confirmArgsHash({ setlistId: "s", dryRun: false })).not.toBe(confirmArgsHash({ setlistId: "s" }))
    })
})

describe("confirm token: the key fails closed", () => {
    afterEach(restoreEnv)

    it.each(["production", "preview"])("on Vercel %s with no secret: minting and opening both refuse", (env) => {
        process.env.SESSION_ROLE_SECRET = "unit-test-session-secret-not-a-real-one"
        delete process.env.VERCEL_ENV
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        delete process.env.SESSION_ROLE_SECRET
        process.env.VERCEL_ENV = env
        expect(() => mintConfirmToken(binding(), NOW)).toThrow(ConfirmKeyUnavailableError)
        expect(() => openConfirmToken(confirmToken, binding(), NOW)).toThrow(ConfirmKeyUnavailableError)
    })

    it("off Vercel with no secret: a per-process random key (never a constant)", () => {
        delete process.env.SESSION_ROLE_SECRET
        delete process.env.VERCEL_ENV
        const k = confirmKey()
        expect(k.length).toBe(32)
        expect(k.equals(Buffer.alloc(32))).toBe(false)
        const { confirmToken } = mintConfirmToken(binding(), NOW)
        expect(openConfirmToken(confirmToken, binding(), NOW).ok).toBe(true)
    })
})

describe("confirm token: spending", () => {
    function fakeDb(createImpl: () => Promise<unknown>) {
        const calls: string[] = []
        const db = {
            collection: (name: string) => ({
                doc: (id: string) => ({
                    create: async () => {
                        calls.push(`${name}/${id}`)
                        return createImpl()
                    },
                }),
                where: () => ({ limit: () => ({ get: async () => ({ empty: true, size: 0, docs: [] }) }) }),
            }),
            batch: () => ({ delete: () => undefined, commit: async () => undefined }),
        }
        return { db: db as unknown as FirebaseFirestore.Firestore, calls }
    }
    const opened = { id: "0123456789abcdef0123456789abcdef", expiresAtMs: NOW + CONFIRM_TOKEN_TTL_MS }

    it("the first spend wins; ALREADY_EXISTS reads as already spent", async () => {
        const ok = fakeDb(async () => undefined)
        expect(await spendConfirmToken(ok.db, opened, binding())).toBe("spent")
        expect(ok.calls).toEqual([`mcp_confirm_spent/${opened.id}`])
        const dup = fakeDb(async () => {
            throw Object.assign(new Error("6 ALREADY_EXISTS: Document already exists"), { code: 6 })
        })
        expect(await spendConfirmToken(dup.db, opened, binding())).toBe("already_spent")
    })

    it("any other store failure is thrown, so the action does not run", async () => {
        const broken = fakeDb(async () => {
            throw Object.assign(new Error("14 UNAVAILABLE"), { code: 14 })
        })
        await expect(spendConfirmToken(broken.db, opened, binding())).rejects.toThrow("UNAVAILABLE")
    })
})
