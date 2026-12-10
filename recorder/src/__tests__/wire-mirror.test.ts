// @vitest-environment node
// The agent copies the app's device contract (it is a separate package). This
// fails when the app's closed lists or limits move and the copy does not.
import { describe, expect, it } from "vitest"

import { MAX_PART as APP_MAX_PART } from "../../../src/lib/service-recordings/media"
import * as app from "../../../src/types/service-recording"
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
})
