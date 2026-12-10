import { existsSync, readdirSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"

import type { UploadItem } from "./uploader"
import { DAY } from "./util/time"

/**
 * Disk guard. A local file may be deleted only after the app confirmed its
 * upload AND four weeks have passed (DESIGN §4). Discarded recordings
 * (console off) and old local logs age out the same way. Nothing else is
 * ever deleted; when that is not enough room, the self-check's disk item
 * fails and the alert reaches people.
 */

export const KEEP_AFTER_CONFIRM_MS = 28 * DAY
export const KEEP_LOGS_MS = 30 * DAY

export interface PruneResult {
    files: number
    bytes: number
}

/** Deletes confirmed (or discarded) files past the keep time; marks their items `pruned`. */
export function pruneUploads(items: UploadItem[], now: number, discardedAt: (localId: string) => number | null, endedAt: (localId: string) => number | null = () => null): PruneResult {
    const out: PruneResult = { files: 0, bytes: 0 }
    for (const i of items) {
        // `local` (raw parts kept on this box, never uploaded): four weeks from the end of the recording.
        const since = i.state === "confirmed" ? (i.confirmedAt ?? null) : i.state === "discarded" ? discardedAt(i.localId) : i.state === "local" ? endedAt(i.localId) : null
        if (since === null || now - since < KEEP_AFTER_CONFIRM_MS) continue
        try {
            if (existsSync(i.path)) {
                const size = statSync(i.path).size
                rmSync(i.path, { force: true })
                out.files++
                out.bytes += size
            }
            i.state = "pruned"
        } catch {
            /* try again next round */
        }
    }
    return out
}

/** Deletes `agent-YYYY-MM-DD.log` files older than 30 days in our own log folder. */
export function pruneLogs(dir: string, now: number): number {
    let n = 0
    let names: string[] = []
    try {
        names = readdirSync(dir)
    } catch {
        return 0
    }
    for (const name of names) {
        const m = /^agent-(\d{4}-\d{2}-\d{2})\.log$/.exec(name)
        if (!m) continue
        const day = Date.parse(`${m[1]}T00:00:00Z`)
        if (Number.isFinite(day) && now - day > KEEP_LOGS_MS) {
            rmSync(join(dir, name), { force: true })
            n++
        }
    }
    return n
}
