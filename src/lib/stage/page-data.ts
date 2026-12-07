import { getOrgConfig } from "@/lib/org/get-org-config"
import { rowOrg } from "@/lib/mcp/org-context"
import type { OrgId } from "@/lib/org/types"
import { stagePlanIdFor, type StageLayout, type StagePlan, type StageRoom } from "@/types/stage"
import * as store from "./store"
import { loadSoundExtras, type SoundExtras } from "./sound-extras"
import { formatStageDate, planContentView, roomView, type StagePageView } from "./view"

/**
 * Stage maps — server loaders for the plan page, the public share page and the
 * printed sheet. Admin SDK only. Every read is org-scoped through store.ts;
 * the share lookup takes its tenant from the plan it finds, never the host.
 */

type DB = FirebaseFirestore.Firestore

export interface TenantClock {
    timeZone: string
    host: string | null
}

export async function tenantClock(org: OrgId): Promise<TenantClock> {
    const config = await getOrgConfig(org).catch(() => null)
    return { timeZone: config?.locale?.timeZone ?? "America/Chicago", host: config?.domains?.primary ?? null }
}

export function shareUrlFor(shareId: string, clock: Pick<TenantClock, "host">): string | null {
    return clock.host ? `https://${clock.host}/stage/s/${shareId}` : null
}

export function buildPageView(plan: StagePlan, room: StageRoom, setlist: { id: string; name: string; eventDate?: unknown; date?: unknown } | null, clock: Pick<TenantClock, "timeZone">): StagePageView {
    const asOf = formatStageDate(plan.updatedAt, clock.timeZone, true)
    const finalAt = plan.status === "final" ? formatStageDate(plan.finalAt, clock.timeZone, true) : undefined
    const serviceDate = formatStageDate(setlist?.eventDate ?? setlist?.date, clock.timeZone, false)
    return {
        setlist: { id: plan.setlistId, name: setlist?.name ?? "", ...(serviceDate ? { serviceDate } : {}) },
        room: roomView(room),
        plan: planContentView(plan),
        ...(asOf ? { asOf } : {}),
        ...(finalAt ? { finalAt } : {}),
    }
}

export interface LayoutChoice {
    id: string
    name: string
    roomId: string
    roomName: string
    suggested: boolean
}

export interface StagePlanPageData {
    setlist: { id: string; name: string; serviceDate?: string }
    view: StagePageView | null
    /** The plan exists but its room is gone. */
    roomMissing: boolean
    shareUrl: string | null
    layouts: LayoutChoice[]
    /** Console-linked CRC rooms only: unsigned wedge people and the desk-sync status (the sound view). */
    sound?: SoundExtras
}

function layoutChoices(layouts: StageLayout[], rooms: StageRoom[], serviceType: string | null | undefined): LayoutChoice[] {
    const roomName = new Map(rooms.map((r) => [r.id, r.name]))
    return layouts
        .filter((l) => roomName.has(l.roomId))
        .map((l) => ({ id: l.id, name: l.name, roomId: l.roomId, roomName: roomName.get(l.roomId)!, suggested: !!serviceType && !!l.serviceTypes?.includes(serviceType) }))
        .sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.roomName.localeCompare(b.roomName) || a.name.localeCompare(b.name))
}

/** The plan page for a setlist of this tenant; null when the setlist is not this tenant's. */
export async function loadStagePlanPage(db: DB, org: OrgId, setlistId: string): Promise<StagePlanPageData | null> {
    const setlist = await store.loadSetlistBrief(db, org, setlistId)
    if (!setlist) return null
    const [plan, layouts, rooms, clock] = await Promise.all([
        store.getPlan(db, org, setlistId),
        store.listLayouts(db, org),
        store.listRooms(db, org),
        tenantClock(org),
    ])
    const serviceDate = formatStageDate(setlist.eventDate ?? setlist.date, clock.timeZone, false)
    const room = plan ? rooms.find((r) => r.id === plan.roomId) ?? null : null
    const sound = plan && room ? await loadSoundExtras(db, org, plan, room) : null
    return {
        setlist: { id: setlist.id, name: setlist.name, ...(serviceDate ? { serviceDate } : {}) },
        view: plan && room ? buildPageView(plan, room, setlist, clock) : null,
        roomMissing: !!plan && !room,
        shareUrl: plan ? shareUrlFor(plan.shareId, clock) : null,
        layouts: layoutChoices(layouts, rooms, setlist.serviceType),
        ...(sound ? { sound } : {}),
    }
}

export interface SharedStage {
    orgId: OrgId
    view: StagePageView
    shareUrl: string | null
}

/**
 * The public share page's data. The share key is the only input: the plan
 * found must carry exactly that key and the deterministic id of its own
 * setlist, and its room and setlist are read in the plan's own tenant. Any
 * miss is null (the page answers 404 and says nothing about why).
 */
export async function loadSharedStage(db: DB, shareId: string): Promise<SharedStage | null> {
    const plan = await store.getPlanByShareId(db, shareId)
    if (!plan || plan.shareId !== shareId || plan.id !== stagePlanIdFor(plan.setlistId)) return null
    const org = rowOrg(plan.orgId)
    const [room, setlist, clock] = await Promise.all([store.getRoom(db, org, plan.roomId), store.loadSetlistBrief(db, org, plan.setlistId), tenantClock(org)])
    if (!room) return null
    return { orgId: org, view: buildPageView(plan, room, setlist, clock), shareUrl: shareUrlFor(plan.shareId, clock) }
}
