import { existsSync } from "node:fs"
import { join } from "node:path"

import { configPathFrom, loadConfig } from "./config"
import { CURRENT_FILE, versionFile, type CurrentPointer } from "./updater"
import { readJson, writeJsonAtomic } from "./util/files"
import { defaultFetch, httpRequest, TooLargeError, type FetchLike } from "./util/http"
import { SEMVER_RE } from "./util/safe"

/**
 * The service's entry point (`node recorder-launcher.cjs run`). Runs the
 * installed agent version named in `current.json`, or the base install
 * (`recorder-agent.cjs` beside it). A version on trial must report healthy
 * (one good heartbeat) within three starts, and within 15 minutes of time
 * during which the app's host is reachable. Crashing three times blacklists
 * it; missing the deadline rolls it back and it is retried once after 24 h
 * (a second miss blacklists it). An offline box neither rolls back nor
 * blacklists, and the launcher never restarts the agent mid-recording.
 */

export const TRIAL_STARTS = 3
export const HEALTH_DEADLINE_MS = 15 * 60_000
export const HEALTH_STEP_MS = 60_000
/** Exit code the service wrapper restarts on (platform.ts RESTART_EXIT_CODE). */
const RESTART_EXIT_CODE = 75

function rollBack(pointerPath: string, p: CurrentPointer, how: "crashed" | "deadline", now: number): string {
    const version = p.previous!
    let failed = p.failed ?? []
    const missed = { ...(p.missedDeadline ?? {}) }
    if (how === "crashed") failed = [...new Set([...failed, p.version])]
    else {
        const count = (missed[p.version]?.count ?? 0) + 1
        missed[p.version] = { at: now, count }
        if (count >= 2) failed = [...new Set([...failed, p.version])]
    }
    writeJsonAtomic(pointerPath, { version, trial: false, attempts: 0, failed, missedDeadline: missed } satisfies CurrentPointer)
    return version
}

/** Which file to run (and its version), updating the trial count on disk. */
export function pickAgent(dir: string, now = Date.now()): { file: string; version: string | null } {
    const base = join(dir, "recorder-agent.cjs")
    const pointerPath = join(dir, CURRENT_FILE)
    const p = readJson<CurrentPointer | null>(pointerPath, null)
    if (!p || !SEMVER_RE.test(p.version)) return { file: base, version: null }
    let version = p.version
    if (p.trial) {
        const attempts = (p.attempts ?? 0) + 1
        if (attempts > TRIAL_STARTS && p.previous && SEMVER_RE.test(p.previous)) version = rollBack(pointerPath, p, "crashed", now)
        else writeJsonAtomic(pointerPath, { ...p, attempts })
    }
    const file = versionFile(dir, version)
    return existsSync(file) ? { file, version } : { file: base, version: null }
}

/** Rolls a version still on trial back for missing the health deadline. True when it did. */
export function healthDeadlinePassed(dir: string, version: string, now = Date.now()): boolean {
    const pointerPath = join(dir, CURRENT_FILE)
    const p = readJson<CurrentPointer | null>(pointerPath, null)
    if (!p || p.version !== version || !p.trial || !p.previous || !SEMVER_RE.test(p.previous)) return false
    rollBack(pointerPath, p, "deadline", now)
    return true
}

/** Counts trial time only while the app's host answers; waits for the end of a recording before acting. */
export class HealthDeadline {
    onlineMs = 0
    step(online: boolean, recording: boolean, stepMs = HEALTH_STEP_MS): "wait" | "defer" | "roll_back" {
        if (online) this.onlineMs += stepMs
        if (this.onlineMs < HEALTH_DEADLINE_MS) return "wait"
        return recording ? "defer" : "roll_back"
    }
}

/** A plain HTTPS reach to the app's host: any HTTP answer means the network is up. */
export async function appReachable(serverUrl: string, fetchImpl: FetchLike = defaultFetch): Promise<boolean> {
    try {
        await httpRequest(fetchImpl, new URL(serverUrl).origin + "/", { method: "HEAD", headers: { "user-agent": "centralreform-recorder" }, redirect: "manual" }, { timeoutMs: 10_000, maxBytes: 64 * 1024 })
        return true
    } catch (err) {
        return err instanceof TooLargeError
    }
}

/** The agent's saved state says a recording is running. */
export function recordingNow(dataDir: string): boolean {
    return !!readJson<{ active?: string | null }>(join(dataDir, "state.json"), {}).active
}

function watchHealth(dir: string, version: string): void {
    let cfg: { serverUrl: string; dataDir: string } | null = null
    try {
        cfg = loadConfig(configPathFrom(process.argv.slice(2)))
    } catch {
        cfg = null // the agent reports a bad config itself; without it the box counts as offline
    }
    const deadline = new HealthDeadline()
    const timer = setInterval(() => {
        void (async () => {
            const p = readJson<CurrentPointer | null>(join(dir, CURRENT_FILE), null)
            if (!p || p.version !== version || !p.trial) return clearInterval(timer)
            const online = cfg ? await appReachable(cfg.serverUrl) : false
            const what = deadline.step(online, cfg ? recordingNow(cfg.dataDir) : false)
            if (what === "roll_back" && healthDeadlinePassed(dir, version)) {
                console.error(`version ${version} sent no good heartbeat within ${HEALTH_DEADLINE_MS / 60_000} online minutes; rolled back`)
                process.exit(RESTART_EXIT_CODE)
            }
        })()
    }, HEALTH_STEP_MS)
    timer.unref()
}

if (require.main === module) {
    const dir = __dirname
    process.env.CR_RECORDER_HOME = dir
    process.env.CR_RECORDER_LAUNCHED = "1"
    const picked = pickAgent(dir)
    if (picked.version) watchHealth(dir, picked.version)
    require(picked.file)
}
