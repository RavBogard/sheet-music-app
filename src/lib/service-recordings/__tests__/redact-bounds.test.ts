import { describe, expect, it } from "vitest"
import { REDACT_LINE_MAX, redactLines, redactSecrets } from "@/lib/service-recordings/redact"

describe("redaction is bounded on long device lines", () => {
    const crafted = ["a.".repeat(32_000), "crrec_".repeat(10_000) + "!", "http://".repeat(9_000), "X-Goog-".repeat(9_000)]

    it("cuts each line before redacting, so crafted 64 KB lines are quick", () => {
        const t0 = Date.now()
        const out = redactLines(crafted)
        expect(Date.now() - t0).toBeLessThan(1000)
        for (const l of out) expect(l.length).toBeLessThanOrEqual(REDACT_LINE_MAX + 32)
    })

    it("bounds a single long text too", () => {
        const t0 = Date.now()
        redactSecrets(crafted[0])
        expect(Date.now() - t0).toBeLessThan(1000)
    })

    it("catches pwd, passphrase and credentials keys", () => {
        for (const k of ["pwd", "passphrase", "credentials"]) expect(redactSecrets(`${k}=hunter2hunter2`)).not.toContain("hunter2")
    })
})
