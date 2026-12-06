import { assertFails, assertSucceeds, type RulesTestEnvironment } from "@firebase/rules-unit-testing"
import { afterAll, beforeAll, beforeEach, describe, it } from "vitest"

import { B, dbOf, makeEnv, seedFixtures, type Persona } from "./personas"

/**
 * Monitors from the map (DESIGN-MONITORS.md 3.2), both tenants.
 *
 *  monitor-live/desk-plan, monitor-live/desk-sync : any crc mixer reader reads;
 *                     nobody from Brothers Lazaroff does; no client writes.
 *  monitor-live/usual/people/{uid} : a crc member reads their own; the crc
 *                     engineer and admins read any; Brothers Lazaroff (even its
 *                     admin and engineer) reads none; no client writes, not even
 *                     the owner.
 */
describe("monitors from the map: desk plan, desk sync, usual mixes", () => {
    let env: RulesTestEnvironment
    const db = (p: Persona) => dbOf(env, p)
    const blAdmin = () => env.authenticatedContext("blAdmin", { m: { [B]: "ad" } }).firestore()
    const usual = (uid: string) => `monitor-live/usual/people/${uid}`

    beforeAll(async () => {
        env = await makeEnv("demo-monitors-from-map")
    })

    beforeEach(async () => {
        await env.clearFirestore()
        await seedFixtures(env)
        await env.withSecurityRulesDisabled(async (c) => {
            const f = c.firestore()
            await f.doc("monitor-live/desk-plan").set({ generation: 3, setlistId: "s1", channels: [], buses: [], loads: [] })
            await f.doc("monitor-live/desk-sync").set({ generation: 3, phase: "confirmed", items: [], loads: [] })
            await f.doc(usual("aMu")).set({ uid: "aMu", meDb: 0, others: {}, history: [] })
            await f.doc(usual("aBL")).set({ uid: "aBL", meDb: 0, others: {}, history: [] })
        })
    })

    afterAll(async () => {
        await env.cleanup()
    })

    for (const path of ["monitor-live/desk-plan", "monitor-live/desk-sync"]) {
        for (const p of ["aMe", "aMu", "aBL", "aMuSE", "aAdmin"] as Persona[]) {
            it(`${p} (crc) reads ${path}`, async () => {
                await assertSucceeds(db(p).doc(path).get())
            })
        }
        for (const p of ["bBL", "bSE", "signedOut"] as Persona[]) {
            it(`${p} cannot read ${path}`, async () => {
                await assertFails(db(p).doc(path).get())
            })
        }
        it(`a Brothers Lazaroff admin cannot read ${path}`, async () => {
            await assertFails(blAdmin().doc(path).get())
        })
        for (const p of ["aAdmin", "aMuSE", "bBL"] as Persona[]) {
            it(`${p} cannot write ${path}`, async () => {
                await assertFails(db(p).doc(path).set({ generation: 99 }))
            })
        }
    }

    it("a crc musician reads their own usual mix, not someone else's", async () => {
        await assertSucceeds(db("aMu").doc(usual("aMu")).get())
        await assertFails(db("aMu").doc(usual("aBL")).get())
    })

    it("the crc engineer and admins read any usual mix", async () => {
        await assertSucceeds(db("aMuSE").doc(usual("aMu")).get())
        await assertSucceeds(db("aAdmin").doc(usual("aBL")).get())
    })

    it("Brothers Lazaroff reads no crc usual mix (leader, engineer, admin)", async () => {
        await assertFails(db("bBL").doc(usual("aMu")).get())
        await assertFails(db("bSE").doc(usual("aMu")).get())
        await assertFails(blAdmin().doc(usual("aMu")).get())
    })

    it("no client writes a usual mix, not even its owner or an admin", async () => {
        await assertFails(db("aMu").doc(usual("aMu")).set({ uid: "aMu", meDb: 6, others: {}, history: [] }))
        await assertFails(db("aAdmin").doc(usual("aMu")).delete())
        await assertFails(db("bBL").doc(usual("bBL")).set({ uid: "bBL", meDb: 0, others: {}, history: [] }))
    })
})
