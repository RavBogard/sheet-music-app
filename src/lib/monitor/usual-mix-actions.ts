import { richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { assertMonitorAccess, computeStateAgeSeconds, isStateStale, loadMixerStateMeta } from "@/lib/mcp/server-monitor"
import { MIXER_ORG_ID } from "@/lib/org/features-client"
import { monitorList, positionLabel } from "@/lib/stage/derive"
import * as store from "@/lib/stage/store"
import type { BusAssignment } from "@/types/monitor"
import type { BusInfo, ChannelInfo } from "@/types/monitor"
import type { PositionItem, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { activeOccupants } from "./bus-index"
import type { MixSnapshot } from "./saved-mixes"
import { coerceUsualMix, mergeUsualMix, resolveUsualMix, toUsualMix, usualMixPath, type ResolvedUsualMix, type UsualMix } from "./usual-mix"

/**
 * The musician's own usual-mix actions from the /monitor screen
 * (DESIGN-MONITORS.md 3.4, slice C): "Load my usual mix" (through `recallMix`
 * with `source: 'usual'`), "Save this as my usual mix", and the small read that
 * labels each wedge by position. Every one is the CALLER'S OWN: it needs an
 * active grant for the caller on that bus (an engineer or admin included),
 * and works from the stage plan the grant came from. Usual mixes are never read
 * or written for anyone else here.
 */

type DB = FirebaseFirestore.Firestore

const isErr = (v: unknown): v is RichErrorEnvelope => !!v && typeof v === "object" && (v as { ok?: unknown }).ok === false

export interface UsualContext {
    grant: BusAssignment
    occupants: BusAssignment[]
    room: StageRoom
    snapshot: StagePlanSnapshot
}

/** The caller's own active grant on `bus` and the stage plan it came from, or a refusal. */
export async function usualContext(db: DB, uid: string, bus: number, busAssignments: unknown, now: number): Promise<UsualContext | RichErrorEnvelope> {
    const slot = (busAssignments as Record<string, BusAssignment | BusAssignment[] | null> | undefined)?.[String(bus)]
    const occupants = activeOccupants(slot, now)
    const grant = occupants.find((o) => o.userId === uid)
    if (!grant) {
        return richError(
            "usual_mix_no_grant",
            `You have no wedge control on bus ${bus} right now, so there is no usual mix to use.`,
            { busIndex: bus },
            "Your usual mix works on a wedge you hold from the stage plan.",
        )
    }
    const plan = grant.setlistId ? await store.getPlan(db, MIXER_ORG_ID, grant.setlistId) : null
    const room = plan ? await store.getRoom(db, MIXER_ORG_ID, plan.roomId) : null
    if (!plan || !room) {
        return richError(
            "usual_mix_no_plan",
            "This wedge was not given to you from a stage plan, so a usual mix cannot be matched to the stage.",
            { busIndex: bus },
            "The sound engineer's hand assignment has no stage plan behind it.",
        )
    }
    return { grant, occupants, room, snapshot: plan.finalSnapshot ?? store.planSnapshot(plan) }
}

// ── load ────────────────────────────────────────────────────────────────────

export interface UsualRecall {
    saved: MixSnapshot
    resolved: ResolvedUsualMix
    updatedAt: number
}

/**
 * A usual mix as a recall snapshot for `bus`: levels from `resolveUsualMix`
 * (held to the ceilings), never a bus master. Channel names come from the desk
 * as it is now, so the recall matches by index.
 */
export async function usualRecallFor(
    db: DB,
    uid: string,
    bus: number,
    config: { busAssignments?: unknown; ceilings?: unknown },
    channels: Array<Pick<ChannelInfo, "index" | "name">>,
    now: number,
): Promise<UsualRecall | RichErrorEnvelope> {
    const ctx = await usualContext(db, uid, bus, config.busAssignments, now)
    if (isErr(ctx)) return ctx
    const snap = await db.doc(usualMixPath(uid)).get()
    const mix: UsualMix | null = snap.exists ? coerceUsualMix(uid, snap.data()) : null
    if (!mix) {
        return richError(
            "usual_mix_none",
            "You have no usual mix saved yet.",
            { busIndex: bus },
            "Use Save this as my usual mix once your wedge sounds right.",
        )
    }
    const resolved = resolveUsualMix(mix, ctx.room, ctx.snapshot, bus, config.ceilings)
    const nameOf = new Map(channels.map((c) => [c.index, c.name]))
    return {
        resolved,
        updatedAt: mix.updatedAt,
        saved: {
            id: "usual",
            busIndex: bus,
            kind: "named",
            name: null,
            serviceType: null,
            ownerUid: uid,
            createdAt: mix.updatedAt,
            sends: resolved.targets.map((t) => ({ channelIndex: t.ch, channelName: nameOf.get(t.ch) ?? "", level: t.level, on: t.on })),
            master: null,
        },
    }
}

// ── save ────────────────────────────────────────────────────────────────────

export async function saveMyUsualMix(db: DB, uid: string, args: { busIndex?: number }) {
    const access = await assertMonitorAccess(db, uid)
    if (isErr(access)) return access
    const bus = args.busIndex ?? access.ownedBuses[0]
    if (!Number.isInteger(bus) || (bus as number) < 1 || (bus as number) > 5) {
        return richError("invalid_bus_index", "Pass a wedge bus from 1 to 5.", { busIndex: args.busIndex ?? null })
    }
    const now = Date.now()
    const ctx = await usualContext(db, uid, bus as number, access.config.busAssignments, now)
    if (isErr(ctx)) return ctx
    if (ctx.occupants.length !== 1) {
        return richError(
            "usual_mix_shared_wedge",
            "This wedge is shared, so it does not belong to one person's usual mix.",
            { busIndex: bus },
            "A usual mix is saved from a wedge only one person holds.",
        )
    }
    const { snapshot, updatedAt } = await loadMixerStateMeta(db)
    const live = (Array.isArray(snapshot?.buses) ? (snapshot!.buses as BusInfo[]) : []).find((b) => b?.index === bus)
    if ((snapshot as { x32Connected?: unknown } | null)?.x32Connected === false || !live || !Array.isArray(live.sends) || isStateStale(computeStateAgeSeconds(updatedAt, now))) {
        return richError(
            "monitor_state_unavailable",
            "The mixer's levels for this wedge are not current, so nothing was saved.",
            { busIndex: bus },
            "Check that the studio PC and the desk are on, then try again.",
        )
    }
    const sends = live.sends.filter((s) => typeof s?.channelIndex === "number" && typeof s.level === "number")
    if (sends.length === 0 || sends.every((s) => s.on === false || s.level <= 0)) {
        return richError(
            "usual_mix_nothing_usable",
            "Every send on this wedge is down or off, so there is no mix to save.",
            { busIndex: bus },
            "Set your wedge the way you like it, then save.",
        )
    }
    const unconfirmed = Array.isArray(snapshot?.unconfirmed) ? snapshot!.unconfirmed.filter((k): k is string => typeof k === "string") : []
    const part = toUsualMix(
        sends.map((s) => ({ channelIndex: s.channelIndex, level: s.level, on: s.on !== false })),
        ctx.room,
        ctx.snapshot,
        bus as number,
        uid,
        unconfirmed,
    )
    if (!part) {
        return richError(
            "usual_mix_nothing_usable",
            "None of the sends on this wedge could be matched to this week's stage, so nothing was saved.",
            { busIndex: bus },
            "Try again once the stage plan and the desk agree.",
        )
    }
    const ref = db.doc(usualMixPath(uid))
    await db.runTransaction(async (tx) => {
        const cur = await tx.get(ref)
        const prev = cur.exists ? coerceUsualMix(uid, cur.data()) : null
        // Not a setlist write (the guard does not flag it): monitor-live/usual/people/{uid} (a person's usual wedge mix)
        tx.set(ref, mergeUsualMix(prev, uid, part, { setlistId: ctx.grant.setlistId ?? "", bus: bus as number }, now))
    })
    return { ok: true as const, busIndex: bus as number, savedAt: now, sources: Object.keys(part.others).length + 1 }
}

// ── the screen's read: which wedge is whose ─────────────────────────────────

export interface MyWedge {
    busIndex: number
    /** The position on the plan ("Vocals (Guitar)"), when the wedge came from a plan. */
    position?: string
    /** The wedge's label on the plan ("Wedge 3"). */
    wedge?: string
    shared: boolean
    /** The grant came from a stage plan, so a usual mix can be saved and loaded here. */
    fromPlan: boolean
    /** When the grant stops (epoch ms), if it has an end. */
    expiresAt?: number
}

export async function getMyWedges(db: DB, uid: string) {
    const access = await assertMonitorAccess(db, uid)
    if (isErr(access)) return access
    const now = Date.now()
    const slots = (access.config.busAssignments ?? {}) as Record<string, BusAssignment | BusAssignment[] | null>
    const plans = new Map<string, { room: StageRoom; snapshot: StagePlanSnapshot } | null>()
    const wedges: MyWedge[] = []
    for (const bus of access.ownedBuses) {
        const occupants = activeOccupants(slots[String(bus)], now)
        const grant = occupants.find((o) => o.userId === uid)
        if (!grant) continue
        const wedge: MyWedge = { busIndex: bus, shared: occupants.length > 1, fromPlan: false, ...(typeof grant.expiresAt === "number" ? { expiresAt: grant.expiresAt } : {}) }
        if (grant.setlistId) {
            if (!plans.has(grant.setlistId)) {
                const plan = await store.getPlan(db, MIXER_ORG_ID, grant.setlistId)
                const room = plan ? await store.getRoom(db, MIXER_ORG_ID, plan.roomId) : null
                plans.set(grant.setlistId, plan && room ? { room, snapshot: plan.finalSnapshot ?? store.planSnapshot(plan) } : null)
            }
            const found = plans.get(grant.setlistId)
            if (found) {
                wedge.fromPlan = true
                const pos = grant.positionId ? found.snapshot.items.find((i): i is PositionItem => i.kind === "position" && i.id === grant.positionId) : undefined
                if (pos) wedge.position = positionLabel(pos)
                const row = monitorList(found.room, found.snapshot).find((r) => r.bus === bus)
                if (row) wedge.wedge = row.label
            }
        }
        wedges.push(wedge)
    }
    const usual = await db.doc(usualMixPath(uid)).get()
    const mix = usual.exists ? coerceUsualMix(uid, usual.data()) : null
    return { ok: true as const, wedges, usual: mix ? { updatedAt: mix.updatedAt } : null }
}
