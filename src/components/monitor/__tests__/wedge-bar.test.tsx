import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"

vi.mock("@/lib/api-client", () => ({ apiFetch: vi.fn() }))
vi.mock("@/lib/auth-context", () => ({ useAuth: () => ({ user: { uid: "rae" } }) }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { error: vi.fn(), success: vi.fn() }) }))

import { apiFetch } from "@/lib/api-client"
import { toast } from "sonner"
import { WedgeBar } from "@/components/monitor/WedgeBar"
import { BusSwitcher } from "@/components/monitor/BusSwitcher"
import { useMonitorStore } from "@/lib/monitor-store"

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

function serve(opts: { wedges?: unknown[]; usual?: { updatedAt: number } | null; recall?: (body: Record<string, unknown>) => Response; save?: Response }) {
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: { body?: unknown }) => {
        if (path === "/api/monitor/my-wedges") return json({ ok: true, wedges: opts.wedges ?? [], usual: opts.usual ?? null })
        const body = init?.body ? (JSON.parse(init.body as string) as Record<string, unknown>) : {}
        if (path === "/api/monitor/mixes/recall") return opts.recall ? opts.recall(body) : json({ ok: true })
        if (path === "/api/monitor/usual-mix") return opts.save ?? json({ ok: true, busIndex: 2 })
        return json({}, 404)
    })
}

const own = { busIndex: 2, position: "Keys", wedge: "Wedge 2", shared: false, fromPlan: true }
const posted = (path: string) => vi.mocked(apiFetch).mock.calls.filter((c) => c[0] === path).map((c) => JSON.parse((c[1] as { body: string }).body))

beforeEach(() => vi.mocked(apiFetch).mockReset())
afterEach(() => vi.clearAllMocks())

describe("WedgeBar", () => {
    it("names the wedge by its place on the plan and offers both actions", async () => {
        serve({ wedges: [own], usual: { updatedAt: 1 } })
        render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect(screen.getByTestId("usual-save")).toBeTruthy())
        expect(screen.getByTestId("wedge-heading").textContent).toContain("Keys")
        expect((screen.getByTestId("usual-load") as HTMLButtonElement).disabled).toBe(false)
        expect((screen.getByTestId("usual-save") as HTMLButtonElement).disabled).toBe(false)
    })

    it("load shows the plan first, then sends the usual-mix recall for this bus only on confirm", async () => {
        const change = { target: "send", channelIndex: 5, channelName: "Keys", before: { level: 0.2, db: -38, on: true }, after: { level: 0.5, db: -10, on: true }, heldAtLimit: false }
        serve({
            wedges: [own],
            usual: { updatedAt: 1 },
            recall: (b) => json(b.dryRun === false ? { ok: true, committed: true } : { ok: true, dryRun: true, changes: [change], usual: { newSourcesOff: 2, heldAtLimit: 0 } }),
        })
        render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect((screen.getByTestId("usual-load") as HTMLButtonElement).disabled).toBe(false))
        fireEvent.click(screen.getByTestId("usual-load"))
        await screen.findByTestId("usual-load-dialog")
        expect(screen.getByTestId("usual-new-off")).toBeTruthy()
        expect(posted("/api/monitor/mixes/recall")).toEqual([{ source: "usual", busIndex: 2, dryRun: true }])
        fireEvent.click(screen.getByTestId("usual-load-confirm"))
        await waitFor(() => expect(posted("/api/monitor/mixes/recall")).toHaveLength(2))
        expect(posted("/api/monitor/mixes/recall")[1]).toEqual({ source: "usual", busIndex: 2, dryRun: false })
        await waitFor(() => expect(toast.success).toHaveBeenCalled())
    })

    it("save posts this bus and confirms", async () => {
        serve({ wedges: [own], usual: null })
        render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect((screen.getByTestId("usual-save") as HTMLButtonElement).disabled).toBe(false))
        // no usual mix yet: load is off and the hint says why
        expect((screen.getByTestId("usual-load") as HTMLButtonElement).disabled).toBe(true)
        expect(screen.getByTestId("usual-none-hint")).toBeTruthy()
        fireEvent.click(screen.getByTestId("usual-save"))
        await waitFor(() => expect(posted("/api/monitor/usual-mix")).toEqual([{ busIndex: 2 }]))
        await waitFor(() => expect(toast.success).toHaveBeenCalled())
    })

    it("a refusal from the server is shown as an error, not swallowed", async () => {
        serve({ wedges: [own], usual: null, save: json({ ok: false, error: { machine_code: "usual_mix_nothing_usable" } }, 409) })
        render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect((screen.getByTestId("usual-save") as HTMLButtonElement).disabled).toBe(false))
        fireEvent.click(screen.getByTestId("usual-save"))
        await waitFor(() => expect(toast.error).toHaveBeenCalled())
        expect(toast.success).not.toHaveBeenCalled()
    })

    it("a shared wedge cannot save; a hand-assigned wedge shows only its name", async () => {
        serve({ wedges: [{ ...own, shared: true }], usual: { updatedAt: 1 } })
        const { unmount } = render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect(screen.getByTestId("usual-save")).toBeTruthy())
        expect((screen.getByTestId("usual-save") as HTMLButtonElement).disabled).toBe(true)
        expect(screen.getByTestId("usual-shared-hint")).toBeTruthy()
        unmount()
        serve({ wedges: [{ busIndex: 2, shared: false, fromPlan: false }], usual: { updatedAt: 1 } })
        render(<WedgeBar busIndex={2} />)
        await waitFor(() => expect(vi.mocked(apiFetch)).toHaveBeenCalled())
        expect(screen.getByTestId("wedge-heading")).toBeTruthy()
        expect(screen.queryByTestId("usual-save")).toBeNull()
    })
})

describe("BusSwitcher labels", () => {
    it("labels each of two wedges by position when the plan names it", async () => {
        serve({ wedges: [{ ...own, busIndex: 2 }, { busIndex: 4, position: "Vocals", shared: false, fromPlan: true }] })
        useMonitorStore.setState({ myBusIndices: [2, 4], myBusIndex: 2 })
        render(<BusSwitcher />)
        await waitFor(() => expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual(["Keys · Mix 2", "Vocals · Mix 4"]))
        act(() => useMonitorStore.setState({ myBusIndices: [], myBusIndex: null }))
    })
})
