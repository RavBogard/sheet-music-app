import { describe, it, expect, vi, beforeEach } from "vitest"

const store = new Map<string, Blob>()
vi.mock("@/lib/offline-idb", () => ({
    hasFile: async (k: string) => store.has(k),
    putFile: async (k: string, b: Blob) => {
        store.set(k, b)
    },
}))

import { prefetchChartSources, sourceCacheKey } from "@/lib/prefetch-sources"

const ok = (body: string) => new Response(body, { status: 200 })

describe("prefetchChartSources", () => {
    beforeEach(() => store.clear())

    it("saves each source under the key the viewer reads", async () => {
        const fetchImpl = vi.fn(async () => ok("<score-partwise/>")) as unknown as typeof fetch
        const r = await prefetchChartSources(["a", "b"], { fetchImpl })
        expect(r).toEqual({ saved: 2, skipped: 0, failed: 0 })
        expect(store.has(sourceCacheKey("a"))).toBe(true)
        expect(sourceCacheKey("a")).toBe("source:a")
    })

    it("skips what is already saved and counts failures without throwing", async () => {
        store.set("source:a", new Blob(["x"]))
        const fetchImpl = vi.fn(async (u: string) =>
            u.endsWith("/b") ? new Response("", { status: 404 }) : u.endsWith("/c") ? Promise.reject(new Error("net")) : ok(""),
        ) as unknown as typeof fetch
        const r = await prefetchChartSources(["a", "b", "c", "d"], { fetchImpl })
        expect(r).toEqual({ saved: 0, skipped: 1, failed: 3 })
        expect(fetchImpl).toHaveBeenCalledTimes(3)
    })
})
