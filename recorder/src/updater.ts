import { createHash, createPublicKey, verify as verifySignature, type KeyObject } from "node:crypto"
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { RELEASE_PUBLIC_KEYS } from "./release-keys"
import { readJson, writeJsonAtomic } from "./util/files"
import { defaultFetch, httpRequest, type FetchLike } from "./util/http"
import { SEMVER_RE, compareSemver } from "./util/safe"

/**
 * Self-update from this repo's GitHub releases, the bridge's routine without
 * Electron: releases tagged `recorder-v<x.y.z>` carry `recorder-agent-<x.y.z>.cjs`,
 * a release manifest (`release-manifest.json`: product, version, the agent
 * file's SHA-256 and size) and its Ed25519 signature (`release-manifest.sig`).
 * The agent takes only a strictly newer version (never a downgrade), downloads
 * only from this repo's release-download path, and checks ORIGIN before
 * anything else: the manifest's exact bytes must carry a valid signature by a
 * release key pinned in `release-keys.ts`, and name exactly this version and
 * file. Only then is the agent file downloaded and checked against the signed
 * SHA-256 and size. With no pinned key the agent never updates. A verified
 * version is installed beside the old one and `current.json` points at it. The
 * launcher runs the new version on trial and goes back to the previous one if
 * it keeps failing before it reports healthy. The app never relays updates:
 * nothing it sends can make a release the box accepts.
 */

export const REPO = "RavBogard/sheet-music-app"
export const TAG_RE = /^recorder-v(\d{1,6}\.\d{1,6}\.\d{1,6})$/
export const MANIFEST_NAME = "release-manifest.json"
export const SIGNATURE_NAME = "release-manifest.sig"
/** The `product` a release manifest must name (a signature for anything else is not an agent release). */
export const MANIFEST_PRODUCT = "centralreform-recorder"
export const agentAssetName = (v: string) => `recorder-agent-${v}.cjs`
const DOWNLOAD_PREFIX = `https://github.com/${REPO}/releases/download/`
export const MAX_AGENT_BYTES = 50 * 1024 * 1024
export const MANIFEST_MAX_BYTES = 16 * 1024
export const SIGNATURE_MAX_BYTES = 1024
export const LIST_TIMEOUT_MS = 30_000
export const DOWNLOAD_TIMEOUT_MS = 5 * 60_000
const LIST_PAGE_MAX_BYTES = 4 * 1024 * 1024
export const RELEASES_PER_PAGE = 100
export const MAX_RELEASE_PAGES = 10

/** DER prefix that turns a raw 32-byte Ed25519 public key into SPKI. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")
const PUBLIC_KEY_B64_RE = /^[A-Za-z0-9+/]{43}=$/
const SIGNATURE_B64_RE = /^[A-Za-z0-9+/]{86}==$/

/**
 * The usable pinned keys. An empty, malformed or all-zero slot is skipped, never
 * an error; an empty result means updates are off (fail closed).
 */
export function pinnedReleaseKeys(raw: readonly unknown[]): KeyObject[] {
    const out: KeyObject[] = []
    for (const k of raw) {
        if (typeof k !== "string" || !PUBLIC_KEY_B64_RE.test(k.trim())) continue
        const bytes = Buffer.from(k.trim(), "base64")
        if (bytes.length !== 32 || bytes.every((b) => b === 0)) continue
        try {
            out.push(createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, bytes]), format: "der", type: "spki" }))
        } catch {
            /* not a key: skipped */
        }
    }
    return out
}

export type ManifestCheck = { ok: true; sha256: string; size: number } | { ok: false; reason: string }

/**
 * Checks a release manifest for `version`: first the Ed25519 signature over the
 * manifest's exact bytes against the pinned keys, then (only if that holds) its
 * contents: format 1, this product, exactly this version, and the agent file's
 * SHA-256 and size. Nothing else in the manifest is used.
 */
export function verifyReleaseManifest(manifest: Buffer, signature: Buffer, version: string, keys: readonly KeyObject[]): ManifestCheck {
    if (!keys.length) return { ok: false, reason: "no release key is pinned" }
    const sigText = signature.toString("utf8").trim()
    if (!SIGNATURE_B64_RE.test(sigText)) return { ok: false, reason: "signature missing or malformed" }
    const sig = Buffer.from(sigText, "base64")
    const signed = keys.some((k) => {
        try {
            return verifySignature(null, manifest, k, sig)
        } catch {
            return false
        }
    })
    if (!signed) return { ok: false, reason: "signature is not from a pinned release key" }
    let m: unknown
    try {
        m = JSON.parse(manifest.toString("utf8"))
    } catch {
        return { ok: false, reason: "manifest is not JSON" }
    }
    const o = (m && typeof m === "object" ? m : {}) as Record<string, unknown>
    if (o.v !== 1 || o.product !== MANIFEST_PRODUCT) return { ok: false, reason: "manifest is not a recorder release" }
    if (o.version !== version) return { ok: false, reason: "manifest names another version" }
    const files = (o.files && typeof o.files === "object" ? o.files : {}) as Record<string, unknown>
    const f = (Object.prototype.hasOwnProperty.call(files, agentAssetName(version)) ? files[agentAssetName(version)] : null) as Record<string, unknown> | null
    if (!f || typeof f.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(f.sha256)) return { ok: false, reason: "manifest has no checksum for the agent" }
    if (typeof f.size !== "number" || !Number.isInteger(f.size) || f.size < 1 || f.size > MAX_AGENT_BYTES) return { ok: false, reason: "manifest has no valid size for the agent" }
    return { ok: true, sha256: f.sha256, size: f.size }
}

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
    manifest: ReleaseAsset
    signature: ReleaseAsset
}

/** The newest release strictly above `current` that carries the agent, its manifest and signature, and has not failed here before. */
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
        const manifest = r.assets?.find((a) => a.name === MANIFEST_NAME)
        const signature = r.assets?.find((a) => a.name === SIGNATURE_NAME)
        if (!agent || !manifest || !signature) continue
        if (![agent, manifest, signature].every((a) => a.browser_download_url.startsWith(DOWNLOAD_PREFIX))) continue
        best = { version: v, agent, manifest, signature }
    }
    return best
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

/** How many releases with a bad signature one check passes over before giving up. */
export const REFUSED_RELEASES_MAX = 4

export class Updater {
    private readonly keys: KeyObject[]

    constructor(
        private readonly source: ReleaseSource,
        private readonly installDir: string,
        readonly current: string,
        private readonly nowMs: () => number = Date.now,
        pinnedKeys: readonly unknown[] = RELEASE_PUBLIC_KEYS,
    ) {
        this.keys = pinnedReleaseKeys(pinnedKeys)
    }

    /** Finds a newer version, checks its signed manifest, then downloads and checks the agent file. Installs nothing. */
    async prepare(): Promise<Prepared> {
        // Fail closed: an agent with no pinned release key never looks for, downloads or installs an update.
        if (!this.keys.length) return { kind: "error", message: "updates are off: no release signing key is pinned in this version" }
        let releases: Release[]
        const failed = new Set<string>()
        try {
            for (const v of skippedVersions(readPointer(this.installDir), this.nowMs())) failed.add(v)
            releases = await this.source.list()
        } catch (err) {
            return { kind: "error", message: `could not read releases (${(err as Error).message})` }
        }
        // A release whose signature does not check is passed over for the next newest, a few times:
        // a bogus high-numbered release must not block a properly signed one below it.
        let refused: Prepared | null = null
        for (let tries = 0; tries < REFUSED_RELEASES_MAX; tries++) {
            const cand = findUpdate(releases, this.current, failed)
            if (!cand) break
            if (!SEMVER_RE.test(cand.version) || compareSemver(cand.version, this.current) <= 0) break
            const got = await this.check(cand)
            if (got.kind !== "refused") return got
            failed.add(cand.version)
            refused = { kind: "error", message: got.message }
        }
        return refused ?? { kind: "none", current: this.current }
    }

    private async check(cand: UpdateCandidate): Promise<Prepared | { kind: "refused"; message: string }> {
        try {
            // Origin first: the signed manifest is checked before the agent file is fetched.
            const manifest = await this.source.download(cand.manifest.browser_download_url, MANIFEST_MAX_BYTES)
            const signature = await this.source.download(cand.signature.browser_download_url, SIGNATURE_MAX_BYTES)
            const check = verifyReleaseManifest(manifest, signature, cand.version, this.keys)
            if (!check.ok) return { kind: "refused", message: `release ${cand.version} refused: ${check.reason}; not installed` }
            const bytes = await this.source.download(cand.agent.browser_download_url, check.size)
            if (bytes.length !== check.size || sha256OfBuffer(bytes) !== check.sha256) return { kind: "error", message: `checksum mismatch for ${cand.version}; not installed` }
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
