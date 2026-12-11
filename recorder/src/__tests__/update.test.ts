// @vitest-environment node
import { execFileSync } from "node:child_process"
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it, vi } from "vitest"

import { HealthDeadline, healthDeadlinePassed, pickAgent } from "../launcher"
import { tempDir } from "../testing/fakes"
import { RELEASE_PUBLIC_KEYS } from "../release-keys"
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
    downloads: string[] = []
    constructor(
        public releases: Release[],
        public files: Record<string, string>,
    ) {}
    async list() {
        return this.releases
    }
    async download(url: string) {
        const name = url.split("/").pop()!
        this.downloads.push(name)
        if (!(name in this.files)) throw new Error("404")
        return Buffer.from(this.files[name])
    }
}

function keyPair(): { priv: KeyObject; pub: string } {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519")
    const der = publicKey.export({ format: "der", type: "spki" })
    return { priv: privateKey, pub: Buffer.from(der.subarray(der.length - 32)).toString("base64") }
}

const KEY = keyPair()
const PINNED = [KEY.pub, ""]

/** A release's files: the agent, its manifest and the manifest's signature by `key` (the pinned test key by default). */
function signed(v: string, body: string, opts: { sha256?: string; key?: KeyObject; manifest?: (m: Record<string, unknown>) => Record<string, unknown>; sig?: string | null } = {}) {
    const name = `recorder-agent-${v}.cjs`
    const base = { v: 1, product: "centralreform-recorder", version: v, files: { [name]: { sha256: opts.sha256 ?? sha256OfBuffer(Buffer.from(body)), size: Buffer.byteLength(body) } } }
    const manifest = JSON.stringify(opts.manifest ? opts.manifest(base) : base) + "\n"
    const sig = sign(null, Buffer.from(manifest), opts.key ?? KEY.priv).toString("base64")
    const files: Record<string, string> = { [name]: body, "release-manifest.json": manifest, "release-manifest.sig": opts.sig === undefined ? sig : (opts.sig ?? "") }
    if (opts.sig === null) delete files["release-manifest.sig"]
    return files
}

const updater = (files: Record<string, string>, v: string, dir = tempDir(), current = "1.0.0", keys: readonly string[] = PINNED) => {
    const src = new FakeSource([release(v, files)], files)
    return { u: new Updater(src, dir, current, Date.now, keys), src }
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
    it("verifies the agent's SHA-256 against the signed manifest before installing", async () => {
        const { u } = updater(signed("1.2.0", "good code", { sha256: "0".repeat(64) }), "1.2.0")
        expect(await u.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("checksum mismatch") })
    })

    it("installs a verified version on trial; the launcher falls back after three failed starts", async () => {
        const dir = tempDir()
        writeFileSync(join(dir, "recorder-agent.cjs"), "base")
        mkdirSync(join(dir, "versions", "1.0.0"), { recursive: true })
        writeFileSync(versionFile(dir, "1.0.0"), "old")
        writeFileSync(join(dir, CURRENT_FILE), JSON.stringify({ version: "1.0.0" }))
        const files = signed("1.2.0", "new code")
        const { u } = updater(files, "1.2.0", dir)
        const p = await u.prepare()
        expect(p.kind).toBe("ready")
        if (p.kind !== "ready") return
        u.install(p)
        expect(readFileSync(versionFile(dir, "1.2.0"), "utf8")).toBe("new code")
        for (let i = 0; i < 3; i++) expect(pickAgent(dir).file).toBe(versionFile(dir, "1.2.0"))
        expect(pickAgent(dir).file).toBe(versionFile(dir, "1.0.0"))
        expect(readPointer(dir)?.failed).toEqual(["1.2.0"])
        // The rolled-back version is never offered again.
        const again = new Updater(new FakeSource([release("1.2.0", files)], files), dir, "1.0.0", Date.now, PINNED)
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

describe("release signing (origin, not just integrity)", () => {
    it("accepts a manifest signed by the pinned key, and fetches the agent only after the signature holds", async () => {
        const { u, src } = updater(signed("1.2.0", "new code"), "1.2.0")
        expect(await u.prepare()).toMatchObject({ kind: "ready", version: "1.2.0" })
        expect(src.downloads).toEqual(["release-manifest.json", "release-manifest.sig", "recorder-agent-1.2.0.cjs"])
    })

    it("refuses a tampered manifest (checksum swapped after signing), and never downloads the agent", async () => {
        const files = signed("1.2.0", "evil code")
        const good = signed("1.2.0", "good code")
        // The attacker's checksum in a manifest that carries the signature of the good one.
        files["release-manifest.sig"] = good["release-manifest.sig"]
        const { u, src } = updater(files, "1.2.0")
        expect(await u.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("not from a pinned release key") })
        expect(src.downloads).not.toContain("recorder-agent-1.2.0.cjs")
    })

    it("a higher release with a bad signature does not block the properly signed one below it", async () => {
        const good = signed("1.2.0", "good code")
        const bogus = signed("9.9.9", "evil code", { key: keyPair().priv })
        const src = new FakeSource([release("9.9.9", bogus), release("1.2.0", good)], {})
        src.download = async (url: string) => {
            const name = url.split("/").pop()!
            const files = url.includes("/recorder-v9.9.9/") ? bogus : good
            src.downloads.push(name)
            return Buffer.from(files[name])
        }
        const u = new Updater(src, tempDir(), "1.0.0", Date.now, PINNED)
        expect(await u.prepare()).toMatchObject({ kind: "ready", version: "1.2.0" })
        expect(src.downloads).not.toContain("recorder-agent-9.9.9.cjs")
        // With nothing valid below it, the refusal is what is reported.
        const only = new Updater(new FakeSource([release("9.9.9", bogus)], bogus), tempDir(), "1.0.0", Date.now, PINNED)
        expect(await only.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("not from a pinned release key") })
    })

    it("refuses a manifest signed by a key that is not pinned", async () => {
        const { u, src } = updater(signed("1.2.0", "code", { key: keyPair().priv }), "1.2.0")
        expect(await u.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("not from a pinned release key") })
        expect(src.downloads).not.toContain("recorder-agent-1.2.0.cjs")
    })

    it("refuses a missing, empty or malformed signature", async () => {
        // No signature asset at all: the release is not a candidate.
        const none = updater(signed("1.2.0", "code", { sig: null }), "1.2.0")
        expect(await none.u.prepare()).toEqual({ kind: "none", current: "1.0.0" })
        for (const sig of ["", "not base64!", Buffer.alloc(64).toString("base64")]) {
            const { u, src } = updater(signed("1.2.0", "code", { sig }), "1.2.0")
            expect(await u.prepare()).toMatchObject({ kind: "error" })
            expect(src.downloads).not.toContain("recorder-agent-1.2.0.cjs")
        }
    })

    it("refuses a validly signed manifest for another version or product (no replay onto a newer tag)", async () => {
        for (const change of [(m: Record<string, unknown>) => ({ ...m, version: "1.1.0" }), (m: Record<string, unknown>) => ({ ...m, product: "other" }), (m: Record<string, unknown>) => ({ ...m, files: {} })]) {
            const { u } = updater(signed("1.2.0", "code", { manifest: change }), "1.2.0")
            expect(await u.prepare()).toMatchObject({ kind: "error" })
        }
    })

    it("fails closed with no usable pinned key: never lists, downloads or installs", async () => {
        expect(RELEASE_PUBLIC_KEYS.every((k) => k === "")).toBe(true) // the shipped placeholder
        for (const keys of [RELEASE_PUBLIC_KEYS, ["", ""], ["not-a-key", ""], [Buffer.alloc(32).toString("base64"), ""], []]) {
            const files = signed("1.2.0", "code")
            const src = new FakeSource([release("1.2.0", files)], files)
            const listed = vi.spyOn(src, "list")
            const u = new Updater(src, tempDir(), "1.0.0", Date.now, keys)
            expect(await u.prepare()).toMatchObject({ kind: "error", message: expect.stringContaining("no release signing key") })
            expect(listed).not.toHaveBeenCalled()
            expect(src.downloads).toEqual([])
        }
    })

    it("never takes a downgrade or the same version, even when validly signed", async () => {
        for (const v of ["0.9.0", "1.0.0"]) {
            const { u, src } = updater(signed(v, "old code"), v)
            expect(await u.prepare()).toEqual({ kind: "none", current: "1.0.0" })
            expect(src.downloads).toEqual([])
        }
    })

    it("a second pinned key (rotation) is accepted; the first still works until it is dropped", async () => {
        const next = keyPair()
        const both = [KEY.pub, next.pub]
        expect(await updater(signed("1.2.0", "code", { key: next.priv }), "1.2.0", tempDir(), "1.0.0", both).u.prepare()).toMatchObject({ kind: "ready" })
        expect(await updater(signed("1.2.0", "code"), "1.2.0", tempDir(), "1.0.0", both).u.prepare()).toMatchObject({ kind: "ready" })
        // After the old key is dropped, its signatures no longer count.
        expect(await updater(signed("1.2.0", "code"), "1.2.0", tempDir(), "1.0.0", ["", next.pub]).u.prepare()).toMatchObject({ kind: "error" })
    })

    it("the host-side script makes a key the agent pins and a signature it accepts; it refuses to write a key into the repo", async () => {
        const script = join(__dirname, "..", "..", "scripts", "sign-release.mjs")
        const dir = tempDir()
        const keyFile = join(dir, "release.key")
        const out = execFileSync(process.execPath, [script, "gen-release-key", "--out", keyFile], { encoding: "utf8" })
        const pub = out.trim().split(/\r?\n/).at(-1)!
        expect(pub).toMatch(/^[A-Za-z0-9+/]{43}=$/)
        expect(readFileSync(keyFile, "utf8")).toContain("PRIVATE KEY")
        expect(out).not.toContain("PRIVATE KEY")
        const agent = join(dir, "recorder-agent-1.2.0.cjs")
        writeFileSync(agent, "signed code")
        execFileSync(process.execPath, [script, "sign", "--agent", agent, "--key", keyFile], { encoding: "utf8" })
        const files = {
            "recorder-agent-1.2.0.cjs": "signed code",
            "release-manifest.json": readFileSync(join(dir, "release-manifest.json"), "utf8"),
            "release-manifest.sig": readFileSync(join(dir, "release-manifest.sig"), "utf8"),
        }
        expect(await updater(files, "1.2.0", tempDir(), "1.0.0", [pub, ""]).u.prepare()).toMatchObject({ kind: "ready" })
        expect(await updater(files, "1.2.0", tempDir(), "1.0.0", PINNED).u.prepare()).toMatchObject({ kind: "error" })
        expect(() => execFileSync(process.execPath, [script, "gen-release-key", "--out", join(__dirname, "release.key")], { stdio: "pipe" })).toThrow()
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
        const u = new Updater(new GitHubReleaseSource(f), tempDir(), "1.0.0", Date.now, PINNED)
        expect(await u.prepare()).toMatchObject({ kind: "error" })
    })

    it("refuses a download larger than 50 MB before reading it", async () => {
        const f: FetchLike = async () => ({ status: 200, headers: new Headers({ "content-length": String(MAX_AGENT_BYTES + 1) }), body: new ReadableStream() })
        await expect(new GitHubReleaseSource(f).download(`${DL}/recorder-v1.2.0/recorder-agent-1.2.0.cjs`, MAX_AGENT_BYTES)).rejects.toThrow(/too large/)
    })
})
