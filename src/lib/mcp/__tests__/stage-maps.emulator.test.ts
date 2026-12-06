import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))

import {
    deleteStageLayout,
    editStagePlan,
    enableStageEmails,
    finalizeStagePlan,
    getStageLayout,
    getStagePlan,
    getStageRoom,
    listStageLayouts,
    listStageRooms,
    previewStageMap,
    saveStageLayout,
    saveStageRoom,
    setStagePlan,
    setStageRecipients,
} from "../tools/stage-maps"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"

/**
 * Stage maps MCP tools against the Firestore emulator: the tenant wall (a
 * Brothers Lazaroff leader can neither see nor change CRC's rooms, layouts or
 * plans), role gates (a musician reads but cannot write; recipients are
 * admin-only), F-05 dry runs, expectedRev, the people fill, the two-step
 * finalize and the email switch.
 */
describe("stage maps MCP tools (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)
    const CRC = "crc"
    const BL = "brotherslazaroff"
    const ADMIN = "crc-admin"
    const LEADER = "crc-leader"
    const MUSICIAN = "crc-musician"
    const BL_LEADER = "bl-leader"

    type Any = Record<string, any>
    const ok = (r: unknown) => {
        expect((r as Any).ok, JSON.stringify(r)).toBe(true)
        return r as Any
    }
    const code = (r: unknown) => (r as Any).error?.machine_code

    async function membership(org: string, uid: string, role: string) {
        await db().collection("memberships").doc(`${org}__${uid}`).set({ orgId: org, uid, role, status: "active" })
    }

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-stage-maps" })
    })

    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const col of ["memberships", "setlists", "scheduling_assignments", "stage_rooms", "stage_layouts", "stage_plans", "orgs", "mcp_confirm_spent"]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        await membership(CRC, ADMIN, "admin")
        await membership(CRC, LEADER, "band_leader")
        await membership(CRC, MUSICIAN, "musician")
        await membership(BL, BL_LEADER, "band_leader")
        await db().collection("setlists").doc("sl-crc").set({
            orgId: CRC,
            name: "Shabbat morning",
            eventDate: new Date("2026-12-12T15:00:00Z"),
            musicians: [
                { name: "Dana", email: "d@example.com", instrument: "voice" },
                { name: "Lee", email: "l@example.com" },
            ],
        })
        await db().collection("scheduling_assignments").doc("as-1").set({ orgId: CRC, setlistId: "sl-crc", musicianName: "Sam", musicianUid: "u-sam", instrument: "guitar", status: "confirmed" })
        await db().collection("scheduling_assignments").doc("as-2").set({ orgId: CRC, setlistId: "sl-crc", musicianName: "Kim", instrument: "piano", status: "declined" })
        await db().collection("setlists").doc("sl-bl").set({ orgId: BL, name: "Gig", musicians: [] })
    })

    async function seedRoomAndLayout() {
        const r = testRoom()
        const room = ok(await saveStageRoom(LEADER, { name: r.name, base: r.base, patch: r.patch, dryRun: false, force: true }, CRC))
        const layout = ok(
            await saveStageLayout(LEADER, { roomId: room.room.id, name: "Shabbat band", serviceTypes: ["shabbat_morning"], items: testItems(), dryRun: false, force: true }, CRC),
        )
        return { roomId: room.room.id as string, layoutId: layout.layout.id as string }
    }

    it("F-05: save defaults to a dry run that writes nothing; a real write needs dryRun:false and force:true", async () => {
        const r = testRoom()
        const dry = ok(await saveStageRoom(LEADER, { name: r.name, base: r.base, patch: r.patch }, CRC))
        expect(dry.dryRun).toBe(true)
        expect((await db().collection("stage_rooms").get()).size).toBe(0)
        expect(code(await saveStageRoom(LEADER, { name: r.name, dryRun: false }, CRC))).toBe("force_required")
        ok(await saveStageRoom(LEADER, { name: r.name, base: r.base, patch: r.patch, dryRun: false, force: true }, CRC))
        const rows = await db().collection("stage_rooms").get()
        expect(rows.size).toBe(1)
        expect(rows.docs[0].data()).toMatchObject({ orgId: CRC, rev: 1, updatedBy: LEADER })
    })

    it("a room or plan too big for one document is refused before anything is written", async () => {
        const wall = (k: number) => ({ id: `w${k}`, kind: "wall" as const, x: 0, y: 0, points: Array.from({ length: 200 }, (_, i) => [i * 3.333, k * 1.111] as [number, number]) })
        const base = Array.from({ length: 400 }, (_, k) => wall(k))
        const out = await saveStageRoom(LEADER, { name: "Huge", base, dryRun: false, force: true }, CRC)
        expect(code(out)).toBe("too_large")
        expect((await db().collection("stage_rooms").where("orgId", "==", CRC).get()).size).toBe(0)
    })

    it("replacing needs the current expectedRev", async () => {
        const { roomId } = await seedRoomAndLayout()
        expect(code(await saveStageRoom(LEADER, { roomId, name: "Renamed", dryRun: false, force: true }, CRC))).toBe("stale_version")
        expect(code(await saveStageRoom(LEADER, { roomId, name: "Renamed", expectedRev: 7, dryRun: false, force: true }, CRC))).toBe("stale_version")
        const saved = ok(await saveStageRoom(LEADER, { roomId, name: "Renamed", expectedRev: 1, dryRun: false, force: true }, CRC))
        expect(saved.room.rev).toBe(2)
    })

    it("tenant wall: BL sees none of CRC's rooms, layouts or plans and cannot change them", async () => {
        const { roomId, layoutId } = await seedRoomAndLayout()
        ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))

        expect(ok(await listStageRooms(BL_LEADER, {}, BL)).rooms).toEqual([])
        expect(ok(await listStageLayouts(BL_LEADER, {}, BL)).layouts).toEqual([])
        expect(code(await getStageRoom(BL_LEADER, { roomId }, BL))).toBe("not_found")
        expect(code(await getStageLayout(BL_LEADER, { layoutId }, BL))).toBe("not_found")
        expect(code(await getStagePlan(BL_LEADER, { setlistId: "sl-crc" }, BL))).toBe("setlist_not_found")
        expect(code(await previewStageMap(BL_LEADER, { setlistId: "sl-crc" }, BL, { render: vi.fn() }))).toBe("not_found")
        expect(code(await saveStageRoom(BL_LEADER, { roomId, name: "pwned", expectedRev: 1, dryRun: false, force: true }, BL))).toBe("not_found")
        expect(code(await saveStageLayout(BL_LEADER, { roomId, name: "x", items: [], dryRun: false, force: true }, BL))).toBe("not_found")
        expect(code(await deleteStageLayout(BL_LEADER, { layoutId, expectedRev: 1, dryRun: false, force: true }, BL))).toBe("not_found")
        expect(code(await setStagePlan(BL_LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, BL))).toBe("setlist_not_found")
        expect(code(await editStagePlan(BL_LEADER, { setlistId: "sl-crc", ops: [{ op: "set_note", key: "general", text: "x" }], expectedRev: 1, dryRun: false, force: true }, BL))).toBe("not_found")
        expect(code(await finalizeStagePlan(BL_LEADER, { setlistId: "sl-crc" }, BL))).toBe("not_found")
        // Nothing of CRC's moved.
        expect((await db().collection("stage_rooms").doc(roomId).get()).data()?.name).toBe("Sanctuary")
        // And BL's own work stays BL's.
        const blRoom = ok(await saveStageRoom(BL_LEADER, { name: "Club", dryRun: false, force: true }, BL))
        expect(ok(await listStageRooms(LEADER, {}, CRC)).rooms.map((r: Any) => r.id)).not.toContain(blRoom.room.id)
    })

    it("a musician reads and previews but cannot write; recipients are admin-only", async () => {
        const { layoutId } = await seedRoomAndLayout()
        expect(ok(await listStageLayouts(MUSICIAN, {}, CRC)).layouts).toHaveLength(1)
        expect(code(await saveStageRoom(MUSICIAN, { name: "x", dryRun: false, force: true }, CRC))).toBe("forbidden_role")
        expect(code(await setStagePlan(MUSICIAN, { setlistId: "sl-crc", layoutId }, CRC))).toBe("forbidden_role")
        expect(code(await setStageRecipients(LEADER, { recipients: [{ name: "Fac", email: "f@example.com", view: "facilities" }] }, CRC))).toBe("forbidden_role")
        expect(code(await enableStageEmails(LEADER, { enabled: true }, CRC))).toBe("forbidden_role")
        expect(code(await listStageRooms("stranger", {}, CRC))).toBe("forbidden_role")
    })

    it("set_stage_plan snapshots the layout and fills people only on a single match", async () => {
        const { layoutId } = await seedRoomAndLayout()
        const dry = ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId }, CRC))
        expect(dry.dryRun).toBe(true)
        expect((await db().collection("stage_plans").get()).size).toBe(0)
        const res = ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))
        expect(res.plan.people).toEqual({ "p-vox": { name: "Dana" }, "p-gtr": { name: "Sam", userId: "u-sam" } })
        expect(res.people.unfilled.map((u: Any) => u.itemId)).toEqual(["p-keys"])
        expect(res.people.unplaced.map((u: Any) => u.name)).toEqual(["Lee"])
        expect(res.warnings.map((w: Any) => w.code)).toContain("role_unfilled")
        const stored = (await db().collection("stage_plans").doc("plan__sl-crc").get()).data()!
        expect(stored).toMatchObject({ orgId: CRC, setlistId: "sl-crc", layoutId, status: "draft", revision: 0, rev: 1 })
        expect(stored.shareId).toMatch(/^[A-Za-z0-9_-]{22,}$/)
        expect((await db().collection("setlists").doc("sl-crc").get()).data()?.stagePlanId).toBe("plan__sl-crc")
        // Remaking needs the plan's rev.
        expect(code(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))).toBe("stale_version")
    })

    it("edit, finalize in two calls (revision bump, emails off), then a no-change finalize does nothing", async () => {
        const { layoutId } = await seedRoomAndLayout()
        ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))
        ok(await editStagePlan(LEADER, { setlistId: "sl-crc", ops: [{ op: "set_person", itemId: "p-keys", person: { name: "Rae" } }], expectedRev: 1, dryRun: false, force: true }, CRC))
        expect(code(await editStagePlan(LEADER, { setlistId: "sl-crc", ops: [{ op: "update_item", itemId: "f-lectern", patch: { x: "far" } }], expectedRev: 2, dryRun: false, force: true }, CRC))).toBe("invalid_argument")

        const preview = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc" }, CRC))
        expect(preview.confirmationRequired).toBe(true)
        expect(preview.preview).toMatchObject({ revisionWouldBe: 1, firstFinal: true, emails: "off" })
        expect((await db().collection("stage_plans").doc("plan__sl-crc").get()).data()?.status).toBe("draft")

        const send = vi.fn(async () => ({ sent: [] }))
        const done = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc", confirmToken: preview.confirmToken }, CRC, { send }))
        expect(done).toMatchObject({ done: true, status: "final", revision: 1, emails: "off" })
        expect(send).not.toHaveBeenCalled()
        const stored = (await db().collection("stage_plans").doc("plan__sl-crc").get()).data()!
        expect(stored).toMatchObject({ status: "final", revision: 1, finalBy: LEADER })
        expect(stored.finalDigest).toMatch(/^[0-9a-f]{64}$/)

        const again = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc" }, CRC))
        expect(again.alreadyFinal).toBe(true)
        expect(again.confirmToken).toBeUndefined()

        // A change after the final shows up as what changed, for each reader.
        ok(await editStagePlan(LEADER, { setlistId: "sl-crc", ops: [{ op: "set_person", itemId: "p-keys", person: { name: "Jo" } }], expectedRev: stored.rev, dryRun: false, force: true }, CRC))
        const p2 = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc" }, CRC))
        expect(p2.preview.revisionWouldBe).toBe(2)
        expect(p2.preview.changes.sound.join(" ")).toContain("Jo, was Rae")
    })

    it("a finalize token is refused when the plan changed after the preview", async () => {
        const { layoutId } = await seedRoomAndLayout()
        ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))
        const preview = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc" }, CRC))
        ok(await editStagePlan(LEADER, { setlistId: "sl-crc", ops: [{ op: "set_note", key: "sound", text: "Extra DI" }], expectedRev: 1, dryRun: false, force: true }, CRC))
        expect(code(await finalizeStagePlan(LEADER, { setlistId: "sl-crc", confirmToken: preview.confirmToken }, CRC))).toBe("changed_since_preview")
        expect((await db().collection("stage_plans").doc("plan__sl-crc").get()).data()?.revision).toBe(0)
    })

    it("recipients and the email switch: emails go through the seam only when an admin switched them on", async () => {
        const { layoutId } = await seedRoomAndLayout()
        ok(await setStageRecipients(ADMIN, { recipients: [{ name: "Fac", email: "f@example.com", view: "facilities" }, { name: "Drew", email: "s@example.com", view: "sound" }], dryRun: false, force: true }, CRC))
        expect((await db().collection("org_private").doc(CRC).get()).data()?.stageMaps).toEqual({
            emailEnabled: false,
            recipients: [
                { name: "Fac", email: "f@example.com", view: "facilities" },
                { name: "Drew", email: "s@example.com", view: "sound" },
            ],
        })
        expect((await db().collection("orgs").doc(CRC).get()).data()?.stageMaps).toBeUndefined()
        const en = ok(await enableStageEmails(ADMIN, { enabled: true }, CRC))
        expect(en.confirmationRequired).toBe(true)
        ok(await enableStageEmails(ADMIN, { enabled: true, confirmToken: en.confirmToken }, CRC))
        expect((await db().collection("org_private").doc(CRC).get()).data()?.stageMaps.emailEnabled).toBe(true)

        ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))
        const preview = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc" }, CRC))
        expect(preview.preview.emails.wouldSend.map((e: Any) => [e.to.email, e.view])).toEqual([
            ["f@example.com", "facilities"],
            ["s@example.com", "sound"],
        ])
        expect(preview.preview.emails.wouldSend[0].subject).toContain("revision 1")
        const send = vi.fn(async () => ({ sent: [] }))
        const done = ok(await finalizeStagePlan(LEADER, { setlistId: "sl-crc", confirmToken: preview.confirmToken }, CRC, { send }))
        expect(send).toHaveBeenCalledTimes(1)
        expect(done.emails.sent).toEqual([])
    })

    it("delete_stage_layout is refused while a draft plan uses it unless ignoreDraftPlans", async () => {
        const { layoutId } = await seedRoomAndLayout()
        ok(await setStagePlan(LEADER, { setlistId: "sl-crc", layoutId, dryRun: false, force: true }, CRC))
        expect(code(await deleteStageLayout(LEADER, { layoutId, expectedRev: 1, dryRun: false, force: true }, CRC))).toBe("conflict")
        ok(await deleteStageLayout(LEADER, { layoutId, expectedRev: 1, ignoreDraftPlans: true, dryRun: false, force: true }, CRC))
        expect((await db().collection("stage_layouts").doc(layoutId).get()).exists).toBe(false)
        expect((await db().collection("stage_plans").doc("plan__sl-crc").get()).exists).toBe(true)
    })

    it("preview_stage_map returns a picture when the renderer answers, and the SVG with the lists when it does not", async () => {
        const { layoutId } = await seedRoomAndLayout()
        // Cable points survive Firestore (stored as {x, y} maps, read back as pairs).
        const read = ok(await getStageLayout(MUSICIAN, { layoutId }, CRC))
        expect(read.layout.items.find((i: Any) => i.id === "c-1").points).toEqual([[420, 160], [500, 220]])
        const render = vi.fn(async () => ({ bytes: Buffer.from("png"), mimeType: "image/png", pageCount: 1, renderMs: 5 }))
        const pic = ok(await previewStageMap(MUSICIAN, { layoutId, view: "sound" }, CRC, { render }))
        expect(pic.image).toBe(true)
        expect(Buffer.isBuffer(pic.imagePng)).toBe(true)
        const html = (render.mock.calls[0] as unknown as [string])[0]
        expect(html).toContain("<svg")
        expect(html).toContain('data-view="sound"')

        const failing = vi.fn(async () => ({ ok: false as const, status: 503, machineCode: "render_not_configured", message: "no" }))
        const text = ok(await previewStageMap(MUSICIAN, { layoutId, view: "facilities" }, CRC, { render: failing }))
        expect(text.image).toBe(false)
        expect(text.svg).toContain("<svg")
        expect(text.seating.total).toBe(46)
        expect(code(await previewStageMap(MUSICIAN, { layoutId, roomId: "x" }, CRC, { render }))).toBe("invalid_argument")
    })
})
