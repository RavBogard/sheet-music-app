import type { FirestoreDate } from "./models"

/**
 * Stage maps (docs/planning/2026-12-06-stage-maps/DESIGN.md §4).
 *
 * Three flat, org-scoped collections:
 *   stage_rooms/{id}    a room and its permanent sound system (house patch)
 *   stage_layouts/{id}  a reusable arrangement of a room
 *   stage_plans/{id}    one per setlist (`plan__${setlistId}`): a snapshot of a
 *                       layout, edited for the week, with the people in it
 *
 * Coordinates are abstract units on a 1000-wide canvas; `y` grows toward the
 * audience. Every row carries `orgId`; the server writes through the Admin SDK.
 */

export interface StageRoom {
    id: string
    orgId: string
    name: string
    venue?: string
    notes?: string
    canvas: { width: 1000; height: number }
    /** Walls, bima, doors, booth, floor boxes, labels. */
    base: BaseShape[]
    /** The room's permanent sound system. */
    patch: HousePatch
    /** CRC sanctuary only: final plans here drive wedge control and the desk plan (DESIGN-MONITORS.md). */
    consoleLinked?: boolean
    /** The console scene for this room, when a layout names none (monitors slice D). */
    consoleScene?: ConsoleScene
    updatedAt: FirestoreDate
    updatedBy: string
    rev: number
}

export type BaseShapeKind = "wall" | "area" | "platform" | "door" | "booth" | "floorbox" | "outlet" | "label"

export interface BaseShape {
    id: string
    kind: BaseShapeKind
    x: number
    y: number
    w?: number
    h?: number
    rot?: number
    points?: [number, number][]
    label?: string
}

export interface HousePatch {
    /** One per console channel that has a permanent home. */
    inputs: PatchInput[]
    /** Wedge mixes, mains, subs, matrices, record/stream feeds. */
    outputs: PatchOutput[]
    /** Console, stage boxes, snakes, amps, speakers, DI racks, Dante card. */
    devices: PatchDevice[]
    /** device/socket -> device/socket, the signal-flow diagram. */
    links: PatchLink[]
}

export interface PatchInput {
    id: string
    channel?: number
    source: string
    mic?: string
    di?: boolean
    stand?: string
    phantom?: boolean
    device?: string
    socket?: string
    notes?: string
    /** A fixed console strip name; when set, the desk plan uses it instead of "first name + instrument". */
    consoleName?: string
    /** false = never brought up in a usual-mix load (open lectern, ark and choir mics). Absent = safe. */
    wedgeSafe?: boolean
}

/** A console scene slot and the name it must carry before it may be recalled. */
export interface ConsoleScene {
    slot: number
    name: string
}

export type PatchOutputKind = "wedge" | "main" | "sub" | "fill" | "matrix" | "record" | "stream" | "other"

export interface PatchOutput {
    id: string
    kind: PatchOutputKind
    label: string
    bus?: number
    device?: string
    socket?: string
    notes?: string
}

export type PatchDeviceKind = "console" | "stagebox" | "snake" | "amp" | "speaker" | "processor" | "network" | "other"

export interface PatchDevice {
    id: string
    kind: PatchDeviceKind
    label: string
    model?: string
    location?: string
}

export interface PatchLink {
    id: string
    from: { device: string; socket?: string }
    to: { device: string; socket?: string }
    cable?: string
    label?: string
}

export interface StageLayout {
    id: string
    orgId: string
    roomId: string
    name: string
    /** Suggests this layout for these service types. */
    serviceTypes?: string[]
    items: StageItem[]
    notes?: string
    /** This layout's own console scene, overriding the room's. */
    consoleScene?: ConsoleScene
    updatedAt: FirestoreDate
    updatedBy: string
    rev: number
}

export interface PositionItem {
    id: string
    kind: "position"
    x: number
    y: number
    rot?: number
    role: string
    instrument?: string
    inputIds?: string[]
    wedgeId?: string
    seated?: boolean
    notes?: string
}

export interface WedgeItem {
    id: string
    kind: "wedge"
    x: number
    y: number
    rot?: number
    outputId: string
}

export type SeatingShape = "rows" | "arc" | "ring"

export interface SeatingItem {
    id: string
    kind: "seating"
    x: number
    y: number
    rot?: number
    label?: string
    shape: SeatingShape
    rows: number
    /** Chairs per row (rows) or per ring/arc band (arc, ring), front/inner first. */
    chairs: number[]
    radius?: number
    spanDeg?: number
    rowGap?: number
    aisles?: number
}

export interface FurnitureItem {
    id: string
    kind: "furniture"
    x: number
    y: number
    w?: number
    h?: number
    rot?: number
    /** ark, reading table, lectern, candle table, riser... */
    type: string
    label: string
}

export interface GearItem {
    id: string
    kind: "gear"
    x: number
    y: number
    rot?: number
    /** amp, DI box, keyboard rig, drum kit, mic on stand */
    type: string
    label: string
    inputIds?: string[]
}

export interface PowerItem {
    id: string
    kind: "power"
    x: number
    y: number
    label?: string
}

export interface CableItem {
    id: string
    kind: "cable"
    points: [number, number][]
    label?: string
    crossesWalkway?: boolean
}

export interface LabelItem {
    id: string
    kind: "label"
    x: number
    y: number
    text: string
}

export type StageItem =
    | PositionItem
    | WedgeItem
    | SeatingItem
    | FurnitureItem
    | GearItem
    | PowerItem
    | CableItem
    | LabelItem

export type StageItemKind = StageItem["kind"]

export interface StagePerson {
    name: string
    contactId?: string
    userId?: string
}

export interface StagePlanNotes {
    general?: string
    facilities?: string
    sound?: string
}

/** What a finalize recorded, so the next finalize can say what changed. */
export interface StagePlanSnapshot {
    items: StageItem[]
    people: Record<string, StagePerson>
    extraInputs?: PatchInput[]
    notes?: StagePlanNotes
}

export interface StagePlan {
    /** `plan__${setlistId}` (one plan per setlist). */
    id: string
    orgId: string
    setlistId: string
    roomId: string
    /** Provenance of the snapshot. */
    layoutId: string
    layoutName: string
    layoutRev: number
    /** Snapshot of the layout, edited for the week. */
    items: StageItem[]
    /** Keyed by position item id. */
    people: Record<string, StagePerson>
    /** One-off inputs this week that are not in the house patch. */
    extraInputs?: PatchInput[]
    notes?: StagePlanNotes
    status: "draft" | "final"
    /** Bumps on each finalize. */
    revision: number
    finalAt?: FirestoreDate
    finalBy?: string
    /** Digest of what was last sent. */
    finalDigest?: string
    /** Added (slice A): the content as last finalized, for planDiff. */
    finalSnapshot?: StagePlanSnapshot
    /** 22+ char random token, the no-login link key. */
    shareId: string
    updatedAt: FirestoreDate
    updatedBy: string
    /** Added (slice A): optimistic-concurrency counter, bumps on every write. */
    rev: number
}

export type StageView = "full" | "facilities" | "sound"

export interface StageRecipient {
    name: string
    email: string
    view: "facilities" | "sound"
}

/** Stage maps settings, server-only in `org_private/{orgId}.stageMaps` (src/lib/stage/settings.ts). */
export interface StageMapsSettings {
    emailEnabled: boolean
    recipients: StageRecipient[]
}

export const STAGE_COLLECTIONS = {
    rooms: "stage_rooms",
    layouts: "stage_layouts",
    plans: "stage_plans",
} as const

export function stagePlanIdFor(setlistId: string): string {
    return `plan__${setlistId}`
}
