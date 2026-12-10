import { existsSync } from "node:fs"
import { join } from "node:path"

import { CURRENT_FILE, versionFile, type CurrentPointer } from "./updater"
import { readJson, writeJsonAtomic } from "./util/files"
import { SEMVER_RE } from "./util/safe"

/**
 * The service's entry point (`node recorder-launcher.cjs run`). Runs the
 * installed agent version named in `current.json`, or the base install
 * (`recorder-agent.cjs` beside it). A version on trial must report healthy
 * (one good heartbeat) within HEALTH_DEADLINE_MS and within three starts;
 * otherwise the launcher goes back to the previous version and records the
 * failed one, which the updater then never installs again.
 */

export const TRIAL_STARTS = 3
export const HEALTH_DEADLINE_MS = 15 * 60_000
/** Exit code the service wrapper restarts on (platform.ts RESTART_EXIT_CODE). */
const RESTART_EXIT_CODE = 75

function rollBack(pointerPath: string, p: CurrentPointer): string {
    const version = p.previous!
    const failed = [...new Set([...(p.failed ?? []), p.version])]
    writeJsonAtomic(pointerPath, { version, trial: false, attempts: 0, failed } satisfies CurrentPointer)
    return version
}

/** Which file to run (and its version), updating the trial count on disk. */
export function pickAgent(dir: string): { file: string; version: string | null } {
    const base = join(dir, "recorder-agent.cjs")
    const pointerPath = join(dir, CURRENT_FILE)
    const p = readJson<CurrentPointer | null>(pointerPath, null)
    if (!p || !SEMVER_RE.test(p.version)) return { file: base, version: null }
    let version = p.version
    if (p.trial) {
        const attempts = (p.attempts ?? 0) + 1
        if (attempts > TRIAL_STARTS && p.previous && SEMVER_RE.test(p.previous)) version = rollBack(pointerPath, p)
        else writeJsonAtomic(pointerPath, { ...p, attempts })
    }
    const file = versionFile(dir, version)
    return existsSync(file) ? { file, version } : { file: base, version: null }
}

/**
 * Called once the health deadline has passed: a version still on trial never
 * sent a good heartbeat, even if it did not crash. Rolls it back; true when it did.
 */
export function healthDeadlinePassed(dir: string, version: string): boolean {
    const pointerPath = join(dir, CURRENT_FILE)
    const p = readJson<CurrentPointer | null>(pointerPath, null)
    if (!p || p.version !== version || !p.trial || !p.previous || !SEMVER_RE.test(p.previous)) return false
    rollBack(pointerPath, p)
    return true
}

if (require.main === module) {
    const dir = __dirname
    process.env.CR_RECORDER_HOME = dir
    process.env.CR_RECORDER_LAUNCHED = "1"
    const picked = pickAgent(dir)
    if (picked.version) {
        const v = picked.version
        setTimeout(() => {
            if (healthDeadlinePassed(dir, v)) {
                console.error(`version ${v} sent no good heartbeat within ${HEALTH_DEADLINE_MS / 60_000} minutes; rolled back`)
                process.exit(RESTART_EXIT_CODE)
            }
        }, HEALTH_DEADLINE_MS).unref()
    }
    require(picked.file)
}
