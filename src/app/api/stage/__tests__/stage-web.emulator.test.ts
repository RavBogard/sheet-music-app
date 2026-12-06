import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { initializeApp, deleteApp, getApps, type App } from "firebase-admin/app"
import { getFirestore } from "firebase-admin/firestore"

vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: vi.fn(async () => null) }))
// The bearer is the uid (the emulator has no real ID tokens); roles come from real memberships.
vi.mock("@/lib/firebase-admin", async (importOriginal) => {
    const real = await importOriginal<typeof import("@/lib/firebase-admin")>()
    return { ...real, verifyIdToken: vi.fn(async (token: string) => (token ? { uid: token } : null)) }
})

import { makeReq } from "@/__tests__/api-test-helpers"
import { GET as getPlan } from "@/app/api/stage/plans/[setlistId]/route"
import { POST as postLayout } from "@/app/api/stage/plans/[setlistId]/layout/route"
import { POST as postEdit } from "@/app/api/stage/plans/[setlistId]/edit/route"
import { POST as postFinalize } from "@/app/api/stage/plans/[setlistId]/finalize/route"
import { loadSharedStage, loadStagePlanPage } from "@/lib/stage/page-data"
import { saveLayout, saveRoom } from "@/lib/stage/store"
import { writeStageRecipients } from "@/lib/stage/settings"
import { testItems, testRoom } from "@/lib/stage/__tests__/fixtures"

/**
 * Stage maps web routes and the share lookup against the Firestore emulator:
 * sign-in, the tenant wall (both directions), the editor gate, optimistic
 * revs, finalize with emails off, and the public share page's data.
 */
describe("stage maps web (emulator)", () => {
    let app: App
    const db = () => getFirestore(app)
    const CRC = "crc"
    const BL = "brotherslazaroff"
    const LEADER = "crc-leader"
    const MUSICIAN = "crc-musician"
    const BL_LEADER = "bl-leader"
    type Any = Record<string, any>

    async function membership(org: string, uid: string, role: string) {
        await db().collection("memberships").doc(`${org}__${uid}`).set({ orgId: org, uid, role, status: "active" })
    }

    async function call(handler: (req: any, ctx: any) => Promise<Response>, setlistId: string, opts: { uid?: string; org?: string; method?: string; body?: Any } = {}) {
        const req = makeReq(`/api/stage/plans/${setlistId}`, {
            method: opts.method ?? (opts.body ? "POST" : "GET"),
            token: opts.uid,
            body: opts.body,
            headers: { "x-org-id": opts.org ?? CRC },
        })
        const res = await handler(req, { params: Promise.resolve({ setlistId }) })
        return { status: res.status, body: (await res.json()) as Any }
    }

    let crcLayout = ""
    let blLayout = ""

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        app = getApps()[0] ?? initializeApp({ projectId: "demo-stage-web" })
    })
    afterAll(async () => {
        await deleteApp(app)
    })

    beforeEach(async () => {
        for (const col of ["memberships", "setlists", "scheduling_assignments", "stage_rooms", "stage_layouts", "stage_plans", "org_private", "orgs"]) {
            const snap = await db().collection(col).get()
            await Promise.all(snap.docs.map((d) => d.ref.delete()))
        }
        await membership(CRC, LEADER, "band_leader")
        await membership(CRC, MUSICIAN, "musician")
        await membership(BL, BL_LEADER, "band_leader")
        await db().collection("setlists").doc("sl-crc").set({
            orgId: CRC,
            name: "Shabbat morning",
            eventDate: new Date("2026-12-12T15:00:00Z"),
            musicians: [{ name: "Dana", uid: "u-dana", email: "dana@example.com", instrument: "voice" }],
        })
        await db().collection("setlists").doc("sl-bl").set({ orgId: BL, name: "Gig", musicians: [] })
        const r = testRoom()
        for (const [org, uid] of [[CRC, LEADER], [BL, BL_LEADER]] as const) {
            const room = await saveRoom(db(), org, uid, { name: r.name, base: r.base, patch: r.patch }, { commit: true })
            if (!room.ok) throw new Error("room")
            const layout = await saveLayout(db(), org, uid, { roomId: room.doc.id, name: "Band", items: testItems() }, { commit: true })
            if (!layout.ok) throw new Error("layout")
            if (org === CRC) crcLayout = layout.doc.id
            else blLayout = layout.doc.id
        }
        await writeStageRecipients(db(), CRC, [{ name: "Pat Facilities", email: "pat-secret@example.com", view: "facilities" }])
    })

    async function makeCrcPlan() {
        const made = await call(postLayout, "sl-crc", { uid: LEADER, body: { layoutId: crcLayout } })
        expect(made.status, JSON.stringify(made.body)).toBe(200)
        return made.body.page.view.plan.rev as number
    }

    it("refuses a caller with no sign-in", async () => {
        expect((await call(getPlan, "sl-crc")).status).toBe(401)
        expect((await call(postEdit, "sl-crc", { body: { ops: [{ op: "remove_item", itemId: "p-vox" }], expectedRev: 1 } })).status).toBe(401)
    })

    it("an editor makes the plan from a layout, edits it with the rev, and a stale rev is a conflict", async () => {
        const rev = await makeCrcPlan()
        const moved = await call(postEdit, "sl-crc", { uid: LEADER, body: { ops: [{ op: "move_item", itemId: "p-vox", x: 540, y: 140 }], expectedRev: rev } })
        expect(moved.status).toBe(200)
        const plan = moved.body.page.view.plan
        expect(plan.rev).toBe(rev + 1)
        expect(plan.items.find((i: Any) => i.id === "p-vox")).toMatchObject({ x: 540, y: 140 })

        const stale = await call(postEdit, "sl-crc", { uid: LEADER, body: { ops: [{ op: "move_item", itemId: "p-vox", x: 1, y: 1 }], expectedRev: rev } })
        expect(stale.status).toBe(409)
        expect(stale.body).toMatchObject({ ok: false, error: "stale_version", currentRev: rev + 1 })
        const stored = (await db().collection("stage_plans").doc("plan__sl-crc").get()).data() as Any
        expect(stored.items.find((i: Any) => i.id === "p-vox")).toMatchObject({ x: 540, y: 140 })
    })

    it("a member who is not an editor reads but cannot change, choose a layout or finalize", async () => {
        const rev = await makeCrcPlan()
        const read = await call(getPlan, "sl-crc", { uid: MUSICIAN })
        expect(read.status).toBe(200)
        expect(read.body.canEdit).toBe(false)
        expect((await call(postEdit, "sl-crc", { uid: MUSICIAN, body: { ops: [{ op: "remove_item", itemId: "p-vox" }], expectedRev: rev } })).status).toBe(403)
        expect((await call(postLayout, "sl-crc", { uid: MUSICIAN, body: { layoutId: crcLayout, expectedRev: rev } })).status).toBe(403)
        expect((await call(postFinalize, "sl-crc", { uid: MUSICIAN, body: { expectedRev: rev } })).status).toBe(403)
        expect(((await db().collection("stage_plans").doc("plan__sl-crc").get()).data() as Any).rev).toBe(rev)
    })

    it("the tenant wall holds both ways: another tenant's setlist, plan and layout answer as missing", async () => {
        const rev = await makeCrcPlan()
        // A Brothers Lazaroff leader on their own host cannot read or change CRC's plan.
        expect((await call(getPlan, "sl-crc", { uid: BL_LEADER, org: BL })).status).toBe(404)
        expect((await call(postEdit, "sl-crc", { uid: BL_LEADER, org: BL, body: { ops: [{ op: "remove_item", itemId: "p-vox" }], expectedRev: rev } })).status).toBe(404)
        expect((await call(postFinalize, "sl-crc", { uid: BL_LEADER, org: BL, body: { expectedRev: rev } })).status).toBe(404)
        // A CRC leader cannot plan Brothers Lazaroff's setlist, nor use its layout on CRC's.
        expect((await call(postLayout, "sl-bl", { uid: LEADER, body: { layoutId: blLayout } })).status).toBe(404)
        expect((await call(postLayout, "sl-crc", { uid: LEADER, body: { layoutId: blLayout, expectedRev: rev } })).status).toBe(404)
        // A CRC leader at the BL host has no role there.
        expect((await call(getPlan, "sl-bl", { uid: LEADER, org: BL })).status).toBe(403)
        // Brothers Lazaroff plans its own setlist with its own layout.
        const bl = await call(postLayout, "sl-bl", { uid: BL_LEADER, org: BL, body: { layoutId: blLayout } })
        expect(bl.status).toBe(200)
        expect(((await db().collection("stage_plans").doc("plan__sl-bl").get()).data() as Any).orgId).toBe(BL)
        expect(((await db().collection("stage_plans").doc("plan__sl-crc").get()).data() as Any).rev).toBe(rev)
    })

    it("finalize with emails off marks final and reports who would be emailed, without addresses", async () => {
        const rev = await makeCrcPlan()
        const done = await call(postFinalize, "sl-crc", { uid: LEADER, body: { expectedRev: rev } })
        expect(done.status).toBe(200)
        expect(done.body).toMatchObject({ ok: true, revision: 1, emails: { enabled: false, sent: 0, wouldSend: [{ name: "Pat Facilities", view: "facilities" }] } })
        expect(JSON.stringify(done.body)).not.toContain("pat-secret@example.com")
        expect(done.body.page.view.plan.status).toBe("final")
        expect((await call(postFinalize, "sl-crc", { uid: LEADER, body: { expectedRev: rev } })).status).toBe(409)
    })

    it("the plan page's data crosses to the browser intact (Firestore timestamps formatted, nothing class-typed)", async () => {
        await makeCrcPlan()
        const page = await loadStagePlanPage(db(), CRC, "sl-crc")
        expect(page?.view?.asOf).toBeTruthy()
        expect(JSON.parse(JSON.stringify(page))).toEqual(page)
    })

    describe("share lookup", () => {
        async function shareIdOf(setlistId: string) {
            return ((await db().collection("stage_plans").doc(`plan__${setlistId}`).get()).data() as Any).shareId as string
        }

        it("an unknown or malformed share id finds nothing", async () => {
            await makeCrcPlan()
            expect(await loadSharedStage(db(), "A".repeat(24))).toBeNull()
            expect(await loadSharedStage(db(), "short")).toBeNull()
            expect(await loadSharedStage(db(), "../plan__sl-crc")).toBeNull()
        })

        it("each share id returns its own plan, read in that plan's tenant, and nothing but plan content", async () => {
            await makeCrcPlan()
            expect((await call(postLayout, "sl-bl", { uid: BL_LEADER, org: BL, body: { layoutId: blLayout } })).status).toBe(200)
            const crc = await loadSharedStage(db(), await shareIdOf("sl-crc"))
            const bl = await loadSharedStage(db(), await shareIdOf("sl-bl"))
            expect(crc?.orgId).toBe(CRC)
            expect(crc?.view.setlist).toMatchObject({ id: "sl-crc", name: "Shabbat morning" })
            expect(bl?.orgId).toBe(BL)
            expect(bl?.view.setlist).toMatchObject({ id: "sl-bl", name: "Gig" })

            const text = JSON.stringify(crc?.view)
            for (const secret of ["pat-secret@example.com", "dana@example.com", "u-dana", LEADER, "finalBy", "updatedBy", "finalSnapshot", "orgId", "shareId"]) {
                expect(text, secret).not.toContain(secret)
            }
            expect(crc?.view.plan.people["p-vox"]).toEqual({ name: "Dana" })
        })

        it("a row that copies a share id under another id is never served", async () => {
            await makeCrcPlan()
            const shareId = await shareIdOf("sl-crc")
            await db().collection("stage_plans").doc("plan__sl-crc").delete()
            await db().collection("stage_plans").doc("forged").set({ orgId: BL, setlistId: "sl-bl", roomId: "x", shareId, items: [], people: {}, status: "draft", revision: 0, rev: 1 })
            expect(await loadSharedStage(db(), shareId)).toBeNull()
        })
    })
})
