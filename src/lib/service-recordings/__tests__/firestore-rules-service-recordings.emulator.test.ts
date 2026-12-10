import { readFileSync } from "node:fs"
import { resolve } from "node:path"

import {
    assertFails,
    assertSucceeds,
    initializeTestEnvironment,
    type RulesTestEnvironment,
} from "@firebase/rules-unit-testing"
import { afterAll, beforeAll, describe, it } from "vitest"

/**
 * Service recording (2026-12-10) rules: recorders, service_recordings and
 * their stems, for both tenants. Each tenant's member, band leader and sound
 * engineer, a signed-out reader and the OTHER tenant's band leader, against
 * each collection. Clients only read; every write is refused.
 */
const CRC = "crc"
const BL = "brotherslazaroff"
const TENANTS = [CRC, BL] as const
const other = (t: string) => (t === CRC ? BL : CRC)

let env: RulesTestEnvironment

beforeAll(async () => {
    const [host, port] = (process.env.FIRESTORE_EMULATOR_HOST ?? "127.0.0.1:8080").split(":")
    env = await initializeTestEnvironment({
        projectId: "demo-service-recordings-rules",
        firestore: { rules: readFileSync(resolve(process.cwd(), "firestore.rules"), "utf8"), host, port: Number(port) },
    })
    await env.clearFirestore()
    await env.withSecurityRulesDisabled(async (ctx) => {
        const db = ctx.firestore()
        await db.doc("recorders/r-both").set({ name: "Booth", tenants: [CRC, BL], status: "active" })
        await db.doc("recorders/r-both/private/auth").set({ tokenHash: "x".repeat(64), pairGeneration: 1 })
        for (const t of TENANTS) {
            await db.doc(`recorders/r-${t}`).set({ name: t, tenants: [t], status: "active" })
            await db.doc(`recorders/r-${t}/private/auth`).set({ tokenHash: "y".repeat(64), pairGeneration: 1 })
            await db.doc(`recorders/r-${t}/requests/rq-1`).set({ orgId: t, kind: "start", status: "open" })
            await db.doc(`recorders/r-${t}/actions/ra-1`).set({ orgId: t, action: "reboot", status: "open" })
            await db.doc(`recorders/r-${t}/audit/au-1`).set({ orgId: t, event: "requested" })
            await db.doc(`recorders/r-${t}/logs/agent`).set({ source: "agent", lines: ["x"] })
            const docs: Record<string, Record<string, unknown>> = {
                pub: { state: "released", visibility: "public" },
                mem: { state: "released", visibility: "members" },
                live: { state: "recording", visibility: "public" },
            }
            for (const [k, d] of Object.entries(docs)) {
                await db.doc(`service_recordings/${t}-${k}`).set({ orgId: t, recorderId: `r-${t}`, ...d })
                await db.doc(`service_recordings/${t}-${k}/stems/ch01`).set({ orgId: t, channel: 1, object: `${t}/service/x/stem/ch01.wav` })
            }
        }
    })
})

afterAll(async () => {
    await env.cleanup()
})

const as = {
    signedOut: () => env.unauthenticatedContext().firestore(),
    member: (t: string) => env.authenticatedContext(`member-${t}`, { m: { [t]: "me" } }).firestore(),
    musician: (t: string) => env.authenticatedContext(`musician-${t}`, { m: { [t]: "mu" } }).firestore(),
    leader: (t: string) => env.authenticatedContext(`leader-${t}`, { m: { [t]: "bl" } }).firestore(),
    engineer: (t: string) => env.authenticatedContext(`engineer-${t}`, { m: { [t]: "me" }, se: [t] }).firestore(),
}

describe.each(TENANTS)("tenant %s", (t) => {
    const o = other(t)

    describe("recorders", () => {
        it("its own band leader and sound engineer may get it; member, musician, signed-out and the other tenant's leader may not", async () => {
            await assertSucceeds(as.leader(t).doc(`recorders/r-${t}`).get())
            await assertSucceeds(as.engineer(t).doc(`recorders/r-${t}`).get())
            await assertFails(as.member(t).doc(`recorders/r-${t}`).get())
            await assertFails(as.musician(t).doc(`recorders/r-${t}`).get())
            await assertFails(as.signedOut().doc(`recorders/r-${t}`).get())
            await assertFails(as.leader(o).doc(`recorders/r-${t}`).get())
        })

        it("a recorder listing both tenants is readable by either tenant's leader", async () => {
            await assertSucceeds(as.leader(t).doc("recorders/r-both").get())
            await assertSucceeds(as.engineer(t).doc("recorders/r-both").get())
            await assertFails(as.member(t).doc("recorders/r-both").get())
        })

        it("the token hash is closed to everyone, and nobody lists or writes", async () => {
            await assertFails(as.leader(t).doc(`recorders/r-${t}/private/auth`).get())
            await assertFails(as.engineer(t).doc(`recorders/r-${t}/private/auth`).get())
            await assertFails(as.leader(t).collection("recorders").where("tenants", "array-contains", t).get())
            await assertFails(as.leader(t).doc(`recorders/r-${t}`).update({ status: "revoked" }))
            await assertFails(as.leader(t).doc("recorders/new").set({ tenants: [t] }))
            await assertFails(as.leader(t).doc(`recorders/r-${t}/private/auth`).set({ tokenHash: "z" }))
        })
    })

    describe("service_recordings", () => {
        it("released and public: anyone, including signed-out and the other tenant", async () => {
            for (const db of [as.signedOut(), as.member(t), as.leader(o), as.engineer(t)]) {
                await assertSucceeds(db.doc(`service_recordings/${t}-pub`).get())
            }
        })

        it("released, members: the tenant's member, leader and engineer only", async () => {
            await assertSucceeds(as.member(t).doc(`service_recordings/${t}-mem`).get())
            await assertSucceeds(as.leader(t).doc(`service_recordings/${t}-mem`).get())
            await assertSucceeds(as.engineer(t).doc(`service_recordings/${t}-mem`).get())
            await assertFails(as.signedOut().doc(`service_recordings/${t}-mem`).get())
            await assertFails(as.leader(o).doc(`service_recordings/${t}-mem`).get())
        })

        it("not yet released: the tenant's leader and engineer only, whatever its visibility", async () => {
            await assertSucceeds(as.leader(t).doc(`service_recordings/${t}-live`).get())
            await assertSucceeds(as.engineer(t).doc(`service_recordings/${t}-live`).get())
            await assertFails(as.member(t).doc(`service_recordings/${t}-live`).get())
            await assertFails(as.musician(t).doc(`service_recordings/${t}-live`).get())
            await assertFails(as.signedOut().doc(`service_recordings/${t}-live`).get())
            await assertFails(as.leader(o).doc(`service_recordings/${t}-live`).get())
        })

        it("queries: public released for anyone; the tenant's released for members; everything for leaders", async () => {
            const col = (db: ReturnType<typeof as.signedOut>) => db.collection("service_recordings")
            await assertSucceeds(col(as.signedOut()).where("state", "==", "released").where("visibility", "==", "public").get())
            await assertFails(col(as.signedOut()).where("orgId", "==", t).get())
            await assertSucceeds(col(as.member(t)).where("orgId", "==", t).where("state", "==", "released").get())
            await assertFails(col(as.member(t)).where("orgId", "==", t).get())
            await assertSucceeds(col(as.leader(t)).where("orgId", "==", t).get())
            await assertSucceeds(col(as.engineer(t)).where("orgId", "==", t).get())
            await assertFails(col(as.leader(o)).where("orgId", "==", t).get())
        })

        it("nobody writes", async () => {
            await assertFails(as.leader(t).doc(`service_recordings/${t}-live`).update({ state: "released" }))
            await assertFails(as.leader(t).doc(`service_recordings/new-${t}`).set({ orgId: t, state: "recording" }))
            await assertFails(as.engineer(t).doc(`service_recordings/${t}-live`).delete())
        })
    })

    describe("stems", () => {
        it("the tenant's leader and engineer only, even under a public released recording", async () => {
            for (const k of ["pub", "mem", "live"]) {
                const path = `service_recordings/${t}-${k}/stems/ch01`
                await assertSucceeds(as.leader(t).doc(path).get())
                await assertSucceeds(as.engineer(t).doc(path).get())
                await assertFails(as.member(t).doc(path).get())
                await assertFails(as.musician(t).doc(path).get())
                await assertFails(as.signedOut().doc(path).get())
                await assertFails(as.leader(o).doc(path).get())
            }
        })

        it("lists for the tenant's leader and engineer; nobody writes", async () => {
            const stems = (db: ReturnType<typeof as.signedOut>) => db.collection(`service_recordings/${t}-pub/stems`)
            await assertSucceeds(stems(as.leader(t)).where("orgId", "==", t).get())
            await assertSucceeds(stems(as.engineer(t)).where("orgId", "==", t).get())
            await assertFails(stems(as.member(t)).where("orgId", "==", t).get())
            await assertFails(stems(as.leader(o)).where("orgId", "==", t).get())
            await assertFails(as.leader(t).doc(`service_recordings/${t}-pub/stems/ch02`).set({ orgId: t, channel: 2 }))
        })
    })

    it("requests, actions, audit and logs under a recorder are closed to everyone, its own leader and engineer included", async () => {
        for (const sub of ["requests/rq-1", "actions/ra-1", "audit/au-1", "logs/agent"]) {
            const path = `recorders/r-${t}/${sub}`
            for (const db of [as.leader(t), as.engineer(t), as.member(t), as.signedOut(), as.leader(o)]) {
                await assertFails(db.doc(path).get())
            }
            await assertFails(as.leader(t).doc(path).set({ orgId: t }))
            await assertFails(as.leader(t).doc(path).delete())
        }
        for (const sub of ["requests", "actions", "audit", "logs"]) {
            await assertFails(as.leader(t).collection(`recorders/r-${t}/${sub}`).where("orgId", "==", t).get())
            await assertFails(as.leader(t).collection(`recorders/r-${t}/${sub}`).get())
        }
        await assertFails(as.leader(t).doc(`recorders/r-${t}/requests/rq-new`).set({ orgId: t, kind: "start", status: "open" }))
    })

    it("pairing codes and pending uploads are closed to everyone", async () => {
        await assertFails(as.leader(t).doc("recorder_pairing_codes/abc").get())
        await assertFails(as.leader(t).doc("service_recording_uploads/abc").get())
    })
})
