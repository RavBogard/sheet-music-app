// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { HealthDeadline, healthDeadlinePassed, pickAgent } from "../launcher"
import { tempDir } from "../testing/fakes"
import { CURRENT_FILE, GitHubReleaseSource, MAX_AGENT_BYTES, Updater, findUpdate, markHealthy, readPointer, sha256OfBuffer, skippedVersions, validReleases, versionFile, type Release, type ReleaseSource } from "../updater"
import type { FetchLike } from "../util/http"

const DL = "https://github.com/RavBogard/sheet-music-app/releases/download"

function release(v: string, files: Record<string, string>, extra: Partial<Release> = {}): Release {
    return {
        tag_name: `recorder-v${v}`,
        draft: false,
        prerelease: true,
        assets: Object.keys(files).map((name) => ({ name, browser_download_url: `${DL}/recorder-v${v}/${name}` })),
        ...extra,
    }
}

class FakeSource implements ReleaseSource {
    constructor(
        public releases: Release[],
        public files: Record<string, string>,
    ) {}
    async list() {
        return this.releases
    }
    async download(url: string) {
        const name = url.split("/").pop()!
        if (!(name in this.files)) throw new Error("404")
        return Buffer.from(this.files[name])
    }
}

function signed(v: string, body: string, sumOverride?: string) {
    const name = `recorder-agent-${v}.cjs`
    const sums = `${sumOverride ?? sha256OfBuffer(Buffer.from(body))}  ${name}\n`
    return { [name]: body, "SHA256SUMS.txt": sums }
}

describe("finding an update", () => {
    it("takes only a strictly newer recorder release; never a downgrade or another product's tag", () => {
        const rs = [
            release("1.2.0", signed("1.2.0", "a")),
            release("0.9.0", signed("0.9.0", "b")),
            { ...release("9.9.9", signed("9.9.9", "c")), tag_name: "v9.9.9" }, // the bridge's tags
            release("2.0.0", signed("2.0.0", "d"), { draft: true }),
        ]
        expect(findUpdate(rs, "1.1.0")?.version).toBe("1.2.0")
        expect(findUpdate(rs, "1.2.0")).toBeNull()
        expect(findUpdate(rs, "1.3.0")).toBeNull()
    })

    it("ignores assets hosted anywhere but this repo's releases", () => {
        const r = release("1.2.0", signed("1.2.0", "a"))
        r.assets[0].browser_download_url = "https://evil.example/recorder-agent-1.2.0.cjs"
        expect(findUpdate([r], "1.0.0")).toBeNull()
    })
})

describe("installing", () => {
    it("verifies SHA-256 against the release's checksum file before installing", async () => {
        const dir = tempDir()
        const files = signed("1.2.0", "good code", "0".repeat(64))
        const u = new Updater(new FakeSource([release("1.2.0", files)], files), dir, "1.0.0")
        expect(await u.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("checksum mismatch") })
    })

    it("installs a verified version on trial; the launcher falls back after three failed starts", async () => {
        const dir = tempDir()
        writeFileSync(join(dir, "recorder-agent.cjs"), "base")
        mkdirSync(join(dir, "versions", "1.0.0"), { recursive: true })
        writeFileSync(versionFile(dir, "1.0.0"), "old")
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.0.0" }))
        const files = signed("1.2.0", "new code")
        const u = new Updater(new FakeSource([release("1.2.0", files)], files), dir, "1.0.0")
        const p = await u.prepare()
        expect(p.kind).toBe("ready")
        if (p.kind !== "ready") return
        u.install(p)
        expect(readFileSync(versionFile(dir, "1.2.0"), "utf8")).toBe("new code")
        for (let i = 0; i < 3; i++) expect(pickAgent(dir).file).toBe(versionFile(dir, "1.2.0"))
        expect(pickAgent(dir).file).toBe(versionFile(dir, "1.0.0"))
        expect(readPointer(dir)?.failed).toEqual(["1.2.0"])
        // The rolled-back version is never offered again.
        const again = new Updater(new FakeSource([release("1.2.0", files)], files), dir, "1.0.0")
        expect(await again.prepare()).toEqual({ kind: "none", current: "1.0.0" })
    })

    it("a healthy heartbeat ends the trial", async () => {
        const dir = tempDir()
        mkdirSync(join(dir, "versions", "1.2.0"), { recursive: true })
        writeFileSync(versionFile(dir, "1.2.0"), "new")
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.2.0", previous: "1.0.0", trial: true, attempts: 1 }))
        markHealthy(dir, "1.2.0")
        for (let i = 0; i < 5; i++) expect(pickAgent(dir).file).toBe(versionFile(dir, "1.2.0"))
    })

    it("a version that never sends a good heartbeat is rolled back at the health deadline; retried once after 24 h, then blacklisted", () => {
        const dir = tempDir()
        const t0 = 1_000_000_000_000
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.2.0", previous: "1.0.0", trial: true, attempts: 1 }))
        expect(healthDeadlinePassed(dir, "1.2.0", t0)).toBe(true)
        expect(readPointer(dir)).toMatchObject({ version: "1.0.0", trial: false, failed: [], missedDeadline: { "1.2.0": { at: t0, count: 1 } } })
        expect(skippedVersions(readPointer(dir), t0 + 23 * 3600_000).has("1.2.0")).toBe(true)
        expect(skippedVersions(readPointer(dir), t0 + 25 * 3600_000).has("1.2.0")).toBe(false)
        // Retried, missed again: for good.
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ ...readPointer(dir), version: "1.2.0", previous: "1.0.0", trial: true }))
        expect(healthDeadlinePassed(dir, "1.2.0", t0 + 26 * 3600_000)).toBe(true)
        expect(readPointer(dir)?.failed).toEqual(["1.2.0"])
        expect(skippedVersions(readPointer(dir), t0 + 99 * 24 * 3600_000).has("1.2.0")).toBe(true)
        // A healthy version is left alone.
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.3.0", previous: "1.0.0", trial: false }))
        expect(healthDeadlinePassed(dir, "1.3.0")).toBe(false)
    })

    it("the deadline counts only online minutes and never rolls back during a recording", () => {
        const d = new HealthDeadline()
        for (let i = 0; i < 60; i++) expect(d.step(false, false)).toBe("wait") // an hour offline: nothing
        for (let i = 0; i < 14; i++) expect(d.step(true, false)).toBe("wait")
        expect(d.step(true, true)).toBe("defer") // 15 online minutes, but recording
        expect(d.step(false, false)).toBe("roll_back")
    })

    it("refuses to install a version that is not newer", () => {
        const u = new Updater(new FakeSource([], {}), tempDir(), "1.2.0")
        expect(() => u.install({ version: "1.1.0", bytes: Buffer.from("x") })).toThrow(/downgrade/)
    })
})

describe("release source", () => {
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status }) as never

    it("ignores malformed release entries instead of throwing", () => {
        const rs = validReleases([null, 5, { tag_name: 7 }, { tag_name: "recorder-v1.2.0", draft: false, assets: [{ name: "x" }, { name: "a", browser_download_url: "u" }] }])
        expect(rs).toEqual([{ tag_name: "recorder-v1.2.0", draft: false, prerelease: false, assets: [{ name: "a", browser_download_url: "u" }] }])
        expect(() => validReleases({ message: "rate limited" })).toThrow()
    })

    it("pages through every release, not just the newest page", async () => {
        const filler = Array.from({ length: 100 }, (_, i) => ({ tag_name: `v10.0.${i}`, draft: false, assets: [] }))
        const urls: string[] = []
        const f: FetchLike = async (url) => {
            urls.push(url)
            return /[?&]page=1$/.test(url) ? json(filler) : json([release("1.5.0", signed("1.5.0", "x"))])
        }
        const all = await new GitHubReleaseSource(f).list()
        expect(urls).toHaveLength(2)
        expect(findUpdate(all, "1.0.0")?.version).toBe("1.5.0")
    })

    it("a bad answer from GitHub is an error result, not a crash", async () => {
        const f: FetchLike = async () => json({ message: "API rate limit exceeded" }, 200)
        const u = new Updater(new GitHubReleaseSource(f), tempDir(), "1.0.0")
        expect(await u.prepare()).toMatchObject({ kind: "error" })
    })

    it("refuses a download larger than 50 MB before reading it", async () => {
        const f: FetchLike = async () => ({ status: 200, headers: new Headers({ "content-length": String(MAX_AGENT_BYTES + 1) }), body: new ReadableStream() })
        await expect(new GitHubReleaseSource(f).download(`${DL}/recorder-v1.2.0/recorder-agent-1.2.0.cjs`, MAX_AGENT_BYTES)).rejects.toThrow(/too large/)
    })
})
