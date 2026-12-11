import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"

import type { ReviewItem, ReviewPage } from "@/lib/service-recordings/review-types"

const calls = vi.hoisted(() => ({ api: [] as Array<{ path: string; body: unknown }>, featured: [] as string[], refresh: vi.fn() }))

vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: React.ReactNode }) => <a href={href} {...r}>{children}</a> }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: calls.refresh }) }))
vi.mock("@/lib/api-client", () => ({
    apiFetch: async (path: string, init: { body: string }) => {
        const body = JSON.parse(init.body) as Record<string, unknown>
        calls.api.push({ path, body })
        const item = {
            ...base,
            ...(body.action === "bounds" ? { startSec: body.startSec, endSec: body.endSec, recutPending: true, status: "held" } : {}),
            ...(body.action === "rename" && typeof body.title === "string" ? { trackId: null, songId: null, title: body.title, titleTyped: true } : {}),
        }
        return new Response(JSON.stringify({ item }), { status: 200 })
    },
}))
vi.mock("@/lib/recordings/recordings-client", () => ({
    featureRecording: async (id: string) => {
        calls.featured.push(id)
    },
}))

import { ReviewView } from "../ReviewView"
import { SongPageView } from "../ArchiveViews"
import { ArchivePlayerProvider } from "../ArchivePlayer"

const base: ReviewItem = {
    id: "srec-00000000000000000001-i001",
    kind: "song",
    title: "Lecha Dodi",
    status: "held",
    startSec: 600,
    endSec: 900,
    confidence: 0.8,
    trackId: "t2",
    songId: "song-lecha",
    recutPending: false,
    recutFailed: false,
    titleTyped: false,
}

const page = (items: ReviewItem[], release: ReviewPage["release"] = "members"): ReviewPage => ({
    service: { id: "srec-00000000000000000001", name: "Friday night", eventDate: "2026-12-04", state: "processed" },
    release,
    ruleOn: false,
    durationSec: 3600,
    hasMix: false,
    hasPeaks: false,
    rows: [
        { trackId: "t2", title: "Lecha Dodi", songId: "song-lecha" },
        { trackId: "t1", title: "Shalom Rav", songId: null },
    ],
    items,
})

beforeEach(() => {
    calls.api = []
    calls.featured = []
    for (const m of ["play", "pause", "load"]) Object.defineProperty(HTMLMediaElement.prototype, m, { configurable: true, value: vi.fn(async () => undefined) })
})
afterEach(cleanup)

describe("ReviewView", () => {
    it("orders held, live, hidden and says each state in words", () => {
        render(
            <ReviewView
                page={page([
                    { ...base, id: "a-i001", status: "hidden", title: "Gone" },
                    { ...base, id: "a-i002", status: "live", title: "Out" },
                    { ...base, id: "a-i003", status: "held", title: "Waiting", recutPending: true },
                ])}
            />,
        )
        const rows = screen.getAllByTestId("review-item")
        expect(rows.map((r) => r.getAttribute("data-status"))).toEqual(["held", "live", "hidden"])
        expect(within(rows[0]).getByTestId("review-recut")).toBeTruthy()
        expect((within(rows[0]).getByTestId("review-release") as HTMLButtonElement).disabled).toBe(true)
        expect((within(rows[1]).getByTestId("review-release") as HTMLButtonElement).disabled).toBe(true)
        expect((within(rows[2]).getByTestId("review-hide") as HTMLButtonElement).disabled).toBe(true)
    })

    // The one deliberate wording test of this screen: the state words follow the tenant's release mode.
    it.each([
        ["auto", "Public"],
        ["members", "Members"],
    ] as const)("on a %s tenant names the states %s, Needs review and Hidden", (release, liveWord) => {
        render(
            <ReviewView
                page={page(
                    [
                        { ...base, id: "a-i001", status: "hidden", title: "Gone" },
                        { ...base, id: "a-i002", status: "live", title: "Out" },
                        { ...base, id: "a-i003", status: "held", title: "Waiting" },
                    ],
                    release,
                )}
            />,
        )
        expect(screen.getAllByTestId("review-status").map((e) => e.textContent)).toEqual(["Needs review", liveWord, "Hidden"])
        expect(screen.getAllByRole("button", { name: "Release" }).length).toBe(3)
        expect(screen.getAllByRole("button", { name: "Hide" }).length).toBe(3)
    })

    it("an unmatched take: Release stays off until it has a typed title, which is sent as a rename", async () => {
        const unmatched = { ...base, trackId: null, songId: null, title: "Untitled take" }
        render(<ReviewView page={page([unmatched])} />)
        const row = screen.getByTestId("review-item")
        expect(within(row).getByTestId("review-unmatched")).toBeTruthy()
        expect((within(row).getByTestId("review-release") as HTMLButtonElement).disabled).toBe(true)
        // The title field sits beside the rename-to-row control; one or the other.
        const field = within(row).getByLabelText("Title") as HTMLInputElement
        expect(field.value).toBe("")
        expect(within(row).getByTestId("review-rename-row")).toBeTruthy()
        fireEvent.change(field, { target: { value: "Oseh Shalom (guest)" } })
        fireEvent.submit(field.closest("form")!)
        await waitFor(() => expect(calls.api).toHaveLength(1))
        expect(calls.api[0].body).toEqual({ action: "rename", title: "Oseh Shalom (guest)" })
        await waitFor(() => expect((screen.getByTestId("review-release") as HTMLButtonElement).disabled).toBe(false))
        expect(screen.queryByTestId("review-unmatched")).toBeNull()
    })

    it("a take with a row shows no title field", () => {
        render(<ReviewView page={page([base])} />)
        fireEvent.click(screen.getByTestId("review-rename"))
        expect(screen.queryByTestId("review-take-title")).toBeNull()
        expect((screen.getByTestId("review-release") as HTMLButtonElement).disabled).toBe(false)
    })

    it("says a failed re-cut differently from a waiting one, and keeps Release off", () => {
        render(
            <ReviewView
                page={page([
                    { ...base, id: "a-i001", title: "Waiting", recutPending: true },
                    { ...base, id: "a-i002", title: "Gave up", startSec: 1000, endSec: 1100, recutPending: true, recutFailed: true },
                ])}
            />,
        )
        const [waiting, failed] = screen.getAllByTestId("review-item")
        const w = within(waiting).getByTestId("review-recut")
        const f = within(failed).getByTestId("review-recut")
        expect(w.getAttribute("data-recut")).toBe("pending")
        expect(f.getAttribute("data-recut")).toBe("failed")
        expect(f.textContent).not.toBe(w.textContent)
        expect((within(failed).getByTestId("review-release") as HTMLButtonElement).disabled).toBe(true)
    })

    it("moves the selected item's edges from the keyboard and saves both", async () => {
        render(<ReviewView page={page([base])} />)
        expect(screen.queryAllByRole("slider")).toHaveLength(0)
        fireEvent.click(screen.getByTestId("review-select"))
        const [start, end] = screen.getAllByRole("slider")
        expect(start.getAttribute("aria-valuenow")).toBe("600")
        expect(start.tabIndex).toBe(0)
        fireEvent.keyDown(start, { key: "ArrowRight" })
        expect(start.getAttribute("aria-valuenow")).toBe("601")
        fireEvent.keyDown(start, { key: "ArrowRight", shiftKey: true })
        expect(start.getAttribute("aria-valuenow")).toBe("611")
        fireEvent.keyDown(end, { key: "ArrowLeft", shiftKey: true })
        fireEvent.keyDown(end, { key: "ArrowLeft" })
        expect(end.getAttribute("aria-valuenow")).toBe("889")
        // An edge never passes the other one.
        for (let i = 0; i < 40; i++) fireEvent.keyDown(start, { key: "ArrowRight", shiftKey: true })
        expect(Number(start.getAttribute("aria-valuenow"))).toBe(888)
        fireEvent.keyDown(start, { key: "ArrowLeft", shiftKey: true })
        expect((screen.getByTestId("review-start-input") as HTMLInputElement).value).toBe("14:38")

        fireEvent.click(screen.getByTestId("review-save-bounds"))
        await waitFor(() => expect(calls.api).toHaveLength(1))
        expect(calls.api[0]).toEqual({ path: `/api/archive/review/srec-00000000000000000001/items/${base.id}`, body: { action: "bounds", startSec: 878, endSec: 889 } })
        await waitFor(() => expect(screen.getByTestId("review-recut")).toBeTruthy())
    })

    it("takes a typed time", () => {
        render(<ReviewView page={page([base])} />)
        fireEvent.click(screen.getByTestId("review-select"))
        const input = screen.getByTestId("review-end-input") as HTMLInputElement
        fireEvent.change(input, { target: { value: "15:30" } })
        fireEvent.blur(input)
        expect(screen.getAllByRole("slider")[1].getAttribute("aria-valuenow")).toBe("930")
    })
})

describe("SongPageView featured control", () => {
    it("shows Make featured to leaders on the other takes only", async () => {
        const take = (id: string, featured: boolean) => ({
            id,
            kind: "song" as const,
            title: "Lecha Dodi",
            songId: "s",
            speaker: null,
            teachingKind: null,
            featured,
            createdAt: "2026-12-05T01:00:00.000Z",
            startSec: null,
            mediaUrl: "/media/clip-aaaaaaa.mp3",
            serviceId: null,
            serviceName: null,
            eventDate: "2026-12-04",
        })
        const p = { songId: "s", title: "Lecha Dodi", takes: [take("r1", true), take("r2", false)] }
        const { rerender } = render(
            <ArchivePlayerProvider>
                <SongPageView page={p} />
            </ArchivePlayerProvider>,
        )
        expect(screen.queryAllByTestId("archive-make-featured")).toHaveLength(0)
        rerender(
            <ArchivePlayerProvider>
                <SongPageView page={p} canFeature />
            </ArchivePlayerProvider>,
        )
        const buttons = screen.getAllByTestId("archive-make-featured")
        expect(buttons).toHaveLength(1)
        fireEvent.click(buttons[0])
        await waitFor(() => expect(calls.featured).toEqual(["r2"]))
        expect(calls.refresh).toHaveBeenCalled()
    })
})
