import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react"

import { ArchivePlayerProvider } from "../ArchivePlayer"
import { ArchiveListView, ServicePageView, SongPageView } from "../ArchiveViews"
import type { ArchiveItem, ArchiveServicePage, ArchiveSongPage } from "@/lib/archive/types"

vi.mock("next/link", () => ({ default: ({ href, children, ...r }: { href: string; children: React.ReactNode }) => <a href={href} {...r}>{children}</a> }))

const play = vi.fn(async () => undefined)
beforeEach(() => {
    play.mockClear()
    Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: play })
    Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() })
    Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() })
})
afterEach(cleanup)

const item = (over: Partial<ArchiveItem>): ArchiveItem => ({
    id: "r1",
    kind: "song",
    title: "Lecha Dodi",
    songId: "song1",
    speaker: null,
    teachingKind: null,
    featured: false,
    createdAt: "2026-12-05T01:00:00.000Z",
    startSec: null,
    mediaUrl: "/media/clip-r1.mp3",
    serviceId: "srec-1",
    serviceName: "Friday night",
    eventDate: "2026-12-04",
    ...over,
})

const page: ArchiveServicePage = {
    service: {
        id: "srec-1",
        name: "Friday night",
        eventDate: "2026-12-04",
        year: 2026,
        serviceType: "friday_night",
        ledBy: "Rabbi Test",
        mediaUrl: "/media/mix-1.mp3",
        chapters: [
            { atSec: 0, title: "Opening", kind: "other" },
            { atSec: 600, title: "Lecha Dodi", kind: "song" },
        ],
    },
    songs: [item({}), item({ id: "r2", title: "Shalom Rav", songId: "song2", mediaUrl: null })],
    teachings: [item({ id: "t1", kind: "teaching", title: "Sermon", songId: null, speaker: "Rabbi Test", teachingKind: "sermon" })],
}

describe("Archive list", () => {
    const services = [
        { id: "srec-1", name: "Friday night", eventDate: "2026-12-04", year: 2026, serviceType: "friday_night", songs: ["L'cha Dodi"] },
        { id: "srec-2", name: "Shabbat morning", eventDate: "2025-03-01", year: 2025, serviceType: "shabbat_morning", songs: ["Adon Olam"] },
    ]

    it("shows dense rows linking to each service, and filters by search spelling, year and kind", () => {
        render(<ArchiveListView services={services} />)
        const rows = () => screen.getAllByTestId("archive-row")
        expect(rows()).toHaveLength(2)
        expect(within(rows()[0]).getByRole("link").getAttribute("href")).toBe("/archive/s/srec-1")
        fireEvent.change(screen.getByTestId("archive-search"), { target: { value: "lekha dodi" } })
        expect(rows()).toHaveLength(1)
        fireEvent.change(screen.getByTestId("archive-search"), { target: { value: "" } })
        fireEvent.change(screen.getByTestId("archive-year"), { target: { value: "2025" } })
        expect(within(rows()[0]).getByRole("link").getAttribute("href")).toBe("/archive/s/srec-2")
        fireEvent.change(screen.getByTestId("archive-search"), { target: { value: "zzz" } })
        expect(screen.getByTestId("archive-no-matches")).toBeTruthy()
    })

    it("has a good empty state and no artwork", () => {
        const { container } = render(<ArchiveListView services={[]} />)
        expect(screen.getByTestId("archive-empty")).toBeTruthy()
        expect(container.querySelector("img")).toBeNull()
    })
})

describe("Service page", () => {
    it("lists chapters, songs with a link to other takes, teachings and downloads through /media", () => {
        const { container } = render(
            <ArchivePlayerProvider>
                <ServicePageView page={page} />
            </ArchivePlayerProvider>,
        )
        expect(screen.getAllByRole("heading", { level: 1 })[0].textContent).toBe("Friday night")
        expect(screen.getByTestId("archive-chapters").querySelectorAll("li")).toHaveLength(2)
        const links = screen.getAllByTestId("archive-song-link").map((a) => a.getAttribute("href"))
        expect(links).toEqual(["/archive/song/song1", "/archive/song/song2"])
        expect(screen.getByTestId("archive-teachings").querySelectorAll("li")).toHaveLength(1)
        const dl = screen.getAllByTestId("archive-download").map((a) => a.getAttribute("href"))
        expect(dl).toEqual(["/media/mix-1.mp3", "/media/clip-r1.mp3", "/media/clip-r1.mp3"])
        expect(container.querySelector("img")).toBeNull()
    })

    it("one player for the whole page: playing a chapter, then a song, reuses the one audio element", () => {
        const { container } = render(
            <ArchivePlayerProvider>
                <ServicePageView page={page} />
            </ArchivePlayerProvider>,
        )
        expect(container.querySelectorAll("audio")).toHaveLength(1)
        fireEvent.click(within(screen.getByTestId("archive-chapters")).getAllByTestId("archive-play")[1])
        const audio = container.querySelector("audio")!
        expect(audio.getAttribute("src")).toBe("/media/mix-1.mp3")
        expect(screen.getByTestId("archive-player")).toBeTruthy()
        fireEvent.click(within(screen.getByTestId("archive-songs")).getAllByTestId("archive-play")[0])
        expect(container.querySelectorAll("audio")).toHaveLength(1)
        expect(audio.getAttribute("src")).toBe("/media/clip-r1.mp3")
    })

    it("an item with no audio address has no play button and no download", () => {
        render(
            <ArchivePlayerProvider>
                <ServicePageView page={{ ...page, service: { ...page.service, mediaUrl: null, chapters: [] }, songs: [item({ mediaUrl: null })], teachings: [] }} />
            </ArchivePlayerProvider>,
        )
        expect(screen.queryAllByTestId("archive-play")).toHaveLength(0)
        expect(screen.queryAllByTestId("archive-download")).toHaveLength(0)
        expect(screen.getByTestId("archive-no-teachings")).toBeTruthy()
    })
})

describe("Song takes", () => {
    const songPage: ArchiveSongPage = {
        songId: "song1",
        title: "Lecha Dodi",
        takes: [item({ id: "a" }), item({ id: "b", featured: true, createdAt: "2026-11-01T00:00:00.000Z", eventDate: "2026-10-30" })],
    }

    it("marks the featured take and links each take's service", () => {
        render(
            <ArchivePlayerProvider>
                <SongPageView page={songPage} />
            </ArchivePlayerProvider>,
        )
        const takes = screen.getAllByTestId("archive-take")
        expect(takes.map((t) => t.getAttribute("data-featured"))).toEqual(["false", "true"])
        expect(within(takes[1]).getByTestId("archive-featured")).toBeTruthy()
        expect(within(takes[0]).getAllByRole("link")[0].getAttribute("href")).toBe("/archive/s/srec-1")
    })

    it("switching takes changes the one player's source", () => {
        const { container } = render(
            <ArchivePlayerProvider>
                <SongPageView page={{ ...songPage, takes: [item({ id: "a", mediaUrl: "/media/a-take.mp3" }), item({ id: "b", mediaUrl: "/media/b-take.mp3" })] }} />
            </ArchivePlayerProvider>,
        )
        const plays = screen.getAllByTestId("archive-play")
        fireEvent.click(plays[0])
        const audio = container.querySelector("audio")!
        expect(audio.getAttribute("src")).toBe("/media/a-take.mp3")
        fireEvent.click(plays[1])
        expect(audio.getAttribute("src")).toBe("/media/b-take.mp3")
        expect(container.querySelectorAll("audio")).toHaveLength(1)
    })

    it("has a good empty state", () => {
        render(
            <ArchivePlayerProvider>
                <SongPageView page={{ ...songPage, takes: [] }} />
            </ArchivePlayerProvider>,
        )
        expect(screen.getByTestId("archive-no-takes")).toBeTruthy()
    })
})
