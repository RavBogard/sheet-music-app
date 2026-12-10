import { createHash } from "node:crypto"
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "./util/files"
import { SEMVER_RE, compareSemver } from "./util/safe"

/**
 * Self-update from this repo's GitHub releases, the bridge's routine without
 * Electron: releases tagged `recorder-v<x.y.z>` carry `recorder-agent-<x.y.z>.cjs`
 * and `SHA256SUMS.txt`. The agent takes only a strictly newer version (never a
 * downgrade), downloads only from this repo's release-download path, checks
 * the file's SHA-256 against the release's checksum file, then installs it
 * beside the old one and points `current.json` at it. The launcher runs the
 * new version on trial and goes back to the previous one if it keeps failing
 * before it reports healthy.
 */

export const REPO = "RavBogard/sheet-music-app"
export const TAG_RE = /^recorder-v(\d{1,6}\.\d{1,6}\.\d{1,6})$/
export const SUMS_NAME = "SHA256SUMS.txt"
export const agentAssetName = (v: string) => `recorder-agent-${v}.cjs`
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`
const MAX_AGENT_BYTES = 50 * 1024 * 1024

export interface ReleaseAsset {
    name: string
    browser_download_url: string
    size?: number
}

export interface Release {
    tag_name: string
    draft: boolean
    prerelease?: boolean
    assets: ReleaseAsset[]
}

export interface ReleaseSource {
    list(): Promise<Release[]>
    download(url: string, maxBytes: number): Promise<Buffer>
}

export class GitHubReleaseSource implements ReleaseSource {
    async list(): Promise<Release[]> {
        const res = await fetch(`https://api.github.com/repos/${REPO}/releases?per_page=30`, {
            headers: { accept: "application/vnd.github+json", "user-agent": "centralreform-recorder" },
        })
        if (res.status !== 200) throw new Error(`releases: http_${res.status}`)
        return (await res.json()) as Release[]
    }

    async download(url: string, maxBytes: number): Promise<Buffer> {
        if (!url.startsWith(DOWNLOAD_PREFIX)) throw new Error("download outside this repo's releases")
        const res = await fetch(url, { headers: { "user-agent": "centralreform-recorder" }, redirect: "follow" })
        if (res.status !== 200) throw new Error(`download: http_${res.status}`)
        const buf = Buffer.from(await res.arrayBuffer())
        if (buf.length > maxBytes) throw new Error("download too large")
        return buf
    }
}

export interface UpdateCandidate {
    version: string
    agent: ReleaseAsset
    sums: ReleaseAsset
}

/** The newest release strictly above `current` that carries both files. */
export function findUpdate(releases: readonly Release[], current: string): UpdateCandidate | null {
    let best: UpdateCandidate | null = null
    for (const r of releases) {
        if (r.draft) continue
        const m = TAG_RE.exec(r.tag_name ?? "")
        if (!m) continue
        const v = m[1]
        if (compareSemver(v, current) <= 0) continue
        if (best && compareSemver(v, best.version) <= 0) continue
        const agent = r.assets?.find((a) => a.name === agentAssetName(v))
        const sums = r.assets?.find((a) => a.name === SUMS_NAME)
        if (!agent || !sums) continue
        if (!agent.browser_download_url.startsWith(DOWNLOAD_PREFIX) || !sums.browser_download_url.startsWith(DOWNLOAD_PREFIX)) continue
        best = { version: v, agent, sums }
    }
    return best
}

/** `<sha256>  <file>` lines → map. */
export function parseSums(text: string): Map<string, string> {
    const out = new Map<string, string>()
    for (const line of text.split(/\r?\n/)) {
        const m = /^([a-f0-9]{64})\s+\*?(\S+)$/.exec(line.trim())
        if (m) out.set(m[2], m[1])
    }
    return out
}

export function sha256OfBuffer(b: Buffer): string {
    return createHash("sha256").update(b).digest("hex")
}

export interface CurrentPointer {
    version: string
    previous?: string
    /** Set on install; cleared when the new version reports healthy. */
    trial?: boolean
    attempts?: number
}

export const CURRENT_FILE = "current.json"
export const versionFile = (installDir: string, v: string) => join(installDir, "versions", v, "recorder-agent.cjs")

export type Prepared = { kind: "none"; current: string } | { kind: "ready"; version: string; bytes: Buffer } | { kind: "error"; message: string }

export class Updater {
    constructor(
        private readonly source: ReleaseSource,
        private readonly installDir: string,
        readonly current: string,
    ) {}

    /** Finds, downloads and verifies a newer version. Installs nothing. */
    async prepare(): Promise<Prepared> {
        let releases: Release[]
        try {
            releases = await this.source.list()
        } catch (err) {
            return { kind: "error", message: `could not list releases (${(err as Error).message})` }
        }
        const cand = findUpdate(releases, this.current)
        if (!cand) return { kind: "none", current: this.current }
        try {
            const sums = parseSums((await this.source.download(cand.sums.browser_download_url, 64 * 1024)).toString("utf8"))
            const want = sums.get(agentAssetName(cand.version))
            if (!want) return { kind: "error", message: `no checksum for ${cand.version}` }
            const bytes = await this.source.download(cand.agent.browser_download_url, MAX_AGENT_BYTES)
            if (sha256OfBuffer(bytes) !== want) return { kind: "error", message: `checksum mismatch for ${cand.version}; not installed` }
            return { kind: "ready", version: cand.version, bytes }
        } catch (err) {
            return { kind: "error", message: `download failed (${(err as Error).message})` }
        }
    }

    /** Writes the verified file and points the launcher at it, on trial. */
    install(p: { version: string; bytes: Buffer }): void {
        if (!SEMVER_RE.test(p.version) || compareSemver(p.version, this.current) <= 0) throw new Error("refusing a downgrade")
        const file = versionFile(this.installDir, p.version)
        mkdirSync(join(this.installDir, "versions", p.version), { recursive: true })
        writeFileSync(`${file}.tmp`, p.bytes)
        renameSync(`${file}.tmp`, file)
        const pointer: CurrentPointer = { version: p.version, previous: this.current, trial: true, attempts: 0 }
        writeJsonAtomic(join(this.installDir, CURRENT_FILE), pointer)
    }
}

/** Called once the running version has done a good heartbeat: it is no longer on trial. */
export function markHealthy(installDir: string, version: string): void {
    const path = join(installDir, CURRENT_FILE)
    if (!existsSync(path)) return
    const p = readJson<CurrentPointer | null>(path, null)
    if (p && p.version === version && p.trial) writeJsonAtomic(path, { ...p, trial: false, attempts: 0 })
}
