// @vitest-environment node
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { pickAgent } from "../launcher"
import { tempDir } from "../testing/fakes"
import { CURRENT_FILE, Updater, findUpdate, markHealthy, sha256OfBuffer, versionFile, type Release, type ReleaseSource } from "../updater"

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
        for (let i = 0; i < 3; i++) expect(pickAgent(dir)).toBe(versionFile(dir, "1.2.0"))
        expect(pickAgent(dir)).toBe(versionFile(dir, "1.0.0"))
    })

    it("a healthy heartbeat ends the trial", async () => {
        const dir = tempDir()
        mkdirSync(join(dir, "versions", "1.2.0"), { recursive: true })
        writeFileSync(versionFile(dir, "1.2.0"), "new")
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.2.0", previous: "1.0.0", trial: true, attempts: 1 }))
        markHealthy(dir, "1.2.0")
        for (let i = 0; i < 5; i++) expect(pickAgent(dir)).toBe(versionFile(dir, "1.2.0"))
    })

    it("refuses to install a version that is not newer", () => {
        const u = new Updater(new FakeSource([], {}), tempDir(), "1.2.0")
        expect(() => u.install({ version: "1.1.0", bytes: Buffer.from("x") })).toThrow(/downgrade/)
    })
})
