import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore } from "firebase-admin/firestore"

// Every channel notify_band can reach is mocked, so "sent nothing" is countable.
const sent = vi.hoisted(() => ({
    email: vi.fn().mockResolvedValue({ sent: 1, failed: 0, errors: [], messageIds: [] }),
    push: vi.fn().mockResolvedValue({ sent: 1, failed: 0 }),
    sms: vi.fn().mockResolvedValue(undefined),
    usage: vi.fn().mockResolvedValue({ recorded: 0, skipped: 0 }),
    storageDelete: vi.fn().mockResolvedValue({ deleted: true }),
    rateLimit: vi.fn().mockResolvedValue(null),
}))
vi.mock("@/lib/email", () => ({ emailAllMembers: (...a: unknown[]) => sent.email(...a) }))
vi.mock("@/lib/push-send", () => ({ sendPushToUsers: (...a: unknown[]) => sent.push(...a) }))
vi.mock("@/lib/sms", () => ({ sendSMS: (...a: unknown[]) => sent.sms(...a) }))
vi.mock("@/lib/song-usage", () => ({ recordSongUsage: (...a: unknown[]) => sent.usage(...a) }))
vi.mock("@/lib/rate-limit", () => ({ checkUserRateLimit: (...a: unknown[]) => sent.rateLimit(...a) }))
vi.mock("@/lib/file-fetcher", () => ({
    getChartHealth: vi.fn().mockResolvedValue({ status: "ok", source: "firebase-storage" }),
    fetchFileById: vi.fn(),
}))
vi.mock("@/lib/library/safely-delete-library-object", () => ({
    safelyDeleteLibraryObject: (...a: unknown[]) => sent.storageDelete(...a),
}))

import {
    confirmedNotifyBand,
    confirmedDeleteSetlist,
    confirmedDeleteChart,
    confirmedDeleteTemplate,
    confirmedDeleteContact,
} from "../tools/confirm-actions"
import { CONFIRM_SPENT_COLLECTION, CONFIRM_TOKEN_TTL_MS } from "../confirm-token"
import { publishSetlist } from "../tools/setlist-publish"
import { deleteChart } from "../tools/library-upload"
import { deleteTemplate } from "../tools/templates"
import { deleteContact } from "../tools/contacts"
import { mirrorLegacyRoles } from "@/test-stubs/mirror-legacy-roles"

/**
 * The server-enforced yes, against the Firestore emulator, on BOTH tenants:
 * a preview writes and sends nothing; a valid token runs the action once; a
 * replayed, expired, tampered token, or one presented by another person, in
 * another tenant, on another tool or with other arguments is refused and
 * runs nothing; a concurrent double call runs the action once; and with the
 * server secret missing in production nothing runs at all.
 */

const ADMIN = "conf-admin"
const OTHER_ADMIN = "conf-admin-2"
const MUSICIAN = "conf-musician"
const NEWBIE = "conf-newbie"
const TENANTS = ["crc", "brotherslazaroff"] as const
type Tenant = (typeof TENANTS)[number]
const OTHER: Record<Tenant, Tenant> = { crc: "brotherslazaroff", brotherslazaroff: "crc" }

type Any = Record<string, unknown>

function code(r: unknown): string | undefined {
    const e = r as { ok?: boolean; error?: { machine_code?: string } }
    return e && e.ok === false && e.error ? e.error.machine_code : undefined
}

function tokenOf(r: unknown): string {
    const p = r as { ok?: boolean; confirmationRequired?: boolean; done?: boolean; confirmToken?: string; expiresAt?: string }
    expect(p.ok, JSON.stringify(r).slice(0, 400)).toBe(true)
    expect(p.confirmationRequired).toBe(true)
    expect(p.done).toBe(false)
    expect(typeof p.confirmToken).toBe("string")
    expect(Date.parse(p.expiresAt!)).toBeGreaterThan(Date.now())
    return p.confirmToken!
}

const SAVED_ENV = { secret: process.env.SESSION_ROLE_SECRET, vercel: process.env.VERCEL_ENV }

describe("confirmed MCP actions (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-mcp-confirm" })
        process.env.SESSION_ROLE_SECRET = "emulator-test-session-secret-not-real"
        delete process.env.VERCEL_ENV
    })

    afterAll(async () => {
        if (SAVED_ENV.secret === undefined) delete process.env.SESSION_ROLE_SECRET
        else process.env.SESSION_ROLE_SECRET = SAVED_ENV.secret
        if (SAVED_ENV.vercel === undefined) delete process.env.VERCEL_ENV
        else process.env.VERCEL_ENV = SAVED_ENV.vercel
        await deleteApp(app)
    })

    afterEach(() => {
        process.env.SESSION_ROLE_SECRET = "emulator-test-session-secret-not-real"
        delete process.env.VERCEL_ENV
    })

    beforeEach(async () => {
        for (const m of Object.values(sent)) m.mockClear()
        for (const col of [
            "users",
            "memberships",
            "setlists",
            "tracks",
            "contacts",
            "setlistTemplates",
            "library_index",
            "songs",
            "mcp_write_receipts",
            CONFIRM_SPENT_COLLECTION,
        ]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        for (const uid of [ADMIN, OTHER_ADMIN, MUSICIAN, NEWBIE]) {
            const n = await db().collection("users").doc(uid).collection("notifications").get()
            await Promise.all(n.docs.map((d) => d.ref.delete()))
        }
        await db().collection("users").doc(ADMIN).set({ role: "admin", email: "admin@example.test", displayName: "Admin" })
        await db().collection("users").doc(OTHER_ADMIN).set({ role: "admin", email: "admin2@example.test", displayName: "Admin Two" })
        await db().collection("users").doc(MUSICIAN).set({
            role: "musician",
            email: "player@example.test",
            displayName: "Player",
            musicianProfile: { phone: "+15550000000", notificationPreferences: { sms: true } },
        })
        // Everyone is a member of both tenants, so only the token decides.
        await mirrorLegacyRoles(db(), { allRoles: true })
        // ...except NEWBIE, an account that is not (yet) a member anywhere.
        await db().collection("users").doc(NEWBIE).set({ role: "musician", email: "newbie@example.test", displayName: "Newbie" })
        for (const t of TENANTS) {
            await db().collection("memberships").doc(`${t}__${NEWBIE}`).set({ uid: NEWBIE, tenantId: t, role: "denied" })
        }
    })

    async function seedSetlist(org: Tenant, id = `s-${org}`): Promise<string> {
        await db().collection("setlists").doc(id).set({ name: `Set for ${org}`, ownerId: ADMIN, orgId: org, trackCount: 2, version: 4 })
        await db().collection("tracks").doc(`${id}-t1`).set({ setlistId: id, order: 0, type: "song", title: "Song One", fileId: `f-${id}-1`, orgId: org })
        await db().collection("tracks").doc(`${id}-t2`).set({ setlistId: id, order: 1, type: "header", title: "Part Two", orgId: org })
        return id
    }

    async function spentCount(): Promise<number> {
        return (await db().collection(CONFIRM_SPENT_COLLECTION).get()).size
    }

    async function notificationsFor(uid: string): Promise<number> {
        return (await db().collection("users").doc(uid).collection("notifications").get()).size
    }

    function nothingSent() {
        expect(sent.email).not.toHaveBeenCalled()
        expect(sent.push).not.toHaveBeenCalled()
        expect(sent.sms).not.toHaveBeenCalled()
    }

    describe.each(TENANTS)("tenant %s", (org) => {
        const recipients = [{ uid: MUSICIAN }, { name: "Guest Player", email: "guest@example.test" }]

        // ── notify_band ─────────────────────────────────────────────────────

        it("notify_band: the preview says who and what, and sends and writes nothing", async () => {
            const id = await seedSetlist(org)
            const r = (await confirmedNotifyBand(ADMIN, { setlistId: id, recipients, note: "Bring stands" }, org)) as Any
            tokenOf(r)
            expect(String(r.message)).toMatch(/^Nothing has happened yet/)
            const preview = r.preview as Any
            expect(preview.recipientCount).toBe(2)
            const outgoing = preview.outgoing as Any
            expect((outgoing.email as Any).recipientCount).toBe(2)
            expect((outgoing.email as Any).note).toBe("Bring stands")
            expect((outgoing.sms as Any).recipientCount).toBe(1)
            expect(outgoing.inApp).not.toBeNull()

            nothingSent()
            expect(await notificationsFor(MUSICIAN)).toBe(0)
            const s = (await db().collection("setlists").doc(id).get()).data()!
            expect(s.lastNotifiedAt).toBeUndefined()
            expect(s.version).toBe(4)
            expect(await spentCount()).toBe(0)
        })

        it("notify_band: a valid token sends once; the same token again is refused and sends nothing", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))

            const done = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            expect(code(done)).toBeUndefined()
            expect(done.dryRun).toBe(false)
            expect(sent.email).toHaveBeenCalledTimes(1)
            expect(sent.push).toHaveBeenCalledTimes(1)
            expect(await notificationsFor(MUSICIAN)).toBe(1)
            expect((await db().collection("setlists").doc(id).get()).data()!.lastNotifiedAt).toBeDefined()

            const again = await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)
            expect(code(again)).toBe("confirm_token_used")
            expect((again as Any).hint).toMatch(/lastNotifiedAt/)
            expect(sent.email).toHaveBeenCalledTimes(1)
            expect(await notificationsFor(MUSICIAN)).toBe(1)
        })

        it("notify_band: a concurrent double call with one token sends once", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const results = await Promise.all([
                confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org),
                confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org),
                confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org),
            ])
            expect(results.filter((x) => code(x) === undefined)).toHaveLength(1)
            expect(results.filter((x) => code(x) === "confirm_token_used")).toHaveLength(2)
            expect(sent.email).toHaveBeenCalledTimes(1)
            expect(await notificationsFor(MUSICIAN)).toBe(1)
        })

        it("notify_band: changed arguments, another person, another tenant or another tool are refused", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))

            expect(code(await confirmedNotifyBand(ADMIN, { ...args, note: "added later", confirmToken: token }, org))).toBe("confirm_token_mismatch")
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, recipients: [...recipients, { name: "Extra", email: "x@example.test" }], confirmToken: token }, org))).toBe("confirm_token_mismatch")
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, force: true, confirmToken: token }, org))).toBe("confirm_token_mismatch")
            expect(code(await confirmedNotifyBand(OTHER_ADMIN, { ...args, confirmToken: token }, org))).toBe("confirm_token_mismatch")
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, OTHER[org]))).toBe("confirm_token_mismatch")
            expect(code(await confirmedDeleteSetlist(ADMIN, { id, confirmToken: token }, org))).toBe("confirm_token_mismatch")

            nothingSent()
            expect((await db().collection("setlists").doc(id).get()).exists).toBe(true)
            expect(await spentCount()).toBe(0)
            // The refused attempts did not use the token up: the right call still works.
            const done = await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)
            expect(code(done)).toBeUndefined()
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        it("notify_band and delete_setlist: a setlist edited after the preview is refused (stale_version), nothing sent or deleted", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const notifyToken = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const deleteToken = tokenOf(await confirmedDeleteSetlist(ADMIN, { id }, org))
            // Someone edits the setlist after the person saw the previews.
            await db().collection("setlists").doc(id).update({ version: 5, name: "Renamed" })
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, confirmToken: notifyToken }, org))).toBe("stale_version")
            expect(code(await confirmedDeleteSetlist(ADMIN, { id, confirmToken: deleteToken }, org))).toBe("stale_version")
            nothingSent()
            expect((await db().collection("setlists").doc(id).get()).exists).toBe(true)
            // A fresh preview sees the new state and its token works.
            const fresh = tokenOf(await confirmedDeleteSetlist(ADMIN, { id }, org))
            expect(code(await confirmedDeleteSetlist(ADMIN, { id, confirmToken: fresh }, org))).toBeUndefined()
            expect((await db().collection("setlists").doc(id).get()).exists).toBe(false)
        })

        it("notify_band: an expired token is refused and sends nothing", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const later = Date.now() + CONFIRM_TOKEN_TTL_MS + 1000
            const clock = vi.spyOn(Date, "now").mockReturnValue(later)
            const r = await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)
            clock.mockRestore()
            expect(code(r)).toBe("confirm_token_expired")
            nothingSent()
            expect(await spentCount()).toBe(0)
        })

        it("notify_band: a tampered token is refused and sends nothing", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const i = 20
            const tampered = token.slice(0, i) + (token[i] === "A" ? "B" : "A") + token.slice(i + 1)
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, confirmToken: tampered }, org))).toBe("confirm_token_invalid")
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, confirmToken: "c1.made-up" }, org))).toBe("confirm_token_invalid")
            nothingSent()
        })

        it("notify_band: every check of the real send runs on the preview (no recipients → refused, no token)", async () => {
            const id = await seedSetlist(org)
            const r = await confirmedNotifyBand(ADMIN, { setlistId: id }, org)
            expect(code(r)).toBe("recipients_required")
            expect((r as Any).confirmToken).toBeUndefined()
            // Another tenant's setlist is not found, exactly as on the real call.
            const foreign = await seedSetlist(OTHER[org], `s-foreign-${org}`)
            expect(code(await confirmedNotifyBand(ADMIN, { setlistId: foreign, recipients }, org))).toBe("setlist_not_found")
            // A non-leader is refused before anything else.
            expect(code(await confirmedNotifyBand(MUSICIAN, { setlistId: id, recipients }, org))).toBe("forbidden_role")
            nothingSent()
        })

        it("notify_band: dryRun is unchanged — it looks, sends nothing, needs no token and does not spend one", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const dry = (await confirmedNotifyBand(ADMIN, { ...args, dryRun: true, confirmToken: token }, org)) as Any
            expect(dry.dryRun).toBe(true)
            expect(dry.confirmToken).toBeUndefined()
            // Default audience still derivable on a dryRun.
            const dryDefault = (await confirmedNotifyBand(ADMIN, { setlistId: id, dryRun: true }, org)) as Any
            expect(dryDefault.dryRun).toBe(true)
            nothingSent()
            expect(await spentCount()).toBe(0)
            // dryRun is not part of what the token is bound to: dryRun:false sends with it.
            const done = await confirmedNotifyBand(ADMIN, { ...args, dryRun: false, confirmToken: token }, org)
            expect(code(done)).toBeUndefined()
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        it("notify_band: a transport retry of a confirmed send with its idempotencyKey gets the receipt back and sends nothing more", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients, idempotencyKey: "retry-key-1" }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const first = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            expect(first.replayed).toBe(false)
            const retry = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            expect(code(retry)).toBeUndefined()
            expect(retry.replayed).toBe(true)
            expect(retry.receiptId).toBe(first.receiptId)
            expect(sent.email).toHaveBeenCalledTimes(1)
            // The same key from another person does not replay their receipt.
            const theirs = tokenOf(await confirmedNotifyBand(OTHER_ADMIN, args, org))
            expect(theirs).not.toBe(token)
        })

        // ── the deletes ─────────────────────────────────────────────────────

        type DeleteCase = {
            tool: string
            seed: () => Promise<Any>
            call: (uid: string, args: Any, o: Tenant) => Promise<unknown>
            exists: (args: Any) => Promise<boolean>
            changed: (args: Any) => Any
        }

        const DELETES: DeleteCase[] = [
            {
                tool: "delete_setlist",
                seed: async () => ({ id: await seedSetlist(org), lastSeenVersion: 4 }),
                call: (uid, args, o) => confirmedDeleteSetlist(uid, args as { id: string }, o),
                exists: async (a) => (await db().collection("setlists").doc(String(a.id)).get()).exists,
                changed: (a) => ({ ...a, lastSeenVersion: undefined }),
            },
            {
                tool: "delete_chart",
                seed: async () => {
                    const fileId = `upload-conf-${org}`
                    await db().collection("library_index").doc(fileId).set({ title: "A Chart", orgId: org, collection: "uploads", uploadedBy: ADMIN, status: "active" })
                    await db().collection("songs").doc(fileId).set({ title: "A Chart", orgId: org })
                    return { fileId }
                },
                call: (uid, args, o) => confirmedDeleteChart(uid, args as { fileId: string }, o),
                exists: async (a) => (await db().collection("library_index").doc(String(a.fileId)).get()).exists,
                changed: (a) => ({ ...a, fileId: `${a.fileId}-other` }),
            },
            {
                tool: "delete_template",
                seed: async () => {
                    const templateId = `tpl-conf-${org}`
                    await db().collection("setlistTemplates").doc(templateId).set({ name: "Weekly", orgId: org, ownerId: ADMIN, tracks: [{ title: "Opening", type: "song" }] })
                    return { templateId }
                },
                call: (uid, args, o) => confirmedDeleteTemplate(uid, args as { templateId: string }, o),
                exists: async (a) => (await db().collection("setlistTemplates").doc(String(a.templateId)).get()).exists,
                changed: (a) => ({ ...a, templateId: `${a.templateId}-other` }),
            },
            {
                tool: "delete_contact",
                seed: async () => {
                    const id = `contact-conf-${org}`
                    await db().collection("contacts").doc(id).set({ name: "Sub Player", email: "sub@example.test", orgId: org, createdBy: ADMIN })
                    return { id }
                },
                call: (uid, args, o) => confirmedDeleteContact(uid, args as { id: string }, o),
                exists: async (a) => (await db().collection("contacts").doc(String(a.id)).get()).exists,
                changed: (a) => ({ ...a, id: `${a.id}-other` }),
            },
        ]

        describe.each(DELETES)("$tool", (c) => {
            it("the preview deletes nothing and says what would go", async () => {
                const args = await c.seed()
                const r = (await c.call(ADMIN, args, org)) as Any
                tokenOf(r)
                expect(r.tool).toBe(c.tool)
                expect(String(r.message)).toMatch(/^Nothing has happened yet/)
                expect(String((r.preview as Any).effect)).toMatch(/cannot be undone/)
                expect(await c.exists(args)).toBe(true)
                expect(await spentCount()).toBe(0)
                expect(sent.storageDelete).not.toHaveBeenCalled()
            })

            it("a valid token deletes once; replaying it is refused", async () => {
                const args = await c.seed()
                const token = tokenOf(await c.call(ADMIN, args, org))
                const done = await c.call(ADMIN, { ...args, confirmToken: token }, org)
                expect(code(done), JSON.stringify(done).slice(0, 300)).toBeUndefined()
                expect(await c.exists(args)).toBe(false)
                const again = await c.call(ADMIN, { ...args, confirmToken: token }, org)
                expect(code(again)).toBe("confirm_token_used")
            })

            it("another person, another tenant, changed arguments, an expired or a tampered token delete nothing", async () => {
                const args = await c.seed()
                const token = tokenOf(await c.call(ADMIN, args, org))
                expect(code(await c.call(OTHER_ADMIN, { ...args, confirmToken: token }, org))).toBe("confirm_token_mismatch")
                expect(code(await c.call(ADMIN, { ...args, confirmToken: token }, OTHER[org]))).toBe("confirm_token_mismatch")
                expect(code(await c.call(ADMIN, { ...c.changed(args), confirmToken: token }, org))).toBe("confirm_token_mismatch")
                const tampered = token.slice(0, -2) + (token.at(-2) === "A" ? "B" : "A") + token.slice(-1)
                expect(code(await c.call(ADMIN, { ...args, confirmToken: tampered }, org))).toBe("confirm_token_invalid")
                const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_TOKEN_TTL_MS + 1)
                const expired = await c.call(ADMIN, { ...args, confirmToken: token }, org)
                clock.mockRestore()
                expect(code(expired)).toBe("confirm_token_expired")
                expect(await c.exists(args)).toBe(true)
                expect(await spentCount()).toBe(0)
            })

            it("a concurrent double call deletes once", async () => {
                const args = await c.seed()
                const token = tokenOf(await c.call(ADMIN, args, org))
                const results = await Promise.all([
                    c.call(ADMIN, { ...args, confirmToken: token }, org),
                    c.call(ADMIN, { ...args, confirmToken: token }, org),
                ])
                expect(results.filter((x) => code(x) === undefined)).toHaveLength(1)
                expect(results.filter((x) => code(x) === "confirm_token_used")).toHaveLength(1)
                expect(await c.exists(args)).toBe(false)
                expect(await spentCount()).toBe(1)
            })

            it("a caller in the other tenant cannot preview it (not found / nothing to do) and gets no token", async () => {
                const args = await c.seed()
                const r = (await c.call(ADMIN, args, OTHER[org])) as Any
                expect(r.confirmToken).toBeUndefined()
                if (c.tool === "delete_template") expect(r).toEqual({ ok: true, templateId: args.templateId, deleted: false })
                else expect(code(r)).toMatch(/_not_found$/)
                expect(await c.exists(args)).toBe(true)
            })
        })

        it("delete_setlist: the preview lists the rows; a non-owner band leader is refused on the preview too", async () => {
            const id = await seedSetlist(org)
            const r = (await confirmedDeleteSetlist(ADMIN, { id }, org)) as Any
            const p = r.preview as Any
            expect(p.tracksDeleted).toBe(2)
            expect((p.tracks as Any[]).map((t) => t.title)).toEqual(["Song One", "Part Two"])
            await db().collection("memberships").doc(`${org}__${OTHER_ADMIN}`).set({ uid: OTHER_ADMIN, tenantId: org, role: "band_leader" })
            expect(code(await confirmedDeleteSetlist(OTHER_ADMIN, { id }, org))).toBe("forbidden_owner")
            expect(code(await confirmedDeleteSetlist(ADMIN, { id, lastSeenVersion: 3 }, org))).toBe("stale_version")
        })

        it("delete_chart: a chart a live setlist uses is refused on the preview, with no token", async () => {
            const id = await seedSetlist(org)
            const fileId = `f-${id}-1`
            await db().collection("library_index").doc(fileId).set({ title: "Song One", orgId: org, collection: "uploads", uploadedBy: ADMIN })
            const r = (await confirmedDeleteChart(ADMIN, { fileId }, org)) as Any
            expect(code(r)).toBe("chart_in_use")
            expect(r.confirmToken).toBeUndefined()
        })

        it("delete_template: an absent template needs no confirmation (idempotent no-op, no token)", async () => {
            const r = await confirmedDeleteTemplate(ADMIN, { templateId: "never-was" }, org)
            expect(r).toEqual({ ok: true, templateId: "never-was", deleted: false })
        })

        // ── the confirmed send must match the delivery set the preview showed ──

        it("notify_band: a named uid that will not be told is listed in the preview, with the reason", async () => {
            const id = await seedSetlist(org)
            const r = (await confirmedNotifyBand(ADMIN, { setlistId: id, recipients: [...recipients, { uid: NEWBIE }] }, org)) as Any
            tokenOf(r)
            const p = r.preview as Any
            expect(p.recipientCount).toBe(2)
            expect(p.dropped).toEqual([expect.objectContaining({ uid: NEWBIE, reason: "not_a_member", why: expect.stringMatching(/not a member/) })])
            expect(p.deliveryDigest).toBeUndefined()
            nothingSent()
        })

        it.each([
            ["someone named becomes a member", async () => {
                await db().collection("memberships").doc(`${org}__${NEWBIE}`).set({ uid: NEWBIE, tenantId: org, role: "musician" })
            }],
            ["a recipient's email changes", async () => {
                await db().collection("users").doc(MUSICIAN).update({ email: "player-new@example.test" })
            }],
            ["a recipient turns SMS off", async () => {
                await db().collection("users").doc(MUSICIAN).update({ "musicianProfile.notificationPreferences.sms": false })
            }],
        ])("notify_band: refused with recipients_changed when %s after the preview; nothing sent, token unspent", async (_label, change) => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients: [...recipients, { uid: NEWBIE }] }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            await change()
            const r = await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)
            expect(code(r)).toBe("recipients_changed")
            nothingSent()
            expect(await notificationsFor(MUSICIAN)).toBe(0)
            expect(await notificationsFor(NEWBIE)).toBe(0)
            expect(await spentCount()).toBe(0)
            expect((await db().collection("setlists").doc(id).get()).data()!.lastNotifiedAt).toBeUndefined()
        })

        it("notify_band: a used token says the action already ran, and points at checking before sending again", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)
            const r = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            expect(code(r)).toBe("confirm_token_used")
            const msg = (r.error as Any).message as string
            expect(msg).toMatch(/already used/)
            expect(msg).toMatch(/may have run, been refused, or still be running/)
            expect(msg).toMatch(/This call did nothing/)
            expect(msg).not.toMatch(/Nothing was done/)
            expect(String(r.hint)).toMatch(/lastNotifiedAt/)
            expect(String(r.hint)).toMatch(/idempotencyKey/)
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        it("notify_band: a late retry with an expired token and a completed idempotencyKey gets the receipt, not 'expired'", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients, idempotencyKey: "late-retry" }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const first = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_TOKEN_TTL_MS + 1000)
            const late = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            clock.mockRestore()
            expect(code(late)).toBeUndefined()
            expect(late.replayed).toBe(true)
            expect(late.receiptId).toBe(first.receiptId)
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        it("notify_band: a sender whose role is then set to denied cannot read the receipt back (spent or expired token)", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients, idempotencyKey: "role-revoked" }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            expect(code(await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org))).toBeUndefined()
            await db().collection("memberships").doc(`${org}__${ADMIN}`).set({ uid: ADMIN, tenantId: org, role: "denied" })
            const spent = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            expect(code(spent)).toBe("forbidden_role")
            expect(spent.recipients).toBeUndefined()
            const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + CONFIRM_TOKEN_TTL_MS + 1000)
            const expired = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            clock.mockRestore()
            expect(code(expired)).toBe("forbidden_role")
            expect(expired.recipients).toBeUndefined()
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        it("notify_band: a preview whose idempotencyKey already sent says 'already sent' with the receipt and offers no token", async () => {
            const id = await seedSetlist(org)
            const args = { setlistId: id, recipients, idempotencyKey: "sent-once" }
            const token = tokenOf(await confirmedNotifyBand(ADMIN, args, org))
            const first = (await confirmedNotifyBand(ADMIN, { ...args, confirmToken: token }, org)) as Any
            const again = (await confirmedNotifyBand(ADMIN, args, org)) as Any
            expect(again.ok).toBe(true)
            expect(again.alreadySent).toBe(true)
            expect(again.confirmationRequired).toBe(false)
            expect(again.confirmToken).toBeUndefined()
            expect(again.preview).toBeUndefined()
            expect(again.receiptId).toBe(first.receiptId)
            expect(String(again.message)).toMatch(/already told/)
            expect(sent.email).toHaveBeenCalledTimes(1)
        })

        // ── the confirmed delete must match what the preview showed ──

        it("delete_template: renamed and grown after the preview → changed_since_preview, nothing deleted", async () => {
            const templateId = `tpl-grow-${org}`
            await db().collection("setlistTemplates").doc(templateId).set({ name: "Small", orgId: org, ownerId: ADMIN, tracks: [{ title: "One", type: "song" }] })
            const token = tokenOf(await confirmedDeleteTemplate(ADMIN, { templateId }, org))
            await db().collection("setlistTemplates").doc(templateId).update({
                name: "Big",
                tracks: [1, 2, 3, 4, 5].map((n) => ({ title: `Row ${n}`, type: "song" })),
            })
            const r = await confirmedDeleteTemplate(ADMIN, { templateId, confirmToken: token }, org)
            expect(code(r)).toBe("changed_since_preview")
            expect((await db().collection("setlistTemplates").doc(templateId).get()).exists).toBe(true)
            expect(await spentCount()).toBe(0)
        })

        it("delete_contact: changed after the preview → changed_since_preview, nothing deleted", async () => {
            const id = `contact-chg-${org}`
            await db().collection("contacts").doc(id).set({ name: "Sub", email: "sub@example.test", orgId: org })
            const token = tokenOf(await confirmedDeleteContact(ADMIN, { id }, org))
            await db().collection("contacts").doc(id).update({ name: "Someone Else", email: "else@example.test" })
            expect(code(await confirmedDeleteContact(ADMIN, { id, confirmToken: token }, org))).toBe("changed_since_preview")
            expect((await db().collection("contacts").doc(id).get()).exists).toBe(true)
            expect(await spentCount()).toBe(0)
        })

        it("delete_chart: changed after the preview → changed_since_preview, nothing deleted", async () => {
            const fileId = `upload-chg-${org}`
            await db().collection("library_index").doc(fileId).set({ title: "First Title", orgId: org, collection: "uploads", uploadedBy: ADMIN, status: "active" })
            const token = tokenOf(await confirmedDeleteChart(ADMIN, { fileId }, org))
            await db().collection("library_index").doc(fileId).update({ title: "Another Chart" })
            expect(code(await confirmedDeleteChart(ADMIN, { fileId, confirmToken: token }, org))).toBe("changed_since_preview")
            expect((await db().collection("library_index").doc(fileId).get()).exists).toBe(true)
            expect(sent.storageDelete).not.toHaveBeenCalled()
            expect(await spentCount()).toBe(0)
        })

        it("delete_chart: the preview costs no rate-limit unit; the confirmed delete costs one", async () => {
            const fileId = `upload-rl-${org}`
            await db().collection("library_index").doc(fileId).set({ title: "RL", orgId: org, collection: "uploads", uploadedBy: ADMIN, status: "active" })
            sent.rateLimit.mockClear()
            const token = tokenOf(await confirmedDeleteChart(ADMIN, { fileId }, org))
            expect(sent.rateLimit).not.toHaveBeenCalled()
            expect(code(await confirmedDeleteChart(ADMIN, { fileId, confirmToken: token }, org))).toBeUndefined()
            expect(sent.rateLimit).toHaveBeenCalledTimes(1)
            expect(sent.rateLimit.mock.calls[0][1]).toBe("upload")
        })

        it("a used delete token says the action already ran", async () => {
            const id = await seedSetlist(org)
            const token = tokenOf(await confirmedDeleteSetlist(ADMIN, { id }, org))
            await confirmedDeleteSetlist(ADMIN, { id, confirmToken: token }, org)
            const r = (await confirmedDeleteSetlist(ADMIN, { id, confirmToken: token }, org)) as Any
            expect(code(r)).toBe("confirm_token_used")
            expect(((r.error as Any).message as string)).toMatch(/already used/)
        })

        it("the second guard, inside the action: a stale pinned digest refuses even after the pre-spend check", async () => {
            const id = await seedSetlist(org)
            const stale = "0".repeat(64)
            expect(code(await publishSetlist(ADMIN, { setlistId: id, recipients }, org, { expectDeliveryDigest: stale }))).toBe("recipients_changed")
            nothingSent()
            await db().collection("setlistTemplates").doc(`g-${org}`).set({ name: "T", orgId: org, ownerId: ADMIN, tracks: [] })
            expect(code(await deleteTemplate(ADMIN, `g-${org}`, org, { expectDigest: stale }))).toBe("changed_since_preview")
            await db().collection("contacts").doc(`g-${org}`).set({ name: "C", email: "c@example.test", orgId: org })
            expect(code(await deleteContact(ADMIN, { id: `g-${org}` }, org, { expectDigest: stale }))).toBe("changed_since_preview")
            await db().collection("library_index").doc(`g-${org}`).set({ title: "G", orgId: org, collection: "uploads", uploadedBy: ADMIN })
            expect(code(await deleteChart(ADMIN, { fileId: `g-${org}` }, org, { expectDigest: stale }))).toBe("changed_since_preview")
            expect((await db().collection("setlistTemplates").doc(`g-${org}`).get()).exists).toBe(true)
            expect((await db().collection("contacts").doc(`g-${org}`).get()).exists).toBe(true)
            expect((await db().collection("library_index").doc(`g-${org}`).get()).exists).toBe(true)
        })

        // ── the key fails closed ────────────────────────────────────────────

        it("with the server secret missing in production nothing previews and nothing runs", async () => {
            const id = await seedSetlist(org)
            const contactArgs = await DELETES[3].seed()
            // A token minted while the key was there...
            const token = tokenOf(await confirmedDeleteSetlist(ADMIN, { id }, org))
            const notifyToken = tokenOf(await confirmedNotifyBand(ADMIN, { setlistId: id, recipients }, org))
            // ...then the secret goes missing in production.
            delete process.env.SESSION_ROLE_SECRET
            process.env.VERCEL_ENV = "production"

            expect(code(await confirmedDeleteSetlist(ADMIN, { id, confirmToken: token }, org))).toBe("confirm_unavailable")
            expect(code(await confirmedNotifyBand(ADMIN, { setlistId: id, recipients, confirmToken: notifyToken }, org))).toBe("confirm_unavailable")
            expect(code(await confirmedDeleteSetlist(ADMIN, { id }, org))).toBe("confirm_unavailable")
            expect(code(await confirmedNotifyBand(ADMIN, { setlistId: id, recipients }, org))).toBe("confirm_unavailable")
            expect(code(await confirmedDeleteContact(ADMIN, contactArgs as { id: string }, org))).toBe("confirm_unavailable")

            expect((await db().collection("setlists").doc(id).get()).exists).toBe(true)
            expect(await DELETES[3].exists(contactArgs)).toBe(true)
            nothingSent()
            expect(await spentCount()).toBe(0)
        })
    })

    it("spent records whose token expired long ago are swept on the next spend", async () => {
        const { Timestamp } = await import("firebase-admin/firestore")
        await db().collection(CONFIRM_SPENT_COLLECTION).doc("0".repeat(32)).set({ tool: "delete_contact", uid: ADMIN, orgId: "crc", expiresAt: Timestamp.fromMillis(Date.now() - 60_000) })
        await db().collection("contacts").doc("sweep-c").set({ name: "X", email: "x@example.test", orgId: "crc" })
        const token = tokenOf(await confirmedDeleteContact(ADMIN, { id: "sweep-c" }, "crc"))
        expect(code(await confirmedDeleteContact(ADMIN, { id: "sweep-c", confirmToken: token }, "crc"))).toBeUndefined()
        const left = await db().collection(CONFIRM_SPENT_COLLECTION).get()
        expect(left.docs.map((d) => d.id)).not.toContain("0".repeat(32))
        expect(left.size).toBe(1)
    })
})
