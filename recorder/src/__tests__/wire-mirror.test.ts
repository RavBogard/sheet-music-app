// @vitest-environment node
// The agent copies the app's device contract (it is a separate package). This
// fails when the app's closed lists or limits move and the copy does not.
import { describe, expect, it } from "vitest"

import { MAX_PART as APP_MAX_PART, MAX_RECUT_REV as APP_MAX_RECUT_REV, SERVICE_ITEM_ID_RE as APP_ITEM_ID_RE } from "../../../src/lib/service-recordings/media"
import * as app from "../../../src/types/service-recording"
import { SERVICE_ITEM_ID_RE } from "../util/safe"
import * as wire from "../wire"

describe("wire mirror", () => {
    it("matches the app's closed lists", () => {
        expect([...wire.RECORDER_ACTIONS]).toEqual([...app.RECORDER_ACTIONS])
        expect([...wire.DISRUPTIVE_ACTIONS].sort()).toEqual([...app.DISRUPTIVE_ACTIONS].sort())
        expect([...wire.RECORDER_ACK_STATUSES]).toEqual([...app.RECORDER_ACK_STATUSES])
        expect([...wire.RECORDER_LOG_SOURCES]).toEqual([...app.RECORDER_LOG_SOURCES])
        expect([...wire.SERVICE_UPLOAD_KINDS]).toEqual([...app.SERVICE_UPLOAD_KINDS])
        expect(wire.MAX_PART).toBe(APP_MAX_PART)
    })

    it("matches the app's delivered request, stopFor included", () => {
        const delivered: app.RecorderRequest = { id: "rq-0000000000000001", tenant: "crc", kind: "stop", at: "x", expiresAt: 1, stopFor: ["brotherslazaroff"] }
        const box: wire.RecorderRequest = delivered
        const back: app.RecorderRequest = box
        expect(back.stopFor).toEqual(["brotherslazaroff"])
    })

    it("matches the app's re-cut contract", () => {
        expect([...wire.RECUT_STATUSES]).toEqual([...app.RECUT_STATUSES])
        expect(wire.RECUT_MAX_FAILURES).toBe(app.RECUT_MAX_FAILURES)
        expect(wire.MAX_RECUT_REV).toBe(APP_MAX_RECUT_REV)
        expect(SERVICE_ITEM_ID_RE.source).toBe(APP_ITEM_ID_RE.source)
        // The shapes, field for field: a value of each side's type must be a value of the other's.
        const delivered: app.RecorderRecut = { recordingId: "srec-00000000000000000000-i001", serviceRecordingId: "srec-00000000000000000000", startSec: 1, endSec: 2, rev: 1 }
        const box: wire.RecorderRecut = delivered
        const back: app.RecorderRecut = box
        const reportApp: app.RecutReportBody = { recordingId: box.recordingId, rev: 1, status: "failed", message: "source_not_on_disk" }
        const reportBox: wire.RecutReportBody = reportApp
        const reportBack: app.RecutReportBody = reportBox
        expect(Object.keys(back).sort()).toEqual(["endSec", "recordingId", "rev", "serviceRecordingId", "startSec"])
        expect(reportBack.status).toBe("failed")
    })
})
