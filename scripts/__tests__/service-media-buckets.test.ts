// @vitest-environment node
import { describe, expect, it } from "vitest"

import { describeDrift, parseArgs, planBuckets } from "../ops/service-media-buckets.mjs"

describe("service-media-buckets plan", () => {
    it("needs both bucket names, and a real run needs --apply", () => {
        expect(parseArgs([]).error).toBeTruthy()
        expect(parseArgs(["--private", "a-priv"]).error).toBeTruthy()
        expect(parseArgs(["--private", "same", "--public", "same"]).error).toBeTruthy()
        expect(parseArgs(["--private", "Bad_Name!", "--public", "b-pub"]).error).toBeTruthy()
        expect(parseArgs(["--private", "a-priv", "--public", "b-pub"])).toMatchObject({ apply: false, location: "US-CENTRAL1" })
        expect(parseArgs(["--private", "a-priv", "--public", "b-pub", "--apply"]).apply).toBe(true)
    })

    it("private: no public access, COLDLINE moves to ARCHIVE at a year; public: readable, CORS for the app hosts", () => {
        const [priv, pub] = planBuckets({ privateName: "a-priv", publicName: "b-pub", location: "US-CENTRAL1" })
        expect(priv.publicRead).toBe(false)
        expect(priv.create.iamConfiguration).toEqual({ uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" })
        expect(priv.create.lifecycle!.rule[0]).toEqual({
            action: { type: "SetStorageClass", storageClass: "ARCHIVE" },
            condition: { age: 365, matchesStorageClass: ["COLDLINE"] },
        })
        expect(pub.publicRead).toBe(true)
        // Read by name only: objectViewer would let anyone list the bucket.
        expect(pub.publicReadRole).toBe("roles/storage.legacyObjectReader")
        expect(pub.create.cors![0].method).toEqual(["GET", "HEAD"])
        expect(pub.create.cors![0].origin).toContain("https://brotherslazaroff.live")
        expect(pub.create.cors![0].responseHeader).toContain("Range")
        expect(describeDrift(pub.create, pub)).toEqual([])
        expect(describeDrift(priv.create, priv)).toEqual([])
        expect(describeDrift({}, priv).length).toBeGreaterThan(0)
    })
})
