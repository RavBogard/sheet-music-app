import type { PatchInput, PositionItem, StagePerson, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { ceilingFor, faderToDb } from "./limits"
import { sendLevelKey, sendOnKey } from "./target-key"

/**
 * A person's usual wedge mix (DESIGN-MONITORS.md 3.4). Pure: no Firestore, no
 * clock (callers pass `now`).
 *
 * Stored at `monitor-live/usual/people/{uid}`. Keyed by WHO and WHAT, never by
 * channel number or scribble-strip name: an input used by a filled position is
 * `person:<uid or contactId>`, so David's level in Daniel's wedge follows David
 * wherever he stands; an input used only by gear or a fixed mic is
 * `input:<house PatchInput id>`. "Me" is the person's own inputs this week,
 * held as an absolute level (`meDb`); everything else is relative to it, so
 * when Daniel turns himself up next week the rest keeps its balance. The bus
 * master is never part of it.
 */

export type SourceKey = `person:${string}` | `input:${string}`

export interface UsualMixEntry {
    /** dB relative to `meDb`. */
    offsetDb: number
    on: boolean
}

export interface UsualMixVersion {
    /** The person's own inputs, absolute dB on the X32 fader law. */
    meDb: number
    others: Record<string, UsualMixEntry>
    updatedAt: number
    updatedFrom: { setlistId: string; bus: number }
}

export interface UsualMix extends UsualMixVersion {
    uid: string
    /** Newest first, at most USUAL_HISTORY_KEEP: what "undo last week" restores. */
    history: UsualMixVersion[]
    /** Service keys already saved (newest first), so an hourly cron saves each service once. Undo leaves it alone. */
    savedServices?: string[]
}

export const USUAL_HISTORY_KEEP = 5
export const USUAL_SAVED_KEYS_KEEP = 10
/** Silence on the X32 fader law: everything at or below this is position 0. */
export const MIN_DB = -90

export const USUAL_MIX_ROOT = ["monitor-live", "usual", "people"] as const
export function usualMixPath(uid: string): string {
    return [...USUAL_MIX_ROOT, uid].join("/")
}

const round1 = (n: number) => Math.round(n * 10) / 10
const round4 = (n: number) => Math.round(n * 10_000) / 10_000

/** dB for a fader position, with silence as MIN_DB instead of null. */
export function levelToDb(level: number): number {
    const db = faderToDb(level)
    return db == null ? MIN_DB : Math.max(MIN_DB, db)
}

/** The inverse of `faderToDb` (the desk's four-segment taper), clamped to 0..1. */
export function dbToFader(db: number): number {
    if (!Number.isFinite(db) || db <= MIN_DB) return 0
    const f = db >= -10 ? (db + 30) / 40 : db >= -30 ? (db + 50) / 80 : db >= -60 ? (db + 70) / 160 : (db + 90) / 480
    return round4(Math.min(1, Math.max(0, f)))
}

// ── who is on which channel this week ───────────────────────────────────────

export interface ChannelSource {
    channel: number
    inputId: string
    /** uid, else contactId, of the person at the position using it. */
    personId?: string
    /** `person:<id>` when a person uses it. */
    personKey?: SourceKey
    inputKey: SourceKey
    wedgeSafe: boolean
}

type RoomLike = Pick<StageRoom, "patch">

function personIdOf(p: StagePerson | undefined): string | undefined {
    return p?.userId || p?.contactId || undefined
}

/**
 * Every input in use this week that has a console channel (house patch plus the
 * week's extras), by channel, with the keys a usual mix may hold for it.
 */
export function channelSources(room: RoomLike, snap: Pick<StagePlanSnapshot, "items" | "people" | "extraInputs">): Map<number, ChannelSource> {
    const inputs = new Map<string, PatchInput>()
    for (const i of room.patch?.inputs ?? []) inputs.set(i.id, i)
    for (const i of snap.extraInputs ?? []) inputs.set(i.id, i)
    const users = new Map<string, string | undefined>()
    for (const item of snap.items) {
        if (item.kind !== "position" && item.kind !== "gear") continue
        const pid = item.kind === "position" ? personIdOf(snap.people?.[(item as PositionItem).id]) : undefined
        for (const id of item.inputIds ?? []) {
            if (!users.has(id) || (!users.get(id) && pid)) users.set(id, pid)
        }
    }
    const out = new Map<number, ChannelSource>()
    for (const [inputId, personId] of users) {
        const input = inputs.get(inputId)
        if (!input || typeof input.channel !== "number" || out.has(input.channel)) continue
        out.set(input.channel, {
            channel: input.channel,
            inputId,
            ...(personId ? { personId, personKey: `person:${personId}` as SourceKey } : {}),
            inputKey: `input:${inputId}`,
            wedgeSafe: input.wedgeSafe !== false,
        })
    }
    return out
}

// ── saving: a bus snapshot to relative form ─────────────────────────────────

export interface BusSendLike {
    channelIndex: number
    level: number
    on: boolean
}

export interface UsualMixPart {
    meDb: number
    others: Record<string, UsualMixEntry>
    /**
     * The person had no input of their own this week: `meDb` is 0 and each
     * offset is the absolute level. The merge re-bases the offsets on the
     * stored `meDb` instead of renormalising everything to 0 dB.
     */
    noOwn?: true
}

/**
 * The relative form of one person's wedge at the end of a service. Sends the
 * bridge could not read (`unconfirmed`, W9) are skipped, never saved as zero;
 * so are channels not in use this week and `wedgeSafe: false` inputs. Two
 * channels with one key (a person with a vocal and a guitar) keep the louder.
 * Null when nothing usable was found.
 */
export function toUsualMix(
    sends: BusSendLike[],
    room: RoomLike,
    snap: Pick<StagePlanSnapshot, "items" | "people" | "extraInputs">,
    bus: number,
    uid: string,
    unconfirmed: readonly string[] = [],
): UsualMixPart | null {
    const sources = channelSources(room, snap)
    const skip = new Set(unconfirmed)
    const own: number[] = []
    const rest = new Map<string, { db: number; on: boolean }>()
    for (const s of sends) {
        const src = sources.get(s.channelIndex)
        if (!src || !src.wedgeSafe) continue
        if (skip.has(sendLevelKey(s.channelIndex, bus)) || skip.has(sendOnKey(s.channelIndex, bus))) continue
        const db = levelToDb(s.level)
        if (src.personId === uid) {
            own.push(db)
            continue
        }
        const key = src.personKey ?? src.inputKey
        const was = rest.get(key)
        rest.set(key, { db: was ? Math.max(was.db, db) : db, on: (was?.on ?? false) || s.on })
    }
    if (own.length === 0 && rest.size === 0) return null
    const meDb = own.length ? round1(Math.max(...own)) : 0
    const others: Record<string, UsualMixEntry> = {}
    for (const [key, v] of rest) others[key] = { offsetDb: round1(v.db - meDb), on: v.on }
    return own.length ? { meDb, others } : { meDb, others, noOwn: true }
}

function versionOf(m: UsualMixVersion): UsualMixVersion {
    return { meDb: m.meDb, others: m.others, updatedAt: m.updatedAt, updatedFrom: m.updatedFrom }
}

/**
 * Merge this service's part into the stored mix: keys absent this week are kept,
 * the previous version goes on top of `history` (at most five).
 */
export function mergeUsualMix(
    prev: UsualMix | null,
    uid: string,
    part: UsualMixPart,
    from: { setlistId: string; bus: number },
    now: number,
    serviceKey?: string,
): UsualMix {
    const history = prev ? [versionOf(prev), ...(prev.history ?? [])].slice(0, USUAL_HISTORY_KEEP) : []
    const saved = [...(serviceKey ? [serviceKey] : []), ...(prev?.savedServices ?? []).filter((k) => k !== serviceKey)].slice(0, USUAL_SAVED_KEYS_KEEP)
    // No own input this week: keep the stored meDb and re-base this week's
    // absolute levels on it, so the saved levels stay as they were read.
    const meDb = part.noOwn ? (prev?.meDb ?? 0) : part.meDb
    const others: Record<string, UsualMixEntry> = {}
    for (const [k, e] of Object.entries(part.others)) others[k] = part.noOwn ? { offsetDb: round1(e.offsetDb - meDb), on: e.on } : e
    return {
        uid,
        meDb,
        others: { ...(prev?.others ?? {}), ...others },
        updatedAt: now,
        updatedFrom: from,
        history,
        ...(saved.length ? { savedServices: saved } : {}),
    }
}

/** "Undo last week": the newest history entry becomes current. Null when there is none. */
export function undoUsualMix(mix: UsualMix): UsualMix | null {
    const [last, ...older] = mix.history ?? []
    if (!last) return null
    return { uid: mix.uid, ...versionOf(last), history: older, ...(mix.savedServices ? { savedServices: mix.savedServices } : {}) }
}

/** A stored document as a UsualMix, or null when it is not one. */
export function coerceUsualMix(uid: string, raw: unknown): UsualMix | null {
    if (!raw || typeof raw !== "object") return null
    const d = raw as Record<string, unknown>
    if (typeof d.meDb !== "number" || !d.others || typeof d.others !== "object") return null
    const from = (d.updatedFrom ?? {}) as Record<string, unknown>
    const version = (v: Record<string, unknown>): UsualMixVersion | null => {
        if (typeof v.meDb !== "number" || !v.others || typeof v.others !== "object") return null
        const f = (v.updatedFrom ?? {}) as Record<string, unknown>
        return {
            meDb: v.meDb,
            others: v.others as Record<string, UsualMixEntry>,
            updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
            updatedFrom: { setlistId: typeof f.setlistId === "string" ? f.setlistId : "", bus: typeof f.bus === "number" ? f.bus : 0 },
        }
    }
    const history = Array.isArray(d.history)
        ? (d.history as Array<Record<string, unknown>>).map((h) => (h && typeof h === "object" ? version(h) : null)).filter((h): h is UsualMixVersion => !!h)
        : []
    return {
        uid,
        meDb: d.meDb,
        others: d.others as Record<string, UsualMixEntry>,
        updatedAt: typeof d.updatedAt === "number" ? d.updatedAt : 0,
        updatedFrom: { setlistId: typeof from.setlistId === "string" ? from.setlistId : "", bus: typeof from.bus === "number" ? from.bus : 0 },
        history,
        ...(Array.isArray(d.savedServices) ? { savedServices: (d.savedServices as unknown[]).filter((k): k is string => typeof k === "string") } : {}),
    }
}

// ── loading: a usual mix to console targets ─────────────────────────────────

export interface SendTarget {
    ch: number
    level: number
    on: boolean
}

export interface ResolvedUsualMix {
    targets: SendTarget[]
    /** Sources in use this week the mix has never seen: they start off. */
    newSources: number
    /** `wedgeSafe: false` inputs, always off. */
    wedgeUnsafe: number
    /** Targets held down to the wedge ceiling. */
    clamped: number
}

/**
 * Console send targets for one wedge bus from a usual mix: for each input in use
 * this week, the person key first, then the input key; the level is
 * `meDb + offsetDb` on the fader law, held to `ceilingFor(..., 'send', bus, ch)`.
 * New sources and `wedgeSafe: false` inputs start off. Sources the mix knows
 * but absent this week are left out (and kept in the mix for next time).
 */
export function resolveUsualMix(
    mix: Pick<UsualMix, "uid" | "meDb" | "others">,
    room: RoomLike,
    snap: Pick<StagePlanSnapshot, "items" | "people" | "extraInputs">,
    bus: number,
    ceilings: unknown,
): ResolvedUsualMix {
    const out: ResolvedUsualMix = { targets: [], newSources: 0, wedgeUnsafe: 0, clamped: 0 }
    const sources = [...channelSources(room, snap).values()].sort((a, b) => a.channel - b.channel)
    for (const src of sources) {
        if (!src.wedgeSafe) {
            out.targets.push({ ch: src.channel, level: 0, on: false })
            out.wedgeUnsafe++
            continue
        }
        let db: number
        let on: boolean
        if (src.personId === mix.uid) {
            db = mix.meDb
            on = true
        } else {
            const entry = (src.personKey ? mix.others[src.personKey] : undefined) ?? mix.others[src.inputKey]
            if (!entry) {
                out.targets.push({ ch: src.channel, level: 0, on: false })
                out.newSources++
                continue
            }
            db = mix.meDb + entry.offsetDb
            on = entry.on
        }
        let level = dbToFader(db)
        const cap = ceilingFor(ceilings, "send", bus, src.channel)
        if (level > cap) {
            level = cap
            out.clamped++
        }
        out.targets.push({ ch: src.channel, level, on })
    }
    return out
}
