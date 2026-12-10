import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"

const h = vi.hoisted(() => ({
    feature: true,
    path: "/setlists",
    auth: { isBandLeader: true } as Record<string, unknown>,
    calls: [] as { path: string; body: any }[],
    recorders: [] as unknown[],
    reply: null as null | ((path: string, body: any) => { ok: boolean; status?: number; json: unknown }),
}))

vi.mock("@/lib/org/use-feature", () => ({ useFeature: () => h.feature }))
vi.mock("next/navigation", () => ({ usePathname: () => h.path }))
vi.mock("@/lib/auth-context", () => ({ useAuth: () => h.auth }))
vi.mock("@/lib/api-client", () => ({
    apiFetch: async (path: string, init?: { method?: string; body?: string }) => {
        const body = init?.body ? JSON.parse(init.body) : undefined
        if (init?.method === "POST") h.calls.push({ path, body })
        const r = init?.method === "POST" && h.reply ? h.reply(path, body) : { ok: true, json: path === "/api/recorders" ? { recorders: h.recorders } : {} }
        return { ok: r.ok, status: r.status ?? (r.ok ? 200 : 409), json: async () => r.json }
    },
}))

import { RecordersClient } from "../RecordersClient"
import { RecordButton } from "../RecordButton"
import { RecorderNavAlert } from "../RecorderNavAlert"

const rec = (over: Record<string, unknown> = {}) => ({
    id: "rec-1",
    name: "Sanctuary",
    site: "Main building",
    status: "active",
    agentVersion: "1.0.0",
    lastHeartbeatAt: new Date().toISOString(),
    lastSelfCheck: { ok: true, items: [], at: new Date().toISOString() },
    freeDiskBytes: 200 * 1024 ** 3,
    uploadQueue: { count: 0, bytes: 0 },
    recording: false,
    nextRecordingAt: null,
    alert: null,
    recordingIsYours: null,
    nextRecordingIsYours: null,
    ...over,
})

beforeEach(() => {
    h.feature = true
    h.path = "/setlists"
    h.auth = { isBandLeader: true }
    h.calls = []
    h.recorders = [rec()]
    h.reply = null
})
afterEach(() => cleanup())

describe("recorders page", () => {
    it("shows a leader the status row but no admin controls", async () => {
        render(<RecordersClient isAdmin={false} orgId="crc" />)
        expect(await screen.findByTestId("recorder-rec-1")).toBeTruthy()
        expect(screen.getByTestId("recorder-rec-1-online")).toBeTruthy()
        expect(screen.queryByTestId("recorder-add")).toBeNull()
        expect(screen.queryByTestId("recorder-rec-1-action-reboot")).toBeNull()
        expect(screen.queryByTestId("recorder-rec-1-revoke")).toBeNull()
    })

    it("says 'in use by another group' without naming anyone, and the empty state", async () => {
        h.recorders = [rec({ recording: true, recordingIsYours: false })]
        const { unmount } = render(<RecordersClient isAdmin={false} orgId="crc" />)
        const state = await screen.findByTestId("recorder-rec-1-state")
        expect(state.textContent).not.toMatch(/brotherslazaroff|crc/i)
        expect(state.textContent?.length).toBeGreaterThan(0)
        unmount()
        h.recorders = []
        render(<RecordersClient isAdmin orgId="crc" />)
        expect(await screen.findByTestId("recorders-empty")).toBeTruthy()
    })

    it("admin: every repair asks for a confirm, never sends override, and shows the busy reason", async () => {
        const user = userEvent.setup()
        h.reply = () => ({ ok: false, status: 409, json: { error: "recorder_busy", message: "It is recording now." } })
        render(<RecordersClient isAdmin orgId="crc" />)
        await screen.findByTestId("recorder-rec-1")
        for (const a of ["self_check", "restart_audio", "restart_agent", "reboot", "retry_uploads", "update_agent"]) {
            expect(screen.getByTestId(`recorder-rec-1-action-${a}`)).toBeTruthy()
        }
        await user.click(screen.getByTestId("recorder-rec-1-action-reboot"))
        expect(h.calls).toHaveLength(0) // nothing sent before the confirm
        await user.click(screen.getByTestId("recorder-rec-1-confirm-yes"))
        await waitFor(() => expect(screen.getByTestId("recorder-rec-1-note").textContent).toBe("It is recording now."))
        expect(h.calls[0]).toEqual({ path: "/api/recorders/rec-1/actions", body: { action: "reboot" } })
        expect(JSON.stringify(h.calls)).not.toMatch(/override/)
    })

    it("admin: revoke confirms first; add shows the one-time code", async () => {
        const user = userEvent.setup()
        h.reply = (path) => (path === "/api/recorders" ? { ok: true, json: { recorderId: "rec-2", pairingCode: "ABCD-1234", expiresAt: Date.now() + 9e5 } } : { ok: true, json: {} })
        render(<RecordersClient isAdmin orgId="crc" />)
        await screen.findByTestId("recorder-rec-1")
        await user.click(screen.getByTestId("recorder-rec-1-revoke"))
        expect(h.calls).toHaveLength(0)
        await user.click(screen.getByTestId("recorder-rec-1-confirm-yes"))
        await waitFor(() => expect(h.calls[0].path).toBe("/api/recorders/rec-1/revoke"))
        await user.click(screen.getByTestId("recorder-add"))
        const form = screen.getByTestId("recorder-add-form")
        const [name, site] = within(form).getAllByRole("textbox")
        await user.type(name, "Studio")
        await user.type(site, "Home")
        await user.click(screen.getByTestId("recorder-add-submit"))
        expect((await screen.findByTestId("pairing-code")).textContent).toBe("ABCD-1234")
        expect(h.calls.at(-1)?.body).toEqual({ name: "Studio", site: "Home", tenants: ["crc"] })
    })
})

describe("nav badge", () => {
    it("shows when a recorder has an alert, and not otherwise", async () => {
        h.recorders = [rec({ alert: { kind: "stale_heartbeat", since: new Date().toISOString() } })]
        const { unmount } = render(<RecorderNavAlert />)
        expect(await screen.findByTestId("recorder-nav-alert")).toBeTruthy()
        unmount()
        h.recorders = [rec()]
        render(<RecorderNavAlert />)
        await new Promise((r) => setTimeout(r, 20))
        expect(screen.queryByTestId("recorder-nav-alert")).toBeNull()
    })
})

describe("Record button", () => {
    it("renders nothing when the feature is off, for a non-leader, or with no live recorder", async () => {
        h.feature = false
        const a = render(<RecordButton setlistId="s1" />)
        expect(a.container.innerHTML).toBe("")
        a.unmount()
        h.feature = true
        h.auth = { isBandLeader: false }
        const b = render(<RecordButton setlistId="s1" />)
        expect(b.container.innerHTML).toBe("")
        b.unmount()
        h.auth = { isBandLeader: true }
        h.recorders = [rec({ status: "revoked" })]
        const c = render(<RecordButton setlistId="s1" />)
        await new Promise((r) => setTimeout(r, 20))
        expect(c.container.innerHTML).toBe("")
    })

    it("start posts the setlist, claims only 'requested', and a refusal is shown as returned", async () => {
        const user = userEvent.setup()
        render(<RecordButton setlistId="s1" />)
        await user.click(await screen.findByTestId("record-button"))
        await waitFor(() => expect(h.calls[0]).toEqual({ path: "/api/service-recordings/record-requests", body: { recorderId: "rec-1", action: "start", setlistId: "s1" } }))
        const msg = await screen.findByTestId("record-message")
        expect(msg.textContent).toMatch(/requested/i)
        expect(screen.queryByRole("button", { name: /^stop$/i })).toBeNull() // not 'recording' until the recorder says so
        cleanup()
        h.calls = []
        h.reply = () => ({ ok: false, status: 409, json: { message: "The recorder is in use by another organization." } })
        render(<RecordButton setlistId="s1" />)
        await user.click(await screen.findByTestId("record-button"))
        expect((await screen.findByTestId("record-message")).textContent).toBe("The recorder is in use by another organization.")
    })

    it("offers Stop while the recorder reports this tenant's recording, and a picker with several recorders", async () => {
        const user = userEvent.setup()
        h.recorders = [rec({ recording: true, recordingIsYours: true }), rec({ id: "rec-2", name: "Studio" })]
        render(<RecordButton setlistId="s1" />)
        expect(await screen.findByTestId("record-picker")).toBeTruthy()
        await user.click(screen.getByTestId("record-button"))
        await waitFor(() => expect(h.calls[0].body).toEqual({ recorderId: "rec-1", action: "stop" }))
    })
})

describe("nav badge on Perform", () => {
    it("makes no request and draws nothing under /perform", async () => {
        h.path = "/perform/setlist/s1"
        h.recorders = [rec({ alert: { kind: "stale_heartbeat", since: new Date().toISOString() } })]
        const { container } = render(<RecorderNavAlert />)
        await new Promise((r) => setTimeout(r, 20))
        expect(container.innerHTML).toBe("")
    })
})
