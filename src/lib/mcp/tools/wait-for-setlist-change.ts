import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { rowOrg } from "@/lib/mcp/org-context"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"
import { logger } from "@/lib/logger"
import {
    readVersion,
    richError,
    type RichErrorEnvelope,
} from "@/lib/mcp/error-envelopes"

/**
 * W-04 Track B-cheap — long-poll setlist change observer.
 *
 * Blocks server-side until either:
 *   (a) the setlist's `version` (or any of its tracks' `version`) advances
 *       past `sinceVersion`, or
 *   (b) `timeoutSec` elapses with no change.
 *
 * Fits cleanly inside MCP's request/response model — no SSE plumbing, no
 * reconnect logic, no token-refresh dance. Agents chain successive calls
 * if they want to wait longer than WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC.
 *
 * Why long-poll over real SSE: see `.paul/research/w-plans/W-004-bidirectional-sync.md`.
 * In short — MCP's transport doesn't have a clean streaming idiom yet, and
 * Vercel function lifetime + Firebase token-refresh make SSE materially
 * more expensive for unclear benefit at the agent's current use pattern.
 */

export interface WaitForSetlistChangeArgs {
    setlistId: string
    sinceVersion: number
    /** Default 30, clamped to [1, WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC]. */
    timeoutSec?: number
    /** When true, the response includes the full get_setlist payload. */
    includeFullState?: boolean
}

export interface WaitForSetlistChangeChange {
    entity: "setlist" | "track"
    id: string
    version: number
    kind: "update" | "insert" | "delete"
    at?: string
}

export interface WaitForSetlistChangeResult {
    changed: boolean
    currentVersion: number
    changes?: WaitForSetlistChangeChange[]
    setlist?: unknown // full get_setlist payload when includeFullState
    /** Tool will set `timedOut: true` instead of `changed: false` for clarity. */
    timedOut?: boolean
    /** On a timeout: what to do next (call again). */
    hint?: string
}

// Cycle-2 REG-001b: errors return the canonical rich envelope.
export type WaitForSetlistChangeError = RichErrorEnvelope

/**
 * The real ceiling on one wait. Every MCP route has `maxDuration = 60`
 * (src/app/api/{mcp,ops/mcp,platform/mcp}/route.ts); a 60-second wait plus
 * auth, the tenant plan and the Firestore reads around it was cut off by the
 * platform and the caller saw a dead call. 45 leaves 15 seconds for all of
 * that. `wait-for-setlist-change-cap.test.ts` holds this against the routes.
 */
export const WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC = 45
/** What the schema still accepts (older callers pass 60); anything above the ceiling waits the ceiling. */
export const WAIT_FOR_SETLIST_CHANGE_ACCEPTED_TIMEOUT_SEC = 60
export const WAIT_FOR_SETLIST_CHANGE_DEFAULT_TIMEOUT_SEC = 30

function timedOutHint(currentVersion: number): string {
    return `No change yet. Call wait_for_setlist_change again with sinceVersion ${currentVersion} to keep waiting.`
}

/**
 * Take a single snapshot of setlist + tracks state and synthesize the
 * change list relative to `sinceVersion`. Used both for the immediate-
 * return path (version already advanced) and for the post-trigger
 * resolution after a listener fires.
 */
async function snapshotState(
    db: FirebaseFirestore.Firestore,
    setlistId: string,
    sinceVersion: number,
): Promise<{
    currentVersion: number
    setlistData: Record<string, unknown> | null
    changes: WaitForSetlistChangeChange[]
}> {
    const setlistRef = db.collection("setlists").doc(setlistId)
    const setlistSnap = await setlistRef.get()
    if (!setlistSnap.exists) {
        return { currentVersion: 0, setlistData: null, changes: [] }
    }
    const setlistData = setlistSnap.data() as Record<string, unknown>
    const setlistVersion = readVersion(setlistData)
    const lastModifiedAt =
        typeof setlistData.lastModifiedAt === "string"
            ? setlistData.lastModifiedAt
            : undefined

    const tracksSnap = await db
        .collection("tracks")
        .where("setlistId", "==", setlistId)
        .get()

    const changes: WaitForSetlistChangeChange[] = []
    if (setlistVersion > sinceVersion) {
        changes.push({
            entity: "setlist",
            id: setlistId,
            version: setlistVersion,
            kind: "update",
            at: lastModifiedAt,
        })
    }
    for (const td of tracksSnap.docs) {
        const tdata = td.data() as Record<string, unknown>
        const tv = readVersion(tdata)
        if (tv > sinceVersion) {
            const trackLastMod =
                typeof tdata.lastModifiedAt === "string"
                    ? (tdata.lastModifiedAt as string)
                    : undefined
            changes.push({
                entity: "track",
                id: td.id,
                version: tv,
                kind: tv === 1 ? "insert" : "update",
                at: trackLastMod,
            })
        }
    }

    return {
        currentVersion: setlistVersion,
        setlistData,
        changes,
    }
}

export async function waitForSetlistChange(
    _uid: string,
    args: WaitForSetlistChangeArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<WaitForSetlistChangeResult | WaitForSetlistChangeError> {
    if (!args.setlistId) {
        return richError(
            "invalid_argument",
            "setlistId must be a non-empty string.",
            { field: "setlistId" },
        )
    }
    if (typeof args.sinceVersion !== "number" || args.sinceVersion < 0) {
        return richError(
            "invalid_argument",
            "sinceVersion must be a non-negative integer.",
            { field: "sinceVersion", value: args.sinceVersion },
        )
    }

    const timeoutSec = Math.min(
        WAIT_FOR_SETLIST_CHANGE_MAX_TIMEOUT_SEC,
        Math.max(1, args.timeoutSec ?? WAIT_FOR_SETLIST_CHANGE_DEFAULT_TIMEOUT_SEC),
    )
    // The wait is measured from here, so the reads before the listeners go
    // live count against it and the whole call stays inside the ceiling.
    const deadlineMs = Date.now() + timeoutSec * 1000

    initAdmin()
    const db = getFirestore()

    // BET-5 fix round: another tenant's setlist answers as not found (no wait,
    // no state). A missing setlist keeps the old wait-then-timeout behaviour.
    const owner = await db.collection("setlists").doc(args.setlistId).get()
    if (owner.exists && rowOrg((owner.data() as Record<string, unknown>).orgId) !== org) {
        return richError(
            "setlist_not_found",
            `Setlist '${args.setlistId}' was not found.`,
            { setlistId: args.setlistId },
            "Verify the id via list_setlists.",
        )
    }

    // Immediate-return path: if state has already advanced, no need to wait.
    const initial = await snapshotState(db, args.setlistId, args.sinceVersion)
    if (initial.changes.length > 0) {
        const result: WaitForSetlistChangeResult = {
            changed: true,
            currentVersion: initial.currentVersion,
            changes: initial.changes,
        }
        if (args.includeFullState && initial.setlistData) {
            const tracksSnap = await db
                .collection("tracks")
                .where("setlistId", "==", args.setlistId)
                .orderBy("order", "asc")
                .get()
            result.setlist = {
                id: args.setlistId,
                ...initial.setlistData,
                tracks: tracksSnap.docs.map((t) => ({
                    id: t.id,
                    ...t.data(),
                })),
            }
        }
        return result
    }

    // Listener path: race two onSnapshot subscriptions against a timeout.
    // Whichever resolves first wins; both unsubscribes always run in finally.
    return new Promise<WaitForSetlistChangeResult>((resolve) => {
        let resolved = false
        let unsubscribeSetlist: (() => void) | null = null
        let unsubscribeTracks: (() => void) | null = null
        let timer: NodeJS.Timeout | null = null

        const cleanup = () => {
            if (unsubscribeSetlist) {
                try {
                    unsubscribeSetlist()
                } catch (err) {
                    logger.warn("[mcp] waitForSetlistChange setlist unsubscribe", {
                        err: err instanceof Error ? err.message : String(err),
                    })
                }
                unsubscribeSetlist = null
            }
            if (unsubscribeTracks) {
                try {
                    unsubscribeTracks()
                } catch (err) {
                    logger.warn("[mcp] waitForSetlistChange tracks unsubscribe", {
                        err: err instanceof Error ? err.message : String(err),
                    })
                }
                unsubscribeTracks = null
            }
            if (timer) {
                clearTimeout(timer)
                timer = null
            }
        }

        const resolveOnce = async (timedOut: boolean) => {
            if (resolved) return
            resolved = true
            let snap = await snapshotState(
                db,
                args.setlistId,
                args.sinceVersion,
            )
            // F-005 fix (b) — true currentVersion on timeout. Pre-fix the
            // timeout path returned snap.currentVersion which cowork
            // observed stale (currentVersion=N reported when the actual
            // setlist had advanced to N+1). Do an explicit fresh
            // setlistRef.get() on the timeout branch to guarantee the
            // reported version reflects committed state. If the fresh read
            // shows the version has advanced, promote the timeout to a
            // changed:true result with the full change list re-snapshotted.
            if (timedOut && snap.changes.length === 0) {
                const freshSetlist = await db
                    .collection("setlists")
                    .doc(args.setlistId)
                    .get()
                const freshVersion = freshSetlist.exists
                    ? readVersion(
                          freshSetlist.data() as Record<string, unknown>,
                      )
                    : 0
                if (freshVersion > args.sinceVersion) {
                    snap = await snapshotState(
                        db,
                        args.setlistId,
                        args.sinceVersion,
                    )
                } else {
                    cleanup()
                    resolve({
                        changed: false,
                        currentVersion: freshVersion,
                        timedOut: true,
                        hint: timedOutHint(freshVersion),
                    })
                    return
                }
            }
            cleanup()
            const result: WaitForSetlistChangeResult = {
                changed: snap.changes.length > 0,
                currentVersion: snap.currentVersion,
                changes: snap.changes,
            }
            if (args.includeFullState && snap.setlistData) {
                const tracksSnap = await db
                    .collection("tracks")
                    .where("setlistId", "==", args.setlistId)
                    .orderBy("order", "asc")
                    .get()
                result.setlist = {
                    id: args.setlistId,
                    ...snap.setlistData,
                    tracks: tracksSnap.docs.map((t) => ({
                        id: t.id,
                        ...t.data(),
                    })),
                }
            }
            resolve(result)
        }

        const onChange = () => {
            // Re-snapshot in resolveOnce; cheap and avoids double-firing
            // if both listeners trigger near-simultaneously.
            resolveOnce(false)
        }

        try {
            unsubscribeSetlist = db
                .collection("setlists")
                .doc(args.setlistId)
                .onSnapshot((s) => {
                    const data = s.data()
                    if (!data) return
                    if (readVersion(data) > args.sinceVersion) onChange()
                })
            unsubscribeTracks = db
                .collection("tracks")
                .where("setlistId", "==", args.setlistId)
                .onSnapshot((qs) => {
                    for (const td of qs.docs) {
                        if (readVersion(td.data()) > args.sinceVersion) {
                            onChange()
                            return
                        }
                    }
                })
        } catch (err) {
            logger.error("[mcp] waitForSetlistChange listener setup failed", {
                setlistId: args.setlistId,
                err: err instanceof Error ? err.message : String(err),
            })
            resolved = true
            cleanup()
            resolve({ changed: false, currentVersion: initial.currentVersion })
            return
        }

        // F-005 fix (a) — close the subscription race. There is a window
        // between the initial snapshotState (line ~141) and the listeners
        // going live. A write that lands inside that window can be missed
        // by both: the initial snapshot saw the pre-write state, and the
        // onSnapshot's first callback may not always fire reliably in
        // server-side Admin SDK use (cowork 2026-05-17 repro: parallel
        // wait + write timed out 15s later with stale state, even though
        // the write landed in ~50ms). Synchronously re-check state HERE
        // after the listeners are registered. If a change has landed,
        // resolve immediately; otherwise arm the timeout.
        void (async () => {
            const postSubCheck = await snapshotState(
                db,
                args.setlistId,
                args.sinceVersion,
            )
            if (resolved) return
            if (postSubCheck.changes.length > 0) {
                resolveOnce(false)
                return
            }
            timer = setTimeout(() => {
                resolveOnce(true)
            }, Math.max(0, deadlineMs - Date.now()))
        })()
    })
}
