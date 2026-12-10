import { createHash } from "node:crypto"
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { readJson, writeJsonAtomic } from "./util/files"
import { defaultFetch, httpRequest, type FetchLike } from "./util/http"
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
export const MAX_AGENT_BYTES = 50 * 1024 * 1024
export const LIST_TIMEOUT_MS = 30_000
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const LIST_PAGE_MAX_BYTES = 4 * 1024 * 1024
export const RELEASES_PER_PAGE = 100
export const MAX_RELEASE_PAGES = 10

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

/** Keeps only entries shaped like a release; anything else is ignored, never trusted. */
export function validReleases(raw: unknown): Release[] {
    if (!Array.isArray(raw)) throw new Error("releases: not a list")
    const out: Release[] = []
    for (const r of raw) {
        if (!r || typeof r !== "object") continue
        const o = r as Record<string, unknown>
        if (typeof o.tag_name !== "string" || typeof o.draft !== "boolean" || !Array.isArray(o.assets)) continue
        const assets: ReleaseAsset[] = []
        for (const a of o.assets) {
            const x = a as Record<string, unknown> | null
            if (x && typeof x.name === "string" && typeof x.browser_download_url === "string") assets.push({ name: x.name, browser_download_url: x.browser_download_url })
        }
        out.push({ tag_name: o.tag_name, draft: o.draft, prerelease: o.prerelease === true, assets })
    }
    return out
}

export class GitHubReleaseSource implements ReleaseSource {
    constructor(private readonly fetchImpl: FetchLike = defaultFetch) {}

    /** Every page of releases (100 a page, at most 10 pages), not just the newest few. */
    async list(): Promise<Release[]> {
        const all: Release[] = []
        for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
            const res = await httpRequest(
                this.fetchImpl,
                `https://api.github.com/repos/${REPO}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`,
                { method: "GET", headers: { accept: "application/vnd.github+json", "user-agent": "centralreform-recorder" } },
                { timeoutMs: LIST_TIMEOUT_MS, maxBytes: LIST_PAGE_MAX_BYTES },
            )
            if (res.status !== 200) throw new Error(`releases: http_${res.status}`)
            let raw: unknown
            try {
                raw = JSON.parse(res.body.toString("utf8"))
            } catch {
                throw new Error("releases: not JSON")
            }
            all.push(...validReleases(raw))
            if ((raw as unknown[]).length < RELEASES_PER_PAGE) break
        }
        return all
    }

    async download(url: string, maxBytes: number): Promise<Buffer> {
        if (!url.startsWith(DOWNLOAD_PREFIX)) throw new Error("download outside this repo's releases")
        const res = await httpRequest(this.fetchImpl, url, { method: "GET", headers: { "user-agent": "centralreform-recorder" }, redirect: "follow" }, { timeoutMs: DOWNLOAD_TIMEOUT_MS, maxBytes })
        if (res.status !== 200) throw new Error(`download: http_${res.status}`)
        return res.body
    }
}

export interface UpdateCandidate {
    version: string
    agent: ReleaseAsset
    sums: ReleaseAsset
}

/** The newest release strictly above `current` that carries both files and has not failed here before. */
export function findUpdate(releases: readonly Release[], current: string, failed: ReadonlySet<string> = new Set()): UpdateCandidate | null {
    let best: UpdateCandidate | null = null
    for (const r of releases) {
        if (r.draft) continue
        const m = TAG_RE.exec(r.tag_name ?? "")
        if (!m) continue
        const v = m[1]
        if (failed.has(v)) continue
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
    /** When the trial began (epoch ms). */
    trialSince?: number
    /** Versions the launcher rolled back from; never installed again. */
    failed?: string[]
    /** Versions rolled back for sending no good heartbeat in time (not for crashing): when, and how often. */
    missedDeadline?: Record<string, { at: number; count: number }>
}

/** A version that missed the health deadline is retried once, after this long. */
export const DEADLINE_RETRY_AFTER_MS = 24 * 60 * 60_000

/** Versions the updater must not install now: crashed ones for good, a missed deadline for 24 h (twice: for good). */
export function skippedVersions(p: CurrentPointer | null, now: number): Set<string> {
    const out = new Set((p?.failed ?? []).filter((v) => SEMVER_RE.test(v)))
    for (const [v, m] of Object.entries(p?.missedDeadline ?? {})) if (m.count >= 2 || now - m.at < DEADLINE_RETRY_AFTER_MS) out.add(v)
    return out
}

export function readPointer(installDir: string): CurrentPointer | null {
    return readJson<CurrentPointer | null>(join(installDir, CURRENT_FILE), null)
}

export const CURRENT_FILE = "current.json"
export const versionFile = (installDir: string, v: string) => join(installDir, "versions", v, "recorder-agent.cjs")

export type Prepared = { kind: "none"; current: string } | { kind: "ready"; version: string; bytes: Buffer } | { kind: "error"; message: string }

export class Updater {
    constructor(
        private readonly source: ReleaseSource,
        private readonly installDir: string,
        readonly current: string,
        private readonly nowMs: () => number = Date.now,
    ) {}

    /** Finds, downloads and verifies a newer version. Installs nothing. */
    async prepare(): Promise<Prepared> {
        let cand: UpdateCandidate | null
        try {
            const failed = skippedVersions(readPointer(this.installDir), this.nowMs())
            cand = findUpdate(await this.source.list(), this.current, failed)
        } catch (err) {
            return { kind: "error", message: `could not read releases (${(err as Error).message})` }
        }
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
        const pointer: CurrentPointer = { version: p.version, previous: this.current, trial: true, attempts: 0, trialSince: this.nowMs(), failed: readPointer(this.installDir)?.failed ?? [], missedDeadline: readPointer(this.installDir)?.missedDeadline ?? {} }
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
