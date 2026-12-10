import { existsSync } from "node:fs"
import { join } from "node:path"

import { CURRENT_FILE, versionFile, type CurrentPointer } from "./updater"
import { readJson, writeJsonAtomic } from "./util/files"
import { SEMVER_RE } from "./util/safe"

/**
 * The service's entry point (`node recorder-launcher.cjs run`). Runs the
 * installed agent version named in `current.json`, or the base install
 * (`recorder-agent.cjs` beside it). A version on trial gets three starts to
 * report healthy (one good heartbeat); after that the launcher goes back to
 * the previous version.
 */

export const TRIAL_STARTS = 3

/** Which file to run, updating the trial count on disk. Pure apart from the pointer file. */
export function pickAgent(dir: string): string {
    const base = join(dir, "recorder-agent.cjs")
    const pointerPath = join(dir, CURRENT_FILE)
    const p = readJson<CurrentPointer | null>(pointerPath, null)
    if (!p || !SEMVER_RE.test(p.version)) return base
    let version = p.version
    if (p.trial) {
        const attempts = (p.attempts ?? 0) + 1
        if (attempts > TRIAL_STARTS && p.previous && SEMVER_RE.test(p.previous)) {
            version = p.previous
            writeJsonAtomic(pointerPath, { version, trial: false, attempts: 0, failed: p.version })
        } else writeJsonAtomic(pointerPath, { ...p, attempts })
    }
    const file = versionFile(dir, version)
    return existsSync(file) ? file : base
}

if (require.main === module) {
    const dir = __dirname
    process.env.CR_RECORDER_HOME = dir
    process.env.CR_RECORDER_LAUNCHED = "1"
    require(pickAgent(dir))
}
