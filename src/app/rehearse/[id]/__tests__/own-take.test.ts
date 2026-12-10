import { describe, expect, it } from "vitest"

import { buildRehearseRows, type RehearseSongRow } from "../rows"

describe("a past setlist's own take", () => {
    const tracks = [
        { id: "t1", title: "Lecha Dodi", songId: "s1" },
        { id: "t2", title: "Shalom Rav", songId: "s2" },
    ]

    it("the service's own take on a row wins over the song's featured take, and carries its audio address", () => {
        const rows = buildRehearseRows(tracks, { s1: { id: "feat", title: "Featured" }, s2: { id: "f2", title: "F2" } }, { t1: { id: "own", title: "Own", src: "/media/own.mp3" } })
        const [a, b] = rows as RehearseSongRow[]
        expect(a.take).toEqual({ id: "own", title: "Own", src: "/media/own.mp3" })
        expect(b.take).toEqual({ id: "f2", title: "F2" })
    })

    it("without an own take nothing changes", () => {
        const [a] = buildRehearseRows(tracks, { s1: { id: "feat", title: "Featured" } }) as RehearseSongRow[]
        expect(a.take).toEqual({ id: "feat", title: "Featured" })
    })
})
