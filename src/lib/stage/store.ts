import crypto from "node:crypto"
import { FieldValue } from "firebase-admin/firestore"
import { rowOrg } from "@/lib/mcp/org-context"
import type { OrgId } from "@/lib/org/types"
import {
    STAGE_COLLECTIONS,
    stagePlanIdFor,
    type BaseShape,
    type HousePatch,
    type StageItem,
    type StageLayout,
    type StagePlan,
    type StagePlanSnapshot,
    type StageRoom,
} from "@/types/stage"
import { applyPlanOps, type PlanOp } from "./ops"
import { fillPeople, type FillReport, type PersonCandidate } from "./people"
import { writeInputHash } from "@/lib/mcp/write-receipts"

/**
 * Stage maps — server data functions (Admin SDK). Reused by the MCP tools now
 * and the web routes in slice C. Every read is org-scoped: a row of another
 * tenant reads exactly like an absent one (never leak that an id exists
 * elsewhere). Every write is optimistic: a doc that exists is replaced only
 * when the caller's `expectedRev` is its current `rev`.
 *
 * Write functions take `commit`: false runs every check and returns what the
 * write would produce without writing (the MCP dry run), true writes.
 */

type DB = FirebaseFirestore.Firestore

export type StoreError =
    | { ok: false; code: "not_found"; resource: "room" | "layout" | "plan"; id: string; message: string }
    | { ok: false; code: "setlist_not_found"; setlistId: string; message: string }
    | { ok: false; code: "stale_version"; resource: "room" | "layout" | "plan"; currentRev: number; expectedRev: number | null; message: string }
    | { ok: false; code: "in_use"; message: string; setlistIds: string[] }
    | { ok: false; code: "invalid"; message: string; index?: number }
    | { ok: false; code: "changed_since_preview"; message: string }
    | { ok: false; code: "too_large"; resource: "room" | "layout" | "plan"; bytes: number; limit: number; message: string }

function notFound(resource: "room" | "layout" | "plan", id: string): StoreError {
    return { ok: false, code: "not_found", resource, id, message: `No ${resource} '${id}' here.` }
}

function stale(resource: "room" | "layout" | "plan", currentRev: number, expectedRev: number | undefined): StoreError {
    return {
        ok: false,
        code: "stale_version",
        resource,
        currentRev,
        expectedRev: expectedRev ?? null,
        message:
            expectedRev === undefined
                ? `This ${resource} already exists (rev ${currentRev}); pass expectedRev: ${currentRev} to replace it.`
                : `This ${resource} changed since you read it (now rev ${currentRev}, you had ${expectedRev}). Read it again and resend.`,
    }
}

const rooms = (db: DB) => db.collection(STAGE_COLLECTIONS.rooms)
const layouts = (db: DB) => db.collection(STAGE_COLLECTIONS.layouts)
const plans = (db: DB) => db.collection(STAGE_COLLECTIONS.plans)

function revOf(d: Record<string, unknown> | undefined): number {
    return typeof d?.rev === "number" ? d.rev : 0
}

/**
 * Firestore stores no array directly inside an array, so a `points` list
 * ([x, y] pairs on walls and cables) is stored as `{x, y}` maps and turned back
 * into pairs on read. Everything above this file sees the designed shape.
 */
function isPlainObject(v: unknown): v is Record<string, unknown> {
    if (!v || typeof v !== "object") return false
    const proto = Object.getPrototypeOf(v)
    return proto === Object.prototype || proto === null
}

export function encodePoints<T>(value: T): T {
    if (Array.isArray(value)) return value.map(encodePoints) as unknown as T
    if (isPlainObject(value)) {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] =
                k === "points" && Array.isArray(v) && v.every((p) => Array.isArray(p))
                    ? (v as number[][]).map(([x, y]) => ({ x, y }))
                    : encodePoints(v)
        }
        return out as T
    }
    return value
}

export function decodePoints<T>(value: T): T {
    if (Array.isArray(value)) return value.map(decodePoints) as unknown as T
    if (isPlainObject(value)) {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] =
                k === "points" && Array.isArray(v) && v.every((p) => p && typeof p === "object" && !Array.isArray(p))
                    ? (v as Array<{ x: number; y: number }>).map((p) => [p.x, p.y])
                    : decodePoints(v)
        }
        return out as T
    }
    return value
}

/** A row of this tenant, or null (absent, or another tenant's). */
function scoped<T>(snap: FirebaseFirestore.DocumentSnapshot, org: OrgId): T | null {
    if (!snap.exists) return null
    const data = snap.data() as Record<string, unknown>
    if (rowOrg(data.orgId) !== org) return null
    return decodePoints({ ...data, id: snap.id }) as T
}

/** The no-login share key: 24 url-safe characters (144 random bits). */
export function newShareId(): string {
    return crypto.randomBytes(18).toString("base64url")
}

// ── rooms ───────────────────────────────────────────────────────────────────

export async function listRooms(db: DB, org: OrgId): Promise<StageRoom[]> {
    const snap = await rooms(db).where("orgId", "==", org).get()
    return snap.docs.map((d) => decodePoints({ ...(d.data() as StageRoom), id: d.id })).sort((a, b) => a.name.localeCompare(b.name))
}

export async function getRoom(db: DB, org: OrgId, id: string): Promise<StageRoom | null> {
    return scoped<StageRoom>(await rooms(db).doc(id).get(), org)
}

export interface RoomInput {
    /** Omit to create; give to replace an existing room (with expectedRev). */
    id?: string
    name: string
    venue?: string
    notes?: string
    canvasHeight?: number
    base: BaseShape[]
    patch: HousePatch
    consoleLinked?: boolean
}

export type SaveResult<T> = { ok: true; created: boolean; committed: boolean; doc: T; previousRev: number | null }

/**
 * Largest serialized room, layout or plan (without its finalSnapshot) we write.
 * Firestore caps a document at 1 MiB; a plan also carries finalSnapshot, a
 * second copy of its content, so each copy must stay well under half of that.
 */
export const MAX_DOC_BYTES = 400_000

export function docBytes(value: unknown): number {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8")
}

function tooLarge(resource: "room" | "layout" | "plan", value: unknown): StoreError | null {
    const bytes = docBytes(value)
    if (bytes <= MAX_DOC_BYTES) return null
    return {
        ok: false,
        code: "too_large",
        resource,
        bytes,
        limit: MAX_DOC_BYTES,
        message: `This ${resource} would be ${Math.ceil(bytes / 1000)} KB; the most a ${resource} can hold is ${MAX_DOC_BYTES / 1000} KB.`,
    }
}

function clean<T extends Record<string, unknown>>(o: T): T {
    for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k]
    return o
}

export async function saveRoom(
    db: DB,
    org: OrgId,
    uid: string,
    input: RoomInput,
    opts: { expectedRev?: number; commit: boolean },
): Promise<SaveResult<StageRoom> | StoreError> {
    return db.runTransaction(async (tx) => {
        const ref = input.id ? rooms(db).doc(input.id) : rooms(db).doc()
        let previous: StageRoom | null = null
        if (input.id) {
            previous = scoped<StageRoom>(await tx.get(ref), org)
            if (!previous) return notFound("room", input.id)
            if (opts.expectedRev !== revOf(previous as unknown as Record<string, unknown>)) return stale("room", previous.rev ?? 0, opts.expectedRev)
        }
        const doc = clean({
            id: ref.id,
            orgId: org,
            name: input.name,
            venue: input.venue,
            notes: input.notes,
            canvas: { width: 1000 as const, height: input.canvasHeight ?? previous?.canvas?.height ?? 600 },
            base: input.base,
            patch: input.patch,
            consoleLinked: input.consoleLinked,
            updatedBy: uid,
            rev: (previous?.rev ?? 0) + 1,
        }) as Omit<StageRoom, "updatedAt">
        const big = tooLarge("room", doc)
        if (big) return big
        // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
        if (opts.commit) tx.set(ref, encodePoints({ ...doc, updatedAt: FieldValue.serverTimestamp() }))
        return { ok: true as const, created: !previous, committed: opts.commit, doc: { ...doc, updatedAt: new Date().toISOString() }, previousRev: previous?.rev ?? null }
    })
}

// ── layouts ─────────────────────────────────────────────────────────────────

export async function listLayouts(db: DB, org: OrgId, roomId?: string): Promise<StageLayout[]> {
    let q = layouts(db).where("orgId", "==", org)
    if (roomId) q = q.where("roomId", "==", roomId)
    const snap = await q.get()
    return snap.docs.map((d) => decodePoints({ ...(d.data() as StageLayout), id: d.id })).sort((a, b) => a.name.localeCompare(b.name))
}

export async function getLayout(db: DB, org: OrgId, id: string): Promise<StageLayout | null> {
    return scoped<StageLayout>(await layouts(db).doc(id).get(), org)
}

export interface LayoutInput {
    id?: string
    roomId: string
    name: string
    serviceTypes?: string[]
    items: StageItem[]
    notes?: string
}

export async function saveLayout(
    db: DB,
    org: OrgId,
    uid: string,
    input: LayoutInput,
    opts: { expectedRev?: number; commit: boolean },
): Promise<(SaveResult<StageLayout> & { room: StageRoom }) | StoreError> {
    return db.runTransaction(async (tx) => {
        const room = scoped<StageRoom>(await tx.get(rooms(db).doc(input.roomId)), org)
        if (!room) return notFound("room", input.roomId)
        const ref = input.id ? layouts(db).doc(input.id) : layouts(db).doc()
        let previous: StageLayout | null = null
        if (input.id) {
            previous = scoped<StageLayout>(await tx.get(ref), org)
            if (!previous) return notFound("layout", input.id)
            if (opts.expectedRev !== revOf(previous as unknown as Record<string, unknown>)) return stale("layout", previous.rev ?? 0, opts.expectedRev)
        }
        const doc = clean({
            id: ref.id,
            orgId: org,
            roomId: input.roomId,
            name: input.name,
            serviceTypes: input.serviceTypes,
            items: input.items,
            notes: input.notes,
            updatedBy: uid,
            rev: (previous?.rev ?? 0) + 1,
        }) as Omit<StageLayout, "updatedAt">
        const big = tooLarge("layout", doc)
        if (big) return big
        // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
        if (opts.commit) tx.set(ref, encodePoints({ ...doc, updatedAt: FieldValue.serverTimestamp() }))
        return {
            ok: true as const,
            created: !previous,
            committed: opts.commit,
            doc: { ...doc, updatedAt: new Date().toISOString() },
            previousRev: previous?.rev ?? null,
            room,
        }
    })
}

/** Draft plans that still point at a layout (deleting it would orphan their provenance). */
export async function draftPlansUsingLayout(db: DB, org: OrgId, layoutId: string): Promise<string[]> {
    const snap = await plans(db).where("orgId", "==", org).where("layoutId", "==", layoutId).get()
    return snap.docs.filter((d) => (d.data() as StagePlan).status === "draft").map((d) => (d.data() as StagePlan).setlistId)
}

export async function deleteLayout(
    db: DB,
    org: OrgId,
    id: string,
    opts: { expectedRev?: number; force?: boolean; commit: boolean },
): Promise<{ ok: true; committed: boolean; layout: StageLayout; draftPlans: string[] } | StoreError> {
    const draftPlans = await draftPlansUsingLayout(db, org, id)
    return db.runTransaction(async (tx) => {
        const ref = layouts(db).doc(id)
        const layout = scoped<StageLayout>(await tx.get(ref), org)
        if (!layout) return notFound("layout", id)
        if (opts.expectedRev !== layout.rev) return stale("layout", layout.rev ?? 0, opts.expectedRev)
        if (draftPlans.length && !opts.force) {
            return {
                ok: false as const,
                code: "in_use" as const,
                setlistIds: draftPlans,
                message: `${draftPlans.length} draft plan(s) were made from this layout. Their maps are snapshots and stay as they are; pass force: true to delete the layout anyway.`,
            }
        }
        // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
        if (opts.commit) tx.delete(ref)
        return { ok: true as const, committed: opts.commit, layout, draftPlans }
    })
}

// ── setlists and people ─────────────────────────────────────────────────────

export interface SetlistBrief {
    id: string
    name: string
    eventDate?: unknown
    date?: unknown
    serviceType?: string | null
    musicians: Array<{ uid?: string; name: string; email?: string; instrument?: string }>
}

/** The setlist, when it is this tenant's. */
export async function loadSetlistBrief(db: DB, org: OrgId, setlistId: string, tx?: FirebaseFirestore.Transaction): Promise<SetlistBrief | null> {
    const ref = db.collection("setlists").doc(setlistId)
    const snap = tx ? await tx.get(ref) : await ref.get()
    if (!snap.exists) return null
    const d = snap.data() as Record<string, unknown>
    if (rowOrg(d.orgId) !== org) return null
    return {
        id: snap.id,
        name: typeof d.name === "string" ? d.name : "",
        eventDate: d.eventDate,
        date: d.date,
        serviceType: (d.serviceType as string | null | undefined) ?? (d.templateType as string | undefined) ?? null,
        musicians: Array.isArray(d.musicians) ? (d.musicians as SetlistBrief["musicians"]).filter((m) => m && typeof m.name === "string") : [],
    }
}

/** Who is playing: the setlist's musicians, then its live (not declined) scheduling assignments. */
export async function peopleForSetlist(db: DB, org: OrgId, setlist: SetlistBrief): Promise<PersonCandidate[]> {
    const out: PersonCandidate[] = setlist.musicians.map((m) => ({
        name: m.name,
        ...(m.instrument ? { instrument: m.instrument } : {}),
        ...(m.uid ? { userId: m.uid } : {}),
        source: "musicians" as const,
    }))
    const snap = await db.collection("scheduling_assignments").where("setlistId", "==", setlist.id).get()
    for (const d of snap.docs) {
        const a = d.data() as Record<string, unknown>
        if (rowOrg(a.orgId) !== org) continue
        if (a.status === "declined" || a.status === "cancelled" || a.status === "removed") continue
        if (typeof a.musicianName !== "string" || !a.musicianName) continue
        out.push({
            name: a.musicianName,
            ...(typeof a.instrument === "string" && a.instrument ? { instrument: a.instrument } : {}),
            ...(typeof a.musicianUid === "string" && a.musicianUid ? { userId: a.musicianUid } : {}),
            source: "assignment",
        })
    }
    return out
}

// ── plans ───────────────────────────────────────────────────────────────────

export async function getPlan(db: DB, org: OrgId, setlistId: string): Promise<StagePlan | null> {
    return scoped<StagePlan>(await plans(db).doc(stagePlanIdFor(setlistId)).get(), org)
}

/** The tenant's plan with this share key (for the public page, slice C). */
export async function getPlanByShareId(db: DB, shareId: string): Promise<StagePlan | null> {
    if (!/^[A-Za-z0-9_-]{22,}$/.test(shareId)) return null
    const snap = await plans(db).where("shareId", "==", shareId).limit(1).get()
    const d = snap.docs[0]
    return d ? decodePoints({ ...(d.data() as StagePlan), id: d.id }) : null
}

export interface SetPlanResult {
    ok: true
    created: boolean
    committed: boolean
    plan: Omit<StagePlan, "updatedAt" | "finalAt"> & { updatedAt: string }
    fill: FillReport
    room: StageRoom
    layout: StageLayout
    setlist: SetlistBrief
}

/**
 * Make (or remake) the setlist's plan from a layout: a snapshot of the layout's
 * items, people filled from who is playing (people already set on positions
 * that still exist are kept), notes and extra inputs kept. Any change returns
 * the plan to draft.
 */
export async function setPlan(
    db: DB,
    org: OrgId,
    uid: string,
    input: { setlistId: string; layoutId: string },
    opts: { expectedRev?: number; commit: boolean },
): Promise<SetPlanResult | StoreError> {
    const setlistPre = await loadSetlistBrief(db, org, input.setlistId)
    if (!setlistPre) return { ok: false, code: "setlist_not_found", setlistId: input.setlistId, message: `Setlist '${input.setlistId}' was not found.` }
    const candidates = await peopleForSetlist(db, org, setlistPre)
    return db.runTransaction(async (tx) => {
        const setlist = await loadSetlistBrief(db, org, input.setlistId, tx)
        if (!setlist) return { ok: false as const, code: "setlist_not_found" as const, setlistId: input.setlistId, message: `Setlist '${input.setlistId}' was not found.` }
        const layout = scoped<StageLayout>(await tx.get(layouts(db).doc(input.layoutId)), org)
        if (!layout) return notFound("layout", input.layoutId)
        const room = scoped<StageRoom>(await tx.get(rooms(db).doc(layout.roomId)), org)
        if (!room) return notFound("room", layout.roomId)
        const ref = plans(db).doc(stagePlanIdFor(input.setlistId))
        const planSnap = await tx.get(ref)
        const previous = scoped<StagePlan>(planSnap, org)
        if (!previous && planSnap.exists) {
            // The deterministic id is taken by another tenant's row: never overwrite it.
            return { ok: false as const, code: "invalid" as const, message: "This setlist cannot hold a stage plan." }
        }
        if (previous && opts.expectedRev !== previous.rev) return stale("plan", previous.rev ?? 0, opts.expectedRev)

        const items = structuredClone(layout.items ?? [])
        const { people, report } = fillPeople(items, candidates, previous?.people ?? {})
        const plan = clean({
            id: ref.id,
            orgId: org,
            setlistId: input.setlistId,
            roomId: room.id,
            layoutId: layout.id,
            layoutName: layout.name,
            layoutRev: layout.rev ?? 0,
            items,
            people,
            extraInputs: previous?.extraInputs ?? [],
            notes: previous?.notes ?? {},
            status: "draft" as const,
            revision: previous?.revision ?? 0,
            finalBy: previous?.finalBy,
            finalDigest: previous?.finalDigest,
            finalSnapshot: previous?.finalSnapshot,
            shareId: previous?.shareId ?? newShareId(),
            updatedBy: uid,
            rev: (previous?.rev ?? 0) + 1,
        }) as Omit<StagePlan, "updatedAt" | "finalAt">
        const big = tooLarge("plan", { ...plan, finalSnapshot: undefined })
        if (big) return big
        if (opts.commit) {
            // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
            tx.set(ref, encodePoints({ ...plan, ...(previous?.finalAt ? { finalAt: previous.finalAt } : {}), updatedAt: FieldValue.serverTimestamp() }))
        }
        return {
            ok: true as const,
            created: !previous,
            committed: opts.commit,
            plan: { ...plan, updatedAt: new Date().toISOString() },
            fill: report,
            room,
            layout,
            setlist,
        }
    })
}

export interface EditPlanResult {
    ok: true
    committed: boolean
    plan: StagePlan
    summary: string[]
    room: StageRoom
}

export async function editPlan(
    db: DB,
    org: OrgId,
    uid: string,
    setlistId: string,
    ops: PlanOp[],
    opts: { expectedRev?: number; commit: boolean; validateItems?: (items: StageItem[]) => string | null },
): Promise<EditPlanResult | StoreError> {
    return db.runTransaction(async (tx) => {
        const ref = plans(db).doc(stagePlanIdFor(setlistId))
        const plan = scoped<StagePlan>(await tx.get(ref), org)
        if (!plan) return notFound("plan", setlistId)
        if (opts.expectedRev !== plan.rev) return stale("plan", plan.rev ?? 0, opts.expectedRev)
        const room = scoped<StageRoom>(await tx.get(rooms(db).doc(plan.roomId)), org)
        if (!room) return notFound("room", plan.roomId)
        const applied = applyPlanOps(plan, ops)
        if (!applied.ok) return { ok: false as const, code: "invalid" as const, index: applied.index, message: `Op ${applied.index}: ${applied.message}` }
        const bad = opts.validateItems?.(applied.next.items)
        if (bad) return { ok: false as const, code: "invalid" as const, message: bad }
        const next: StagePlan = {
            ...plan,
            ...applied.next,
            extraInputs: applied.next.extraInputs ?? [],
            notes: applied.next.notes ?? {},
            status: "draft",
            updatedBy: uid,
            rev: (plan.rev ?? 0) + 1,
        }
        const big = tooLarge("plan", { ...next, finalSnapshot: undefined })
        if (big) return big
        if (opts.commit) {
            const { id: _id, ...rest } = next
            // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
            tx.set(ref, encodePoints({ ...rest, id: ref.id, updatedAt: FieldValue.serverTimestamp() }))
        }
        return { ok: true as const, committed: opts.commit, plan: { ...next, updatedAt: opts.commit ? new Date().toISOString() : plan.updatedAt }, summary: applied.summary, room }
    })
}

// ── finalize ────────────────────────────────────────────────────────────────

export function planSnapshot(plan: Pick<StagePlan, "items" | "people" | "extraInputs" | "notes">): StagePlanSnapshot {
    return {
        items: plan.items ?? [],
        people: plan.people ?? {},
        extraInputs: plan.extraInputs ?? [],
        notes: plan.notes ?? {},
    }
}

/** sha256 of the plan's content (what the band and the room would see), plus its room and layout. */
export function planDigest(plan: Pick<StagePlan, "items" | "people" | "extraInputs" | "notes" | "roomId" | "layoutId">): string {
    return writeInputHash({ ...planSnapshot(plan), roomId: plan.roomId, layoutId: plan.layoutId })
}

export async function finalizePlan(
    db: DB,
    org: OrgId,
    uid: string,
    setlistId: string,
    opts: { expectRev: number },
): Promise<{ ok: true; plan: StagePlan; previousSnapshot?: StagePlanSnapshot } | StoreError> {
    return db.runTransaction(async (tx) => {
        const ref = plans(db).doc(stagePlanIdFor(setlistId))
        const plan = scoped<StagePlan>(await tx.get(ref), org)
        if (!plan) return notFound("plan", setlistId)
        if ((plan.rev ?? 0) !== opts.expectRev) {
            return { ok: false as const, code: "changed_since_preview" as const, message: "The plan changed since the preview." }
        }
        const digest = planDigest(plan)
        const snapshot = planSnapshot(plan)
        const next: StagePlan = {
            ...plan,
            status: "final",
            revision: (plan.revision ?? 0) + 1,
            finalBy: uid,
            finalDigest: digest,
            finalSnapshot: snapshot,
            updatedBy: uid,
            rev: (plan.rev ?? 0) + 1,
        }
        const { id: _id, ...rest } = next
        // setlist-ops-not-a-setlist-write: a stage_rooms / stage_layouts / stage_plans doc
        tx.set(ref, encodePoints({ ...rest, id: ref.id, finalAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp() }))
        const now = new Date().toISOString()
        return { ok: true as const, plan: { ...next, finalAt: now, updatedAt: now }, ...(plan.finalSnapshot ? { previousSnapshot: plan.finalSnapshot } : {}) }
    })
}

