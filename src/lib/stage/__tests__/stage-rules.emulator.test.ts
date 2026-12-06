import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import {
    assertFails,
    assertSucceeds,
    initializeTestEnvironment,
    type RulesTestEnvironment,
} from "@firebase/rules-unit-testing"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"

/**
 * Stage maps — firestore.rules for stage_rooms, stage_layouts, stage_plans.
 * Members of the org read; band leaders and admins write; the other tenant
 * neither reads nor writes; nobody signed out reads (the share link is served
 * server-side).
 */
const COLLECTIONS = ["stage_rooms", "stage_layouts", "stage_plans"] as const

describe("firestore.rules — stage maps", () => {
    let testEnv: RulesTestEnvironment

    beforeAll(async () => {
        expect(process.env.FIRESTORE_EMULATOR_HOST).toBeTruthy()
        const [host, portStr] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":")
        testEnv = await initializeTestEnvironment({
            projectId: "demo-stage-maps-rules",
            firestore: {
                rules: readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8"),
                host,
                port: Number.parseInt(portStr ?? "8080", 10),
            },
        })
    })

    afterAll(async () => {
        await testEnv.cleanup()
    })

    beforeEach(async () => {
        await testEnv.clearFirestore()
        await testEnv.withSecurityRulesDisabled(async (ctx) => {
            const db = ctx.firestore()
            for (const c of COLLECTIONS) {
                await db.collection(c).doc("crc-1").set({ orgId: "crc", name: "CRC row", rev: 1 })
                await db.collection(c).doc("bl-1").set({ orgId: "brotherslazaroff", name: "BL row", rev: 1 })
            }
        })
    })

    const as = (uid: string, m: Record<string, string>) => testEnv.authenticatedContext(uid, { m }).firestore()
    const crcLeader = () => as("crc-leader", { crc: "bl" })
    const crcAdmin = () => as("crc-admin", { crc: "ad" })
    const crcMusician = () => as("crc-mu", { crc: "mu" })
    const crcMember = () => as("crc-me", { crc: "me" })
    const blLeader = () => as("bl-leader", { brotherslazaroff: "bl" })
    const blMusician = () => as("bl-mu", { brotherslazaroff: "mu" })

    for (const c of COLLECTIONS) {
        describe(c, () => {
            it("members and musicians of the org read their own rows, get and list", async () => {
                await assertSucceeds(crcMember().collection(c).doc("crc-1").get())
                await assertSucceeds(crcMusician().collection(c).where("orgId", "==", "crc").get())
                await assertSucceeds(blMusician().collection(c).doc("bl-1").get())
            })

            it("tenants are isolated: neither reads, lists, writes or deletes the other's rows", async () => {
                await assertFails(blLeader().collection(c).doc("crc-1").get())
                await assertFails(blLeader().collection(c).where("orgId", "==", "crc").get())
                await assertFails(blLeader().collection(c).doc("crc-1").update({ name: "pwned" }))
                await assertFails(blLeader().collection(c).doc("crc-1").delete())
                await assertFails(blLeader().collection(c).doc("new").set({ orgId: "crc", name: "x" }))
                await assertFails(crcLeader().collection(c).doc("bl-1").get())
                await assertFails(crcLeader().collection(c).doc("bl-1").update({ name: "pwned" }))
                await assertFails(crcLeader().collection(c).doc("new").set({ orgId: "brotherslazaroff", name: "x" }))
            })

            it("an unfiltered list is refused (no cross-tenant leak through a query)", async () => {
                await assertFails(crcMember().collection(c).get())
            })

            it("a musician cannot create, update or delete", async () => {
                await assertFails(crcMusician().collection(c).doc("new").set({ orgId: "crc", name: "x" }))
                await assertFails(crcMusician().collection(c).doc("crc-1").update({ name: "x" }))
                await assertFails(crcMusician().collection(c).doc("crc-1").delete())
                await assertFails(blMusician().collection(c).doc("bl-1").update({ name: "x" }))
            })

            it("band leaders and admins write in their own org; orgId cannot move", async () => {
                await assertSucceeds(crcLeader().collection(c).doc("new").set({ orgId: "crc", name: "x" }))
                await assertSucceeds(crcAdmin().collection(c).doc("crc-1").update({ name: "y" }))
                await assertFails(crcAdmin().collection(c).doc("crc-1").update({ orgId: "brotherslazaroff" }))
                await assertFails(crcLeader().collection(c).doc("unstamped").set({ name: "no org" }))
                await assertSucceeds(blLeader().collection(c).doc("bl-1").delete())
            })

            it("signed-out readers get nothing", async () => {
                await assertFails(testEnv.unauthenticatedContext().firestore().collection(c).doc("crc-1").get())
            })
        })
    }

    describe("org_private (stage email recipients and switch)", () => {
        beforeEach(async () => {
            await testEnv.withSecurityRulesDisabled(async (ctx) => {
                await ctx.firestore().collection("org_private").doc("crc").set({
                    stageMaps: { emailEnabled: true, recipients: [{ name: "Fac", email: "f@example.com", view: "facilities" }] },
                })
            })
        })

        it("no client reads it: signed out, member, musician, band leader or admin", async () => {
            const ref = (f: ReturnType<typeof crcAdmin>) => f.collection("org_private").doc("crc")
            await assertFails(ref(testEnv.unauthenticatedContext().firestore()).get())
            await assertFails(ref(crcMember()).get())
            await assertFails(ref(crcMusician()).get())
            await assertFails(ref(crcLeader()).get())
            await assertFails(ref(crcAdmin()).get())
            await assertFails(crcAdmin().collection("org_private").get())
        })

        it("no client writes it, not even an admin of the org", async () => {
            await assertFails(crcAdmin().collection("org_private").doc("crc").set({ stageMaps: { emailEnabled: false, recipients: [] } }))
            await assertFails(crcAdmin().collection("org_private").doc("crc").update({ "stageMaps.emailEnabled": false }))
            await assertFails(crcLeader().collection("org_private").doc("crc").delete())
        })
    })
})
