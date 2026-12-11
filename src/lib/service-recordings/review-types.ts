/**
 * Service recording D2: what the leaders' review screen and the stems list
 * show. Plain JSON built field by field on the server (review.ts): no object
 * names, bucket names or tenant ids. Pure: client components import it.
 */

export type ReviewItemStatus = "live" | "held" | "hidden"

export interface ReviewItem {
    id: string
    kind: "song" | "teaching"
    title: string
    status: ReviewItemStatus
    startSec: number
    endSec: number
    /** 0..1 from the cutter; null when unknown. */
    confidence: number | null
    trackId: string | null
    songId: string | null
    /** A boundary change is waiting for the recorder to cut the clip again; the item cannot be released until then. */
    recutPending: boolean
    /** The recorder gave up cutting the pending edit (it is still held); a new edit asks again. */
    recutFailed: boolean
    /** A take that matched no setlist row and whose title a leader typed (it stays linked to no song). */
    titleTyped: boolean
}

/** A take that matched no setlist row: it is released only once a leader gave it a title or renamed it to a row. */
export function isUnmatchedTake(item: Pick<ReviewItem, "kind" | "trackId">): boolean {
    return item.kind === "song" && !item.trackId
}

/** An unmatched take with no typed title yet: Release is refused (server) and disabled (screen) until it has a title or a row. */
export function needsTitle(item: Pick<ReviewItem, "kind" | "trackId" | "titleTyped">): boolean {
    return isUnmatchedTake(item) && !item.titleTyped
}

/** A row of the service's own setlist, offered as a new name for a take. */
export interface ReviewRow {
    trackId: string
    title: string
    songId: string | null
}

export interface ReviewPage {
    service: { id: string; name: string; eventDate: string; state: string }
    /** members: a release is visible to signed-in members only, never public. */
    release: "auto" | "members"
    /** Whether the automatic release rule is on for this tenant. */
    ruleOn: boolean
    /** Length of the service in seconds (from the recording times or the items). */
    durationSec: number
    hasMix: boolean
    hasPeaks: boolean
    rows: ReviewRow[]
    items: ReviewItem[]
}

/** The whole-service waveform: one value 0..1000 per `binSec`. */
export interface ReviewPeaks {
    durationSec: number
    binSec: number
    peaks: number[]
}

/** One stored channel of a service (a part of a long channel is its own row). */
export interface StemRow {
    id: string
    channel: number
    name: string
    part: number | null
    /** The channel's peak level in dBFS, when known. */
    peakDb: number | null
    size: number
    /** Cold storage: the download may be slow to start and costs more. */
    cold: boolean
}

/** A service waiting for a leader's review (the Archive list, leaders only). */
export interface ReviewQueueEntry {
    id: string
    name: string
    eventDate: string
    /** Items the last manifest held (a count from processing time). */
    held: number
}

export const ITEM_ACTIONS = ["release", "hide", "rename", "bounds"] as const
export type ItemAction = (typeof ITEM_ACTIONS)[number]

const ORDER: Record<ReviewItemStatus, number> = { held: 0, live: 1, hidden: 2 }

/** Held first, then live, then hidden; each in service order. */
export function sortReviewItems(items: ReviewItem[]): ReviewItem[] {
    return [...items].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.startSec - b.startSec || a.id.localeCompare(b.id))
}

/** The shortest item the review screen will save. */
export const MIN_ITEM_SEC = 1

/** Keeps a boundary edit inside the service and at least MIN_ITEM_SEC long, moving only the edge being edited. */
export function clampBounds(edge: "start" | "end", startSec: number, endSec: number, durationSec: number): { startSec: number; endSec: number } {
    const dur = Math.max(durationSec, MIN_ITEM_SEC)
    let s = Math.round(startSec)
    let e = Math.round(endSec)
    if (edge === "start") s = Math.min(Math.max(0, s), e - MIN_ITEM_SEC)
    else e = Math.max(Math.min(dur, e), s + MIN_ITEM_SEC)
    s = Math.max(0, s)
    e = Math.min(Math.ceil(dur), e)
    return { startSec: s, endSec: e }
}

/** "1:02:03", "12:03" or seconds ("723") to whole seconds; null when it is neither. */
export function parseClock(text: string): number | null {
    const t = text.trim()
    if (/^\d{1,6}$/.test(t)) return Number(t)
    const m = /^(?:(\d{1,2}):)?(\d{1,3}):(\d{2})$/.exec(t)
    if (!m) return null
    const sec = Number(m[3])
    if (sec > 59) return null
    return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + sec
}
