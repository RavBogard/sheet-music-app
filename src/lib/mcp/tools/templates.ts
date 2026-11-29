import { storedClassFor } from "@/lib/history/classify"
import { computeWeek, weekFields } from "@/lib/family/week-key"
import crypto from "crypto"
import { FieldValue } from "firebase-admin/firestore"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { assertEditor } from "@/lib/mcp/server-tracks-write"
import { readTenantRole } from "@/lib/org/access"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { logger } from "@/lib/logger"
import {
    richError,
    type RichErrorEnvelope,
} from "@/lib/mcp/error-envelopes"
import { parseEventDate as toTimestamp } from "@/lib/parse-event-date"
import { deriveSetlistCounts } from "@/lib/setlist-derived-counts"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"
import { rowOrg } from "@/lib/mcp/org-context"
import {
    resolveSlotLiturgyRef,
    type SlotLiturgyRefs,
} from "@/lib/books/slot-liturgy"
import { getRegistryEntry } from "@/lib/books/registry"
import type { LiturgyRef } from "@/lib/books/types"
import {
    auditBondedRows,
    toBondReviewRows,
    type BondReviewRow,
} from "./chart-bond-audit"
import {
    COPYABLE_TRACK_FIELDS,
    type CopyableTrackField,
} from "./copyable-track-fields"
import { createSetlistWithRows } from "@/lib/setlist-ops"
import { findSetlistsFromTemplate } from "./setlists"
import { previewDigest } from "@/lib/mcp/confirm-token"

/**
 * Cycle-6 Lane 2 — setlist-template CRUD pack.
 *
 * Closes the [[feedback_mcp_template_management]] memory gap. Daniel's
 * weekly authoring flow is "clone last week + tweak a few songs" — but
 * "last week" is a real setlist on the calendar, not a re-usable shape.
 * `clone_setlist` works for short-cycle copies; templates encode the
 * service kind itself ("Randy Shabbat morning", "B'nai Mitzvah", "Shir
 * Shabbat") as a re-usable starting point distinct from any one service
 * date. `clone_setlist_from_template` is what David's weekly flow
 * actually wants.
 *
 * Data model: `setlistTemplates/{templateId}` is a NEW Firestore
 * collection, distinct from `setlists/{setlistId}`. Tracks are embedded
 * in the template doc as `tracks: TrackTemplate[]` rather than in the
 * top-level `tracks` collection — templates are small (10-30 rows),
 * never broadcast, never queried by `setlistId`, so the normalization
 * that justifies separate `tracks` docs for live setlists doesn't pay
 * off here. On `clone_setlist_from_template` the embedded rows become
 * real top-level `tracks` docs in one atomic batch.
 *
 * Role gate: admin OR band_leader on every tool (no read-without-write
 * mode — templates are an authoring surface). Trusted-leader rate-limit
 * bypass per [[feedback_admin_rate_limit_bypass]]. Rich envelope on
 * every refusal/validation.
 */

type DB = FirebaseFirestore.Firestore

const COLLECTION = "setlistTemplates"

/**
 * Fields copied setlist→template and template→setlist. Defined ONCE in
 * `./copyable-track-fields` and shared with `clone_setlist` — see that
 * module's header for why (the two lists used to be hand-maintained twins and
 * drifted, dropping every liturgyRef off a clone). Re-exported here because
 * this module's public surface already exposed it.
 *
 * `honors` is deliberately absent: honors name specific congregants at a
 * specific service ("Rachel Cohen — birthday, candle lighting") and must never
 * ride a template into next week's service.
 */
export { COPYABLE_TRACK_FIELDS }

export interface TemplateTrack {
    type?: string
    title?: string
    key?: string | null
    bpm?: number | null
    leadMusician?: string | null
    referenceLink?: string | null
    notes?: string | null
    songId?: string | null
    fileId?: string | null
    fileName?: string | null
    performer?: string | null
    description?: string | null
    estimatedMinutes?: number | null
    liturgyRef?: { book: string; unitId?: string; folio: number } | null
    /**
     * Printed page of this moment in EACH book the congregation uses, keyed by
     * book slug. A fixed-liturgy row sits at a different page in every book, so
     * the template cannot carry one `liturgyRef` — it carries one per book and
     * `clone_setlist_from_template` resolves the entry for the new setlist's
     * own `book` into the row's single `liturgyRef`.
     */
    liturgyRefs?: SlotLiturgyRefs | null
    /** Fixed-liturgy row — see SetlistTrack.fixed. */
    fixed?: boolean | null
    /**
     * Profile templates only (setlist memory, release 2). What the slot is —
     * a liturgical moment, a song, or open (no chart chosen) — its slot key,
     * and where a remembered chart came from. Template-only: never copied
     * onto setlist rows (`slotKey` is recomputed when needed).
     */
    slotKind?: "moment" | "song" | "open" | null
    slotKey?: string | null
    house?: { source: "history"; count: number; of: number; seededAt: string } | null
}

/** A profile template's identity (setlist memory, release 2). */
export interface TemplateProfile {
    key: string
    serviceType: string
    rabbiSlot: string | null
    book: string | null
    label: string
}

/** Template-only row fields carried next to COPYABLE_TRACK_FIELDS. */
const TEMPLATE_ONLY_TRACK_FIELDS = ["liturgyRefs", "slotKind", "slotKey", "house"] as const

function copyTemplateOnlyFields(from: Record<string, unknown>, to: Record<string, unknown>): void {
    const refs = from.liturgyRefs
    if (refs && typeof refs === "object") to.liturgyRefs = refs
    if (from.slotKind === "moment" || from.slotKind === "song" || from.slotKind === "open") {
        to.slotKind = from.slotKind
    }
    if (typeof from.slotKey === "string" && from.slotKey) to.slotKey = from.slotKey
    if (from.house && typeof from.house === "object") to.house = from.house
}

async function ownerNameFor(db: DB, uid: string): Promise<string> {
    try {
        const snap = await db.collection("users").doc(uid).get()
        const d = snap.exists ? snap.data() : null
        const name = d?.displayName ?? d?.name ?? d?.email
        return typeof name === "string" && name.trim() ? name : "MCP User"
    } catch {
        return "MCP User"
    }
}

/**
 * Trusted-leader rate-limit bypass per [[feedback_admin_rate_limit_bypass]].
 * Returns a rich-envelope `rate_limited` if the caller is over budget.
 */
export async function rateLimitGate(
    db: DB,
    uid: string,
    org: OrgId,
): Promise<RichErrorEnvelope | null> {
    const role = await readTenantRole(db, uid, org)
    const bypass = role === "admin" || role === "band_leader"
    const limited = await checkUserRateLimit(uid, "api", { bypass })
    if (limited) return richError("rate_limited", limited.error, undefined, undefined)
    return null
}

function isoOfMaybeTimestamp(value: unknown): string | null {
    if (typeof value === "string") return value
    if (
        value &&
        typeof value === "object" &&
        "toDate" in value &&
        typeof (value as { toDate: unknown }).toDate === "function"
    ) {
        try {
            return (value as { toDate(): Date }).toDate().toISOString()
        } catch {
            return null
        }
    }
    return null
}

/**
 * Filter a TemplateTrack input down to the writable subset + apply
 * defensive defaults. Matches `clone_setlist`'s pattern — every track
 * row gets at least a `title` and `type` so the editor can render it
 * after the template is cloned into a real setlist.
 */
function normalizeTemplateTrack(input: TemplateTrack | undefined): Record<string, unknown> {
    const row: Record<string, unknown> = {}
    if (!input || typeof input !== "object") {
        row.title = ""
        row.type = "song"
        return row
    }
    for (const field of COPYABLE_TRACK_FIELDS) {
        const v = (input as Record<string, unknown>)[field]
        if (v !== undefined && v !== null) row[field] = v
    }
    // `liturgyRefs` (and the profile slot fields) are template-only — they
    // never become track fields, so they are deliberately absent from
    // COPYABLE_TRACK_FIELDS and carried here instead. Without this the fields
    // would be silently dropped on every template write, which is the exact
    // failure the shared-list module exists to prevent.
    copyTemplateOnlyFields(input as Record<string, unknown>, row)
    if (typeof row.title !== "string") row.title = ""
    if (typeof row.type !== "string") row.type = "song"
    return row
}

// ─── list_templates ─────────────────────────────────────────────────────────

export interface ListTemplatesArgs {
    templateType?: string
    ownerUid?: string
}

export interface TemplateSummary {
    templateId: string
    name: string
    templateType: string | null
    trackCount: number
    ownerId: string
    ownerName: string
    updatedAt: string | null
    version: number
}

export interface ListTemplatesResult {
    ok: true
    templates: TemplateSummary[]
    total: number
}

/**
 * A service profile is stored beside templates (`kind: "profile"`; older docs carry the `profile`
 * block and a `profile__` id). It is managed through draft_service and standing choices, never as a
 * template, so the template tools do not list, edit or delete it.
 */
export function isProfileDoc(id: string, data: Record<string, unknown>): boolean {
    return data.kind === "profile" || (!!data.profile && typeof data.profile === "object") || id.startsWith("profile__")
}

export async function listTemplates(
    uid: string,
    args: ListTemplatesArgs = {},
    org: OrgId = DEFAULT_ORG_ID,
): Promise<ListTemplatesResult | RichErrorEnvelope> {
    initAdmin()
    const db = getFirestore()

    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor

    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    // v11-05-01: tenant wall — only this caller's org sees its templates.
    // Equality-only filters (no orderBy here; sort is in-memory below) need no
    // composite index. Legacy docs without orgId are backfilled to "crc".
    let query: FirebaseFirestore.Query = db
        .collection(COLLECTION)
        .where("orgId", "==", org)
    if (typeof args.templateType === "string" && args.templateType.trim()) {
        query = query.where("templateType", "==", args.templateType.trim())
    }
    if (typeof args.ownerUid === "string" && args.ownerUid.trim()) {
        query = query.where("ownerId", "==", args.ownerUid.trim())
    }
    const snap = await query.get()
    const templates: TemplateSummary[] = snap.docs.filter((d) => !isProfileDoc(d.id, d.data() as Record<string, unknown>)).map((d) => {
        const data = d.data() as Record<string, unknown>
        const tracks = Array.isArray(data.tracks) ? (data.tracks as unknown[]) : []
        return {
            templateId: d.id,
            name: typeof data.name === "string" ? data.name : "",
            templateType:
                typeof data.templateType === "string" ? data.templateType : null,
            trackCount: tracks.length,
            ownerId: typeof data.ownerId === "string" ? data.ownerId : "",
            ownerName:
                typeof data.ownerName === "string" ? data.ownerName : "",
            updatedAt: isoOfMaybeTimestamp(data.updatedAt),
            version: typeof data.version === "number" ? data.version : 1,
        }
    })
    templates.sort((a, b) =>
        (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""),
    )
    return { ok: true, templates, total: templates.length }
}

// ─── get_template ───────────────────────────────────────────────────────────

export interface GetTemplateResult {
    ok: true
    templateId: string
    name: string
    templateType: string | null
    serviceNotes: string | null
    tracks: TemplateTrack[]
    ownerId: string
    ownerName: string
    createdAt: string | null
    updatedAt: string | null
    version: number
    /** Set on a profile template (setlist memory, release 2). */
    profile?: TemplateProfile
}

export async function getTemplate(
    uid: string,
    templateId: string,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<GetTemplateResult | RichErrorEnvelope> {
    if (!templateId?.trim()) {
        return richError(
            "invalid_argument",
            "templateId is required.",
            { templateId: templateId ?? null },
            "Pass a non-empty templateId from list_templates.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    const snap = await db.collection(COLLECTION).doc(templateId).get()
    if (!snap.exists) {
        return richError(
            "template_not_found",
            `Template '${templateId}' was not found.`,
            { templateId },
            "Verify the id via list_templates.",
        )
    }
    const data = snap.data() as Record<string, unknown>
    // v11-05-01: cross-tenant access returns the SAME not-found error (no
    // cross_tenant_denied — never leak the existence of another org's template).
    if (rowOrg(data.orgId) !== org) {
        return richError(
            "template_not_found",
            `Template '${templateId}' was not found.`,
            { templateId },
            "Verify the id via list_templates.",
        )
    }
    const tracks = Array.isArray(data.tracks)
        ? (data.tracks as Record<string, unknown>[]).map((t) => {
              const row: TemplateTrack = {}
              for (const field of COPYABLE_TRACK_FIELDS) {
                  const v = t[field]
                  if (v !== undefined && v !== null) {
                      ;(row as Record<string, unknown>)[field] = v
                  }
              }
              // `liturgyRefs` is template-only and so deliberately absent from
              // COPYABLE_TRACK_FIELDS — the same omission `normalizeTemplateTrack`
              // works around on the way IN. It was missing on the way out, so a
              // template could carry a printed page for every row and read back
              // with none: the pages were in Firestore and invisible to anyone
              // asking the server what the template says.
              copyTemplateOnlyFields(t, row as Record<string, unknown>)
              return row
          })
        : []
    return {
        ok: true,
        templateId: snap.id,
        name: typeof data.name === "string" ? data.name : "",
        templateType:
            typeof data.templateType === "string" ? data.templateType : null,
        serviceNotes:
            typeof data.serviceNotes === "string" ? data.serviceNotes : null,
        tracks,
        ownerId: typeof data.ownerId === "string" ? data.ownerId : "",
        ownerName:
            typeof data.ownerName === "string" ? data.ownerName : "",
        createdAt: isoOfMaybeTimestamp(data.createdAt),
        updatedAt: isoOfMaybeTimestamp(data.updatedAt),
        version: typeof data.version === "number" ? data.version : 1,
        ...(data.profile && typeof data.profile === "object"
            ? { profile: data.profile as TemplateProfile }
            : {}),
    }
}

// ─── create_template ────────────────────────────────────────────────────────

export interface CreateTemplateArgs {
    name: string
    templateType?: string
    serviceNotes?: string
    tracks?: TemplateTrack[]
}

export interface CreateTemplateResult {
    ok: true
    templateId: string
    name: string
    templateType: string | null
    ownerId: string
    ownerName: string
    trackCount: number
    version: 1
}

export async function createTemplate(
    uid: string,
    args: CreateTemplateArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<CreateTemplateResult | RichErrorEnvelope> {
    if (typeof args?.name !== "string" || !args.name.trim()) {
        return richError(
            "invalid_argument",
            "`name` is required.",
            { name: args?.name ?? null },
            "Pass a non-empty name for the template.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    const templateId = crypto.randomUUID()
    const ownerName = await ownerNameFor(db, uid)
    const tracks = Array.isArray(args.tracks)
        ? args.tracks.map((t) => normalizeTemplateTrack(t))
        : []

    const payload: Record<string, unknown> = {
        id: templateId,
        name: args.name.trim(),
        // v11-05-01: stamp the caller's org so list/get/update/delete isolate it.
        orgId: org,
        ownerId: uid,
        ownerName,
        tracks,
        version: 1,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
    }
    if (typeof args.templateType === "string" && args.templateType.trim()) {
        payload.templateType = args.templateType.trim()
    }
    if (typeof args.serviceNotes === "string") {
        payload.serviceNotes = args.serviceNotes
    }

    await db.collection(COLLECTION).doc(templateId).set(payload)
    logger.info("[mcp] create_template committed", {
        templateId,
        ownerId: uid,
        trackCount: tracks.length,
        templateType: payload.templateType ?? null,
    })

    return {
        ok: true,
        templateId,
        name: args.name.trim(),
        templateType:
            typeof payload.templateType === "string"
                ? payload.templateType
                : null,
        ownerId: uid,
        ownerName,
        trackCount: tracks.length,
        version: 1,
    }
}

// ─── update_template ────────────────────────────────────────────────────────

export interface UpdateTemplatePatch {
    name?: string
    templateType?: string | null
    serviceNotes?: string | null
    tracks?: TemplateTrack[]
}

export interface UpdateTemplateArgs {
    templateId: string
    patch: UpdateTemplatePatch
}

export interface UpdateTemplateResult {
    ok: true
    templateId: string
    changed: boolean
    version: number
}

/**
 * `??`-normalised equality for a single copyable-track field. Primitive
 * fields (the original ten) keep exact `!==` semantics. `liturgyRef` (and
 * any future object-valued field) is the first non-primitive entry in
 * `COPYABLE_TRACK_FIELDS` — comparing it with `!==` always reports "changed"
 * because the stored-snapshot object and the freshly-normalized object are
 * never the same reference, even with identical contents. Fall back to a
 * shallow, key-order-independent structural compare whenever either side is
 * a non-null object; every current object-valued field (`liturgyRef`) is
 * flat, so one level of key sorting is sufficient.
 */
function fieldValuesEqual(a: unknown, b: unknown): boolean {
    const av = a ?? null
    const bv = b ?? null
    const aIsObject = av !== null && typeof av === "object"
    const bIsObject = bv !== null && typeof bv === "object"
    if (aIsObject || bIsObject) {
        const stable = (v: unknown): string => {
            if (v !== null && typeof v === "object" && !Array.isArray(v)) {
                const obj = v as Record<string, unknown>
                const sorted: Record<string, unknown> = {}
                for (const k of Object.keys(obj).sort()) sorted[k] = obj[k]
                return JSON.stringify(sorted)
            }
            return JSON.stringify(v)
        }
        return stable(av) === stable(bv)
    }
    return av === bv
}

export function patchHasChange(
    existing: Record<string, unknown>,
    patch: UpdateTemplatePatch,
): boolean {
    if (typeof patch.name === "string" && patch.name.trim() !== existing.name) {
        return true
    }
    if (Object.prototype.hasOwnProperty.call(patch, "templateType")) {
        const next = patch.templateType ?? null
        const existingTemplateType =
            typeof existing.templateType === "string"
                ? existing.templateType
                : null
        if (next !== existingTemplateType) return true
    }
    if (Object.prototype.hasOwnProperty.call(patch, "serviceNotes")) {
        const next = patch.serviceNotes ?? null
        const existingNotes =
            typeof existing.serviceNotes === "string"
                ? existing.serviceNotes
                : null
        if (next !== existingNotes) return true
    }
    if (Array.isArray(patch.tracks)) {
        const existingTracks = Array.isArray(existing.tracks)
            ? (existing.tracks as Record<string, unknown>[])
            : []
        const nextTracks = patch.tracks.map((t) => normalizeTemplateTrack(t))
        if (existingTracks.length !== nextTracks.length) return true
        for (let i = 0; i < nextTracks.length; i++) {
            const a = existingTracks[i] ?? {}
            const b = nextTracks[i]
            for (const field of COPYABLE_TRACK_FIELDS) {
                if (!fieldValuesEqual(a[field], (b as Record<string, unknown>)[field])) {
                    return true
                }
            }
            // Same omission, same consequence in the other direction: a patch
            // that changes ONLY the printed pages read as "no change" and was
            // skipped without a write.
            for (const field of TEMPLATE_ONLY_TRACK_FIELDS) {
                if (!fieldValuesEqual(a[field], (b as Record<string, unknown>)[field])) {
                    return true
                }
            }
        }
    }
    return false
}

export function profileNotATemplate(templateId: string): RichErrorEnvelope {
    return richError(
        "template_not_found",
        `Template '${templateId}' was not found.`,
        { templateId },
        "That id is a service profile, not a template. Change it with draft_service and set_standing_choice.",
    )
}

export async function updateTemplate(
    uid: string,
    args: UpdateTemplateArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<UpdateTemplateResult | RichErrorEnvelope> {
    if (!args?.templateId?.trim()) {
        return richError(
            "invalid_argument",
            "templateId is required.",
            { templateId: args?.templateId ?? null },
            "Pass a non-empty templateId from list_templates.",
        )
    }
    if (!args.patch || typeof args.patch !== "object") {
        return richError(
            "invalid_argument",
            "`patch` is required and must be an object.",
            { patch: args.patch ?? null },
            "Pass at least one of: name, templateType, serviceNotes, tracks.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    const ref = db.collection(COLLECTION).doc(args.templateId)
    const snap = await ref.get()
    if (!snap.exists) {
        return richError(
            "template_not_found",
            `Template '${args.templateId}' was not found.`,
            { templateId: args.templateId },
            "Verify the id via list_templates.",
        )
    }
    const existing = snap.data() as Record<string, unknown>
    // v11-05-01: cross-tenant update is walled as not-found (no leak, no mutation).
    if (rowOrg(existing.orgId) !== org) {
        return richError(
            "template_not_found",
            `Template '${args.templateId}' was not found.`,
            { templateId: args.templateId },
            "Verify the id via list_templates.",
        )
    }
    if (isProfileDoc(snap.id, existing)) return profileNotATemplate(args.templateId)
    const existingVersion =
        typeof existing.version === "number" ? existing.version : 1

    if (!patchHasChange(existing, args.patch)) {
        return {
            ok: true,
            templateId: args.templateId,
            changed: false,
            version: existingVersion,
        }
    }

    const update: Record<string, unknown> = {
        updatedAt: FieldValue.serverTimestamp(),
        version: existingVersion + 1,
    }
    if (typeof args.patch.name === "string" && args.patch.name.trim()) {
        update.name = args.patch.name.trim()
    }
    if (Object.prototype.hasOwnProperty.call(args.patch, "templateType")) {
        update.templateType = args.patch.templateType ?? FieldValue.delete()
    }
    if (Object.prototype.hasOwnProperty.call(args.patch, "serviceNotes")) {
        update.serviceNotes = args.patch.serviceNotes ?? FieldValue.delete()
    }
    if (Array.isArray(args.patch.tracks)) {
        update.tracks = args.patch.tracks.map((t) => normalizeTemplateTrack(t))
    }

    await ref.update(update)
    logger.info("[mcp] update_template committed", {
        templateId: args.templateId,
        ownerId: existing.ownerId,
        callerId: uid,
        newVersion: existingVersion + 1,
    })

    return {
        ok: true,
        templateId: args.templateId,
        changed: true,
        version: existingVersion + 1,
    }
}

// ─── delete_template ────────────────────────────────────────────────────────

export interface DeleteTemplateResult {
    ok: true
    templateId: string
    deleted: boolean
}

export interface DeleteTemplatePreview {
    templateId: string
    name: string | null
    templateType: string | null
    trackCount: number
    /** Setlists cloned from it. They are independent copies and are NOT changed by the delete. */
    setlistsClonedFromIt: Array<{ setlistId: string; name: string | null; date: unknown }>
    setlistsClonedTruncated: boolean
    effect: string
    /** Pinned into the confirmation token; the confirmed delete refuses if the template differs. */
    digest: string
}

function templateDigest(templateId: string, t: Record<string, unknown>): string {
    return previewDigest({
        templateId,
        orgId: t.orgId ?? null,
        name: t.name ?? null,
        templateType: t.templateType ?? null,
        serviceNotes: t.serviceNotes ?? null,
        tracks: t.tracks ?? null,
        version: t.version ?? null,
    })
}

/**
 * delete_template, or (opts.preview) its confirmation preview: the same
 * checks, then what would be deleted, writing nothing. An absent template, or
 * another tenant's, is the same idempotent `{deleted: false}` in both modes:
 * there is nothing to confirm.
 */
export async function deleteTemplate(
    uid: string,
    templateId: string,
    org: OrgId = DEFAULT_ORG_ID,
    opts: { preview?: boolean; expectDigest?: string } = {},
): Promise<DeleteTemplateResult | DeleteTemplatePreview | RichErrorEnvelope> {
    if (!templateId?.trim()) {
        return richError(
            "invalid_argument",
            "templateId is required.",
            { templateId: templateId ?? null },
            "Pass a non-empty templateId from list_templates.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    // A confirmation preview does not cost a rate-limit unit; the delete does.
    const limit = opts.preview ? null : await rateLimitGate(db, uid, org)
    if (limit) return limit

    const ref = db.collection(COLLECTION).doc(templateId)
    const snap = await ref.get()
    if (!snap.exists) {
        // Idempotent — already-gone is a successful no-op for the caller.
        return { ok: true, templateId, deleted: false }
    }
    // v11-05-01: cross-tenant delete is walled as the SAME idempotent no-op
    // (no cross_tenant_denied — never reveal another org's template exists).
    const existing = snap.data() as Record<string, unknown>
    if (rowOrg(existing.orgId) !== org) {
        return { ok: true, templateId, deleted: false }
    }
    if (isProfileDoc(snap.id, existing)) return profileNotATemplate(templateId)
    if (opts.preview) {
        const clones = await findSetlistsFromTemplate(uid, { templateId }, org)
        const cloned = clones.ok ? clones.setlists : []
        const tracks = Array.isArray(existing.tracks) ? existing.tracks : []
        return {
            templateId,
            name: typeof existing.name === "string" ? existing.name : null,
            templateType: typeof existing.templateType === "string" ? existing.templateType : null,
            trackCount: tracks.length,
            setlistsClonedFromIt: cloned.map((c) => ({
                setlistId: c.setlistId,
                name: c.name || null,
                date: c.eventDate ?? c.date ?? null,
            })),
            setlistsClonedTruncated: clones.ok && clones.truncated === true,
            effect: "Deletes the template. Setlists already made from it keep their rows and are not changed. It cannot be undone.",
            digest: templateDigest(templateId, existing),
        }
    }
    if (opts.expectDigest !== undefined && templateDigest(templateId, existing) !== opts.expectDigest) {
        return richError(
            "changed_since_preview",
            `Template '${templateId}' has changed since the preview (renamed, rows changed, or otherwise edited). Nothing was deleted.`,
            { templateId },
            "Call delete_template again without confirmToken for a fresh preview, show it to the person, and confirm again.",
        )
    }
    await ref.delete()
    logger.info("[mcp] delete_template committed", {
        templateId,
        callerId: uid,
    })
    return { ok: true, templateId, deleted: true }
}

// ─── create_template_from_setlist ───────────────────────────────────────────

export interface CreateTemplateFromSetlistArgs {
    setlistId: string
    name: string
    templateType?: string | null
    copyServiceNotes?: boolean
}

export interface CreateTemplateFromSetlistResult {
    ok: true
    templateId: string
    sourceSetlistId: string
    name: string
    templateType: string | null
    ownerId: string
    ownerName: string
    trackCount: number
    version: 1
}

/**
 * Cycle-7-fixes Lane 4 sub-task B (C7I1-007). Inverts
 * `clone_setlist_from_template`: snapshots an existing setlist's tracks
 * into a new `setlistTemplates/{templateId}` document. The caller becomes
 * the template owner (NOT the source setlist owner) so the template is
 * editable by the person who chose to template-ify it.
 */
export async function createTemplateFromSetlist(
    uid: string,
    args: CreateTemplateFromSetlistArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<CreateTemplateFromSetlistResult | RichErrorEnvelope> {
    if (!args?.setlistId?.trim()) {
        return richError(
            "invalid_argument",
            "setlistId is required.",
            { setlistId: args?.setlistId ?? null },
            "Pass a non-empty setlistId of the source setlist.",
        )
    }
    if (typeof args.name !== "string" || !args.name.trim()) {
        return richError(
            "invalid_argument",
            "`name` is required.",
            { name: args.name ?? null },
            "Pass a non-empty name for the new template.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    const setlistRef = db.collection("setlists").doc(args.setlistId)
    const setlistSnap = await setlistRef.get()
    if (!setlistSnap.exists) {
        return richError(
            "setlist_not_found",
            `Setlist '${args.setlistId}' was not found.`,
            { setlistId: args.setlistId },
            "Verify the id via list_setlists.",
        )
    }
    const setlist = setlistSnap.data() as Record<string, unknown>
    // v11-05-01: a caller may only template-ify a setlist in their own org —
    // cross-tenant source is walled as the SAME setlist_not_found (no leak of
    // another org's setlist contents into a template).
    if (rowOrg(setlist.orgId) !== org) {
        return richError(
            "setlist_not_found",
            `Setlist '${args.setlistId}' was not found.`,
            { setlistId: args.setlistId },
            "Verify the id via list_setlists.",
        )
    }

    const tracksSnap = await db
        .collection("tracks")
        .where("setlistId", "==", args.setlistId)
        .get()
    const tracks: Record<string, unknown>[] = tracksSnap.docs
        .map((d) => d.data() as Record<string, unknown>)
        .sort((a, b) => {
            const ao = typeof a.order === "number" ? a.order : 0
            const bo = typeof b.order === "number" ? b.order : 0
            return ao - bo
        })
        .map((t) => normalizeTemplateTrack(t as TemplateTrack))

    const templateId = crypto.randomUUID()
    const ownerName = await ownerNameFor(db, uid)
    const copyServiceNotes = args.copyServiceNotes !== false

    const payload: Record<string, unknown> = {
        id: templateId,
        name: args.name.trim(),
        // v11-05-01: stamp caller org (the source setlist is already same-org —
        // walled above) so the new template is tenant-isolated.
        orgId: org,
        ownerId: uid,
        ownerName,
        tracks,
        version: 1,
        sourceSetlistId: args.setlistId,
        createdAt: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
    }

    // templateType arg overrides; null/undefined → no field. If arg
    // entirely omitted, carry over the source setlist's templateType if
    // it has one (most common shape: template-ify an existing service
    // and want to keep the service-kind label).
    if (Object.prototype.hasOwnProperty.call(args, "templateType")) {
        if (typeof args.templateType === "string" && args.templateType.trim()) {
            payload.templateType = args.templateType.trim()
        }
    } else if (typeof setlist.templateType === "string") {
        payload.templateType = setlist.templateType
    }

    if (copyServiceNotes && typeof setlist.serviceNotes === "string") {
        payload.serviceNotes = setlist.serviceNotes
    }

    await db.collection(COLLECTION).doc(templateId).set(payload)
    logger.info("[mcp] create_template_from_setlist committed", {
        templateId,
        sourceSetlistId: args.setlistId,
        ownerId: uid,
        trackCount: tracks.length,
        templateType: payload.templateType ?? null,
    })

    return {
        ok: true,
        templateId,
        sourceSetlistId: args.setlistId,
        name: args.name.trim(),
        templateType:
            typeof payload.templateType === "string"
                ? payload.templateType
                : null,
        ownerId: uid,
        ownerName,
        trackCount: tracks.length,
        version: 1,
    }
}

// ─── clone_setlist_from_template ────────────────────────────────────────────

export interface CloneSetlistFromTemplateArgs {
    templateId: string
    newName: string
    /**
     * Date for the new event. See `clone_setlist`'s `newEventDate` for the
     * accepted string shapes — `parseEventDate` handles both date-only
     * (`"2026-05-30"` → noon tenant-local) and naive datetimes
     * (`"2026-05-30T10:00"` → 10am tenant-local; for CRC, Chicago = 15:00Z in May).
     * Avoid `"...Z"` for CRC services unless you genuinely mean UTC zero.
     */
    newEventDate?: string | null
    copyServiceNotes?: boolean
    /**
     * Book slug the new service runs from (`list_books`). Stamped on the
     * setlist, and the key every row's `liturgyRefs` is resolved against: the
     * same Friday template cloned with `shabbat-maariv` and with `crc-friday`
     * yields the same rows at each book's own printed pages.
     */
    book?: string | null
}

export interface CloneSetlistFromTemplateResult {
    ok: true
    setlistId: string
    sourceTemplateId: string
    trackCount: number
    ownerId: string
    ownerName: string
    version: 1
    /**
     * FU-c12-4 — parity with `clone_setlist`. Template bonds (`fileId`/`fileName`)
     * are copied verbatim, so a stale template bond propagates into the new
     * setlist silently. Number of cloned rows whose song title diverges from the
     * bonded chart filename. Non-blocking; 0 when no bonded row looks mismatched
     * (or the audit read failed — fail-soft). Run `review_chart_bonds` post-clone
     * to walk the flagged rows.
     */
    bondReviewCount: number
    /**
     * FU-c12-4 — the rows behind {@link bondReviewCount}
     * (`bondReviewRows.length === bondReviewCount`). Each entry carries the
     * clone-side `position` + fresh `trackId` so the caller can target a
     * `swap_chart` / `review_chart_bonds` follow-up directly. Empty array when no
     * mismatch.
     */
    bondReviewRows: BondReviewRow[]
    /**
     * Rows that carry per-book liturgy references but none for this clone's
     * `book` (or that were cloned with no book at all). They land with NO page
     * number rather than a borrowed one — a page from the wrong siddur printed
     * on the lectern sheet is the one failure this feature cannot afford. Fill
     * them with `lookup_book_page` + `update_track`, or add the book to the
     * template slot. Empty array when everything resolved.
     */
    unresolvedLiturgy: UnresolvedLiturgyRow[]
    /** The book slug stamped on the new setlist, or null when none was given. */
    book: string | null
}

export interface UnresolvedLiturgyRow {
    /** 0-based position in the new setlist. */
    position: number
    trackId: string
    title: string
    /** Book slugs this slot DOES carry a page for. */
    booksAvailable: string[]
}

export async function cloneSetlistFromTemplate(
    uid: string,
    args: CloneSetlistFromTemplateArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<CloneSetlistFromTemplateResult | RichErrorEnvelope> {
    if (!args?.templateId?.trim()) {
        return richError(
            "invalid_argument",
            "templateId is required.",
            { templateId: args?.templateId ?? null },
            "Pass a non-empty templateId from list_templates.",
        )
    }
    if (typeof args.newName !== "string" || !args.newName.trim()) {
        return richError(
            "invalid_argument",
            "`newName` is required.",
            { newName: args.newName ?? null },
            "Pass a non-empty name for the new setlist.",
        )
    }
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor
    const limit = await rateLimitGate(db, uid, org)
    if (limit) return limit

    const templateRef = db.collection(COLLECTION).doc(args.templateId)
    const templateSnap = await templateRef.get()
    if (!templateSnap.exists) {
        return richError(
            "template_not_found",
            `Template '${args.templateId}' was not found.`,
            { templateId: args.templateId },
            "Verify the id via list_templates.",
        )
    }
    const template = templateSnap.data() as Record<string, unknown>
    // v11-05-01: close the read-scoping deferral noted at the setlist-stamp below —
    // a caller may only clone a template in their own org (same not-found wall).
    if (rowOrg(template.orgId) !== org) {
        return richError(
            "template_not_found",
            `Template '${args.templateId}' was not found.`,
            { templateId: args.templateId },
            "Verify the id via list_templates.",
        )
    }
    // Setlist memory r2: a profile's rows are only as good as their live
    // tiers. Cloning it verbatim would copy charts that are no longer usual.
    if (template.profile && typeof template.profile === "object") {
        return richError(
            "use_draft_service",
            `Template '${args.templateId}' is a service profile.`,
            { templateId: args.templateId, profileKey: (template.profile as Record<string, unknown>).key ?? null },
            "This is a service profile; use draft_service so every row's tier is rechecked.",
        )
    }
    const templateTracks = Array.isArray(template.tracks)
        ? (template.tracks as Record<string, unknown>[])
        : []

    const copyServiceNotes = args.copyServiceNotes !== false
    const written = await writeSetlistFromTemplateRows(db, uid, org, {
        rows: templateTracks,
        name: args.newName.trim(),
        eventDate: args.newEventDate,
        book: args.book,
        templateType: typeof template.templateType === "string" ? template.templateType : null,
        serviceNotes:
            copyServiceNotes && typeof template.serviceNotes === "string" ? template.serviceNotes : null,
        sourceTemplateId: args.templateId,
        logLabel: "clone_setlist_from_template",
    })
    if (!written.ok) return written

    return {
        ok: true,
        setlistId: written.setlistId,
        sourceTemplateId: args.templateId,
        trackCount: templateTracks.length,
        ownerId: uid,
        ownerName: written.ownerName,
        version: 1,
        bondReviewCount: written.bondReviewCount,
        bondReviewRows: written.bondReviewRows,
        book: written.book,
        unresolvedLiturgy: written.unresolvedLiturgy,
    }
}

// ─── shared: write a new setlist from template-shaped rows ──────────────────

export interface WriteSetlistFromRowsInput {
    /** Template-shaped rows: COPYABLE_TRACK_FIELDS plus optional `liturgyRefs`. */
    rows: Record<string, unknown>[]
    name: string
    /** See CloneSetlistFromTemplateArgs.newEventDate. */
    eventDate?: string | null
    /** See CloneSetlistFromTemplateArgs.book. */
    book?: string | null
    templateType?: string | null
    serviceNotes?: string | null
    sourceTemplateId: string
    /** Further setlist fields to store (e.g. the service class). Undefined values are skipped. */
    extraSetlistFields?: Record<string, unknown>
    logLabel: string
}

export interface WriteSetlistFromRowsResult {
    ok: true
    setlistId: string
    trackIds: string[]
    ownerName: string
    book: string | null
    bondReviewCount: number
    bondReviewRows: BondReviewRow[]
    unresolvedLiturgy: UnresolvedLiturgyRow[]
}

/**
 * Create a setlist and its track docs from template-shaped rows, in one batch.
 * Shared by clone_setlist_from_template and create_setlist_from_draft so both
 * write the same track docs, bind the book the same way (per-book
 * `liturgyRefs` resolved for `book`; unresolved rows listed, never given a
 * borrowed page) and run the same advisory bond audit. The caller has already
 * checked the editor role and the rate limit. Validation (unknown book, bad
 * event date, a template page outside its book) is refused before any write.
 */
export async function writeSetlistFromTemplateRows(
    db: DB,
    uid: string,
    org: OrgId,
    input: WriteSetlistFromRowsInput,
): Promise<WriteSetlistFromRowsResult | RichErrorEnvelope> {
    const templateTracks = input.rows
    // Resolve the per-book liturgy refs BEFORE the batch. A template slot with
    // a page outside its book's range is a defect in the template, not in this
    // clone — refuse the whole clone with the registry's own message rather
    // than writing a setlist that is quietly missing page numbers.
    const cloneBook =
        typeof input.book === "string" && input.book.trim() ? input.book.trim() : null
    if (cloneBook && !getRegistryEntry(cloneBook)) {
        return richError(
            "unknown_book",
            `Unknown book '${cloneBook}'.`,
            { book: cloneBook },
            "Call list_books for valid slugs.",
        )
    }
    // undefined → the row carries no per-book refs, so its legacy `liturgyRef`
    // (if any) copies verbatim. null → it carries refs but none for this book.
    // An EXPLICIT `book: null` is "no book" (a family's own booklet): no row
    // keeps any page at all, literal `liturgyRef` included.
    const noBook = input.book === null
    const resolvedRefs: Array<LiturgyRef | null | undefined> = []
    const unresolvedSlots: Array<{ position: number; booksAvailable: string[] }> = []
    for (let i = 0; i < templateTracks.length; i++) {
        const refs = (templateTracks[i] as Record<string, unknown>)
            .liturgyRefs as SlotLiturgyRefs | undefined
        if (!refs || typeof refs !== "object" || Object.keys(refs).length === 0) {
            resolvedRefs.push(undefined)
            continue
        }
        const res = resolveSlotLiturgyRef(refs, cloneBook)
        if (res.status === "invalid") {
            const title = (templateTracks[i] as Record<string, unknown>).title
            return richError(
                res.machineCode,
                `Template row ${i} ('${typeof title === "string" ? title : ""}'): ${res.message}`,
                { position: i, book: cloneBook, liturgyRefs: refs },
                "Fix the template's liturgyRefs for this book (update_template), then clone again.",
            )
        }
        if (res.status === "resolved") {
            resolvedRefs.push(res.ref)
        } else {
            resolvedRefs.push(null)
            unresolvedSlots.push({ position: i, booksAvailable: Object.keys(refs) })
        }
    }

    const eventDate = input.eventDate
    if (eventDate !== undefined && eventDate !== null) {
        if (!eventDate.trim()) {
            return richError(
                "invalid_argument",
                "newEventDate must be a non-empty ISO date.",
                { newEventDate: eventDate },
                "Pass a YYYY-MM-DD or full ISO date string, or omit to skip the override.",
            )
        }
        if (Number.isNaN(Date.parse(eventDate))) {
            return richError(
                "invalid_argument",
                `newEventDate must be an ISO date string (got "${eventDate}").`,
                { newEventDate: eventDate },
                "Pass a YYYY-MM-DD or full ISO date string.",
            )
        }
    }

    const ownerName = await ownerNameFor(db, uid)
    const newSetlistId = crypto.randomUUID()

    // C11M1-001: denormalize songCount on the new setlist — same rule as
    // clone_setlist + every server-tracks-write mutation. Templates store
    // tracks inline; payload.type defaults to "song" downstream so isSongType
    // on the source row (which may be undefined → song) is the correct count.
    const derived = deriveSetlistCounts(
        templateTracks as Array<{ type?: unknown; fileId?: unknown }>,
    )
    const setlistPayload: Record<string, unknown> = {
        id: newSetlistId,
        name: input.name,
        // v11-02-03: stamp the caller's org on the setlist created from a
        // template. Like clone_setlist, this raw-batch writer previously stamped
        // no orgId — a BL template-clone would default to crc and leak into CRC's
        // listings. (v11-05-01: the template READ is now org-walled above.)
        orgId: org,
        date: FieldValue.serverTimestamp(),
        updatedAt: FieldValue.serverTimestamp(),
        // trackCount / songCount / fileIds from the seeded rows.
        ...derived,
        hydrated: true,
        ownerId: uid,
        ownerName,
        version: 1,
        lastModifiedAt: new Date().toISOString(),
        lastModifiedBy: uid,
        sourceTemplateId: input.sourceTemplateId,
    }

    if (eventDate !== undefined && eventDate !== null) {
        setlistPayload.eventDate = toTimestamp(eventDate, org)
    }
    // BET-6: the advisory week key for the new date (CRC only; absent when unknown).
    if (setlistPayload.eventDate !== undefined) {
        const week = await computeWeek(setlistPayload.eventDate, org)
        if (week) Object.assign(setlistPayload, weekFields(week))
    }

    if (cloneBook) setlistPayload.book = cloneBook
    if (typeof input.templateType === "string") {
        setlistPayload.templateType = input.templateType
        // Setlist memory r2: the stored class follows the templateType written
        // (a draft's explicit class, in extraSetlistFields, wins below).
        Object.assign(setlistPayload, storedClassFor({ templateType: input.templateType }))
    }
    if (typeof input.serviceNotes === "string") {
        setlistPayload.serviceNotes = input.serviceNotes
    }
    for (const [k, v] of Object.entries(input.extraSetlistFields ?? {})) {
        if (v !== undefined) setlistPayload[k] = v
    }


    // Parent + every row in ONE transaction through the single writer.
    const newRows: Array<{ id: string; data: Record<string, unknown> }> = []

    const nowIso = new Date().toISOString()
    const newTrackIds: string[] = []
    templateTracks.forEach((src, i) => {
        const newTrackId = crypto.randomUUID()
        newTrackIds.push(newTrackId)
        const payload: Record<string, unknown> = {
            id: newTrackId,
            setlistId: newSetlistId,
            orgId: org, // v11-02-03: same tenant as the created parent setlist
            order: i,
            version: 1,
            lastModifiedAt: nowIso,
        }
        for (const field of COPYABLE_TRACK_FIELDS) {
            const v = (src as Record<CopyableTrackField, unknown>)[field]
            if (v !== undefined && v !== null) payload[field] = v
        }
        // A row with per-book refs is authoritative for this book: a resolved
        // ref replaces any literal `liturgyRef` on the template row, and an
        // unresolved one clears it. Never let a page meant for another book
        // ride along.
        const resolved = resolvedRefs[i]
        if (resolved !== undefined) {
            if (resolved === null) delete payload.liturgyRef
            else payload.liturgyRef = resolved
        }
        if (noBook) delete payload.liturgyRef
        if (typeof payload.title !== "string") payload.title = ""
        if (typeof payload.type !== "string") payload.type = "song"
        newRows.push({ id: newTrackId, data: payload })
    })

    await createSetlistWithRows(db, org, { setlistId: newSetlistId, setlist: setlistPayload, rows: newRows }, { actor: uid })
    logger.info(`[mcp] ${input.logLabel} committed`, {
        sourceTemplateId: input.sourceTemplateId,
        newSetlistId,
        trackCount: templateTracks.length,
        copiedFileIds: derived.fileIds.length,
    })

    // FU-c12-4 — parity with clone_setlist: advisory bond review computed AFTER
    // the commit so a failed audit never blocks the clone write (fail-soft).
    // Template bonds are copied verbatim, so a stale template bond propagates
    // into the new setlist silently — flag any cloned row whose title diverges
    // from its bonded chart filename.
    let bondReviewCount = 0
    let bondReviewRows: BondReviewRow[] = []
    try {
        const bonded = templateTracks
            .map((src, i) => {
                const row = src as Record<string, unknown>
                return {
                    trackId: newTrackIds[i],
                    title: typeof row.title === "string" ? row.title : "",
                    fileId: typeof row.fileId === "string" ? row.fileId : "",
                }
            })
            .filter((b) => b.fileId)
        const audit = await auditBondedRows(db, bonded)
        bondReviewCount = audit.mismatchCount
        // newTrackIds[i] is the clone row at `order: i`, so the index IS the
        // position the caller targets in the new setlist.
        const positionByTrackId = new Map(newTrackIds.map((id, i) => [id, i]))
        bondReviewRows = toBondReviewRows(audit, positionByTrackId)
    } catch (err) {
        logger.warn(
            `[mcp] ${input.logLabel} bond audit failed (fail-soft)`,
            {
                newSetlistId,
                err: err instanceof Error ? err.message : String(err),
            },
        )
    }

    return {
        ok: true,
        setlistId: newSetlistId,
        trackIds: newTrackIds,
        ownerName,
        book: cloneBook,
        bondReviewCount,
        bondReviewRows,
        unresolvedLiturgy: unresolvedSlots.map((u) => {
            const src = templateTracks[u.position] as Record<string, unknown>
            return {
                position: u.position,
                trackId: newTrackIds[u.position],
                title: typeof src.title === "string" ? src.title : "",
                booksAvailable: u.booksAvailable,
            }
        }),
    }
}
