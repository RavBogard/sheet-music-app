import { FieldValue } from "firebase-admin/firestore"
import { maintainSetlist } from "@/lib/setlist-ops"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { getTracksForSetlist } from "@/lib/server-tracks"
import { emailAllMembers } from "@/lib/email"
import { sendPushToUsers } from "@/lib/push-send"
import { sendSMS } from "@/lib/sms"
import { recordSongUsage } from "@/lib/song-usage"
import { assertEditor } from "@/lib/mcp/server-tracks-write"
import { getTenantMembership, listTenantMembers, readTenantRole, type TenantRole } from "@/lib/org/access"
import {
    readLastModifiedAt,
    readVersion,
    richError,
    staleVersionEnvelope,
    type RichErrorEnvelope,
    type StaleVersionEnvelope,
} from "@/lib/mcp/error-envelopes"
import { getChartHealth } from "@/lib/file-fetcher"
import { isTestUid } from "@/lib/test-isolation"
import { rowOrg } from "@/lib/org/membership"
import { orgString } from "@/lib/org/strings"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"
import { logger } from "@/lib/logger"
import {
    WRITE_RECEIPTS_COLLECTION,
    type StoredWriteReceipt,
    writeInputHash,
    writeReceiptId,
} from "@/lib/mcp/write-receipts"

/**
 * MCP notify_band — tell the band about a setlist via MCP, mirroring
 * the in-app `/api/setlist/publish` flow's snapshot + multi-channel
 * fan-out so an MCP-published setlist is operationally identical to a
 * UI-published one.
 *
 * Recipient model (v11.4-01, D8 item 1): a REAL publish requires an
 * explicit `recipients[]` — it never fans out to an implicitly-derived
 * generic roster (that implicit fan-out was the v11.2 BUG-9 blast class).
 * When `recipients` is undefined, a real publish refuses with
 * `recipients_required`; only `dryRun`/`preview_notify_band` auto-derive the
 * default org-scoped candidate audience (roles {admin, band_leader,
 * musician}, scoped to the setlist's org, minus the caller) so the caller
 * can review it and then re-publish with an explicit set. `member`-only
 * accounts (congregation, not band) are excluded from that candidate set.
 *
 * Notification channels (matches the HTTP route):
 *   - In-app: users/{uid}/notifications/{id} doc per recipient with uid.
 *   - FCM push: sendPushToUsers for uids that have a registered token.
 *   - Email: emailAllMembers via Resend; honors user.email; supports note + subject overrides.
 *   - SMS: sendSMS for users with `musicianProfile.notificationPreferences.sms === true` AND a phone — first-publish only (re-publish skips SMS to control cost).
 *
 * Side effects on the setlist doc:
 * `lastNotifiedSnapshot` (song-row title/key/fileId list), `lastNotifiedAt`,
 * `updatedAt`. A history audit entry is written to setlists/{id}/history.
 *
 * dryRun=true returns the would-publish plan without writing anything or
 * dispatching any messages. Useful for Daniel-in-Claude to confirm the
 * recipient set before pushing the button.
 *
 * Auth: admin or band_leader. Rate limit `api` tier with trusted-leader
 * bypass — publish is the load-bearing weekly action; rate-limiting an
 * admin out of it would block the band's Friday packet.
 */

// Cycle-2 REG-001b: errors return the canonical rich envelope.

interface RecipientPayload {
    uid?: string
    name?: string
    email?: string
    instrument?: string
}

/** A named recipient the send will NOT tell, and why. */
export interface DroppedRecipient {
    uid: string
    name: string | null
    reason: "is_you" | "not_a_member" | "test_account"
}

interface ResolvedRecipient {
    uid?: string
    name: string
    email: string | null
    instrument?: string
    phone?: string
    smsOptIn?: boolean
}

export interface PublishSetlistArgs {
    setlistId: string
    recipients?: RecipientPayload[]
    note?: string
    subject?: string
    dryRun?: boolean
    /** Audience preset — only honored when `recipients` is not provided. */
    audience?: "band" | "all"
    /**
     * Bypass the pre-flight chart-health check. By default, publish refuses
     * if any bonded chart is missing or unreachable (B-003 fix from the
     * 2026-05-16 Bar Mitzvah session — the band was emailed 4 broken charts
     * because nobody verified). `force: true` proceeds anyway — operator
     * has decided the broken charts are acceptable (e.g. the band will
     * lead-live those songs).
     */
    force?: boolean
    /**
     * W-04 Plan 03 optimistic-concurrency gate. When supplied, rejects
     * with the stale_version envelope if the setlist's current version
     * has advanced past `lastSeenVersion` — no snapshot is written, no
     * notifications fan out. Optional (matches the cross-cutting "OPTIONAL
     * on every tool" policy); W-04 §Q5 originally specified strict-required
     * for publish, but staying consistent with the other 5 gated paths
     * means pre-W-04 agents and HTTP callers keep working without forcing
     * them to pass it.
     */
    lastSeenVersion?: number
    /**
     * Optional caller-minted retry key for a real publish. Same key + same
     * payload returns the original delivery receipt; omit/use a new key for a
     * deliberate re-publish, which remains a distinct fan-out action.
     */
    idempotencyKey?: string
}

export interface PublishSetlistResult {
    ok: true
    setlistId: string
    setlistName: string
    wasNotifiedBefore: boolean
    dryRun: boolean
    recipientCount: number
    recipients: Array<{
        uid?: string
        name: string
        email: string | null
        smsEligible: boolean
    }>
    /** Per-channel results. dryRun zeros everything. */
    delivery: {
        inApp: { sent: number; failed: number }
        push: { sent: number; failed: number }
        email: { sent: number; failed: number }
        sms: { sent: number; failed: number; skippedRenotify: boolean }
    }
    snapshot: Array<{ title: string; key: string; fileId: string }>
    /**
     * Post-write setlist version (unchanged on dryRun, bumped on real
     * commit by Plan 03). Lets callers chain a `lastSeenVersion` follow-up
     * without a separate get_setlist. version-echo-missing NOTE (v6
     * bugstomp).
     */
    version: number
    receiptId?: string
    replayed?: boolean
    /**
     * Chart-health pre-flight report. Always populated. Each entry mirrors
     * `verify_setlist_charts.rows[]` shape: { fileId, title, status }.
     * `unhealthy[]` is the subset with status missing/unreachable — same set
     * the publish refused on (or `force: true` bypassed). Aggregate counts
     * (`missingCount`, `unreachableCount`) save the caller from filtering
     * `unhealthy[]` themselves; same shape preview_notify_band returns (F-006).
     *
     * Cycle-3 b5 followup: `needsSyncCount` matches a1's NEW-5 field on
     * `VerifySetlistChartsResult` — rows where Drive has the bytes but
     * Storage doesn't yet. Chart still SERVES via the file-fetcher's
     * Drive fallback, so publish does NOT refuse on it; the count is
     * surfaced so callers know which rows `/api/cron/drive-sync` is
     * mid-resolving.
     */
    chartHealth: {
        bondedCount: number
        okCount: number
        missingCount: number
        unreachableCount: number
        needsSyncCount: number
        /**
         * Cycle-3 BUG-002. Bonded tracks whose source-of-truth mime is
         * `application/vnd.google-apps.shortcut` — `generate_gig_packet`
         * drops these from the merged PDF, so they count as un-renderable
         * and join `unhealthy[]`. Pre-fix the per-row probe returned `ok`
         * and the band saw a broken chart at publish time.
         */
        shortcutUnresolvedCount: number
        unhealthy: Array<{
            trackId: string
            title: string
            fileId: string
            status: "missing" | "unreachable" | "shortcut_unresolved"
            reason: string
        }>
    }
}

const PUBLISH_AUDIENCE_ROLES_BAND = [
    "admin",
    "band_leader",
    "musician",
] as const
const PUBLISH_AUDIENCE_ROLES_ALL = [
    "admin",
    "band_leader",
    "musician",
    "member",
] as const

/**
 * Cycle-5 C5C-005 — exclude test traffic from default-audience derivation.
 * Filters anyone whose uid matches `isTestUid` (cycle-7 Lane 1 broadens this
 * from `startsWith("test-")` to also cover `c<N>i<N>[a]-…` + `cf<N>-…`
 * cowork-probe shapes) OR whose displayName starts with `[TEST]`
 * (autonomous-run convention). Callers who legitimately want test
 * recipients on a publish must pass them via explicit `recipients: [...]`
 * AND short-circuit defenses below allow the override only when the
 * setlist owner is a real prod uid (so cross-owner test-callers can't
 * route through). Doesn't filter the publisher's own uid (a separate
 * `doc.id === callerUid` skip handles that).
 */
function isTestUserRow(uid: string, data: Record<string, unknown>): boolean {
    if (isTestUid(uid)) return true
    const displayName =
        typeof data.displayName === "string" ? data.displayName : null
    if (displayName && /^\[TEST\]/i.test(displayName)) return true
    return false
}

async function resolveDefaultRecipients(
    db: FirebaseFirestore.Firestore,
    callerUid: string,
    audience: "band" | "all",
    // v11.2-02 (BUG-9): only members of the setlist's org. Without this the
    // default audience was the ENTIRE users collection → a BL publish
    // notified CRC's roster (the report's BUG-9). Multi-tenant P2: read from
    // the tenant's memberships.
    orgScope: OrgId,
): Promise<ResolvedRecipient[]> {
    const roles =
        audience === "all"
            ? PUBLISH_AUDIENCE_ROLES_ALL
            : PUBLISH_AUDIENCE_ROLES_BAND
    // Multi-tenant P2: the audience is the setlist tenant's members holding an
    // audience role IN THAT TENANT (listTenantMembers), replacing the global
    // `users.role` query + in-memory orgIds wall.
    const members = await listTenantMembers(orgScope, {
        roles: [...roles] as TenantRole[],
    })
    const resolved: ResolvedRecipient[] = []
    for (const m of members) {
        const doc = { id: m.uid }
        if (doc.id === callerUid) continue
        const data = (m.profile ?? {}) as Record<string, unknown>
        // Cycle-5 C5C-005 — test-* uids + [TEST] displayName prefixes are
        // filtered from the default-audience derivation so a publish without
        // explicit `recipients` never fans out to autonomous-run test
        // accounts. Explicit `recipients: [...]` still allows test targets.
        if (isTestUserRow(doc.id, data)) continue
        const email = typeof data.email === "string" ? data.email : null
        const name =
            (typeof data.displayName === "string" && data.displayName) ||
            (typeof data.name === "string" && data.name) ||
            email ||
            doc.id
        const profile = (data.musicianProfile ?? {}) as Record<string, unknown>
        const prefs = (profile.notificationPreferences ?? {}) as Record<
            string,
            unknown
        >
        const phone =
            typeof profile.phone === "string"
                ? profile.phone
                : typeof data.phone === "string"
                  ? data.phone
                  : undefined
        resolved.push({
            uid: doc.id,
            name,
            email,
            phone,
            smsOptIn: prefs.sms === true,
        })
    }
    return resolved
}

async function resolveOverrideRecipients(
    db: FirebaseFirestore.Firestore,
    callerUid: string,
    overrides: RecipientPayload[],
    // v11.2-02 (BUG-9) defense-in-depth: drop uid-bearing override entries
    // whose resolved doc's orgIds exclude the setlist's org. Email-only
    // entries (no uid) pass through — operator-explicit, same posture as the
    // isTestUid email passthrough.
    orgScope: OrgId,
    // The confirmation preview reports every named entry that will not be told, and why.
    dropped: DroppedRecipient[] = [],
): Promise<ResolvedRecipient[]> {
    const resolved: ResolvedRecipient[] = []
    const uidLookups = overrides.filter((r) => r.uid).map((r) => r.uid!)
    const userDataByUid = new Map<string, Record<string, unknown>>()
    if (uidLookups.length > 0) {
        const docs = await Promise.all(
            uidLookups.map((uid) => db.collection("users").doc(uid).get()),
        )
        for (const doc of docs) {
            if (doc.exists) {
                userDataByUid.set(doc.id, doc.data() as Record<string, unknown>)
            }
        }
    }
    // Multi-tenant P2: membership of the setlist's tenant, per uid.
    const memberUids = new Set<string>()
    await Promise.all(
        uidLookups.map(async (uid) => {
            const m = await getTenantMembership(uid, orgScope, { db })
            if (m && m.role !== "denied") memberUids.add(uid)
        }),
    )
    for (const r of overrides) {
        if (r.uid === callerUid) {
            dropped.push({ uid: r.uid, name: r.name ?? null, reason: "is_you" })
            continue
        }
        const data = r.uid ? userDataByUid.get(r.uid) : undefined
        // v11.2-02 (BUG-9): drop a uid-bearing entry that is not a member of
        // the setlist's tenant. Email-only entries (no uid) bypass —
        // operator-explicit.
        if (r.uid && !memberUids.has(r.uid)) {
            dropped.push({ uid: r.uid, name: r.name ?? null, reason: "not_a_member" })
            continue
        }
        const email =
            r.email ?? (typeof data?.email === "string" ? (data.email as string) : null)
        const name =
            r.name ??
            (typeof data?.displayName === "string"
                ? (data.displayName as string)
                : null) ??
            (typeof data?.name === "string" ? (data.name as string) : null) ??
            email ??
            r.uid ??
            "Unknown"
        const profile = (data?.musicianProfile ?? {}) as Record<string, unknown>
        const prefs = (profile.notificationPreferences ?? {}) as Record<
            string,
            unknown
        >
        const phone =
            typeof profile.phone === "string"
                ? profile.phone
                : typeof data?.phone === "string"
                  ? (data.phone as string)
                  : undefined
        resolved.push({
            uid: r.uid,
            name,
            email,
            instrument: r.instrument,
            phone,
            smsOptIn: prefs.sms === true,
        })
    }
    return resolved
}

/** What the band would receive, returned by the confirmation preview (previewOnly). */
export interface NotifyBandOutgoing {
    inApp: { title: string; body: string; link: string } | null
    push: { title: string; body: string; link: string } | null
    email: {
        recipientCount: number
        /** null: the standard setlist email subject. */
        subject: string | null
        /** The note above the song list (the caller's note, then the setlist's service notes). */
        note: string | null
        songs: string[]
        eventDate: string
    } | null
    /** null: no SMS goes out (the band was told before, or nobody opted in). */
    sms: { recipientCount: number; text: string } | null
}

export interface PublishSetlistOptions {
    /**
     * The confirmation preview: run EVERY check the real send runs (the
     * recipients_required refusal, the test-owner gates and the chart-health
     * refusal included, which dryRun relaxes), then stop before anything is
     * written or sent and say what would go out. Never combined with dryRun.
     */
    previewOnly?: boolean
    /**
     * The confirmed send: the delivery digest the person was shown. If the
     * recipients resolve differently now (someone joined or left, an email,
     * phone or SMS opt-in changed), refuse with recipients_changed before
     * anything is written or sent.
     */
    expectDeliveryDigest?: string
}

/** A preview whose idempotencyKey names a send already completed: the receipt, nothing new. */
export interface NotifyBandAlreadySent {
    alreadySent: true
    receiptId: string
    receipt: PublishSetlistResult
}

const DROP_REASON_TEXT: Record<DroppedRecipient["reason"], string> = {
    is_you: "you are the sender, and a sender is never notified of their own send",
    not_a_member: "this account is not a member of this organization",
    test_account: "this is a test account, which a real send never reaches",
}

/**
 * The digest of exactly who would be told what, by which channel: per
 * recipient (in order) the uid, the name the email greets, the email target,
 * and the SMS target when SMS goes; plus the tenant and whether the band was
 * told before (which decides SMS). The preview seals it into the token; the
 * confirmed send recomputes it and refuses on any difference.
 */
function deliveryDigest(
    org: OrgId,
    wasNotifiedBefore: boolean,
    recipients: ResolvedRecipient[],
): string {
    return writeInputHash({
        org,
        wasNotifiedBefore,
        recipients: recipients.map((r) => ({
            uid: r.uid ?? null,
            name: r.name,
            email: r.email ?? null,
            sms: !wasNotifiedBefore && r.smsOptIn && r.phone ? r.phone : null,
        })),
    })
}

/** The setlist's date as the email and SMS print it. */
function eventDateOf(setlist: Record<string, unknown>): { date: Date; label: string } {
    const eventDateRaw = setlist.eventDate ?? setlist.date
    const date =
        eventDateRaw &&
        typeof eventDateRaw === "object" &&
        "toDate" in eventDateRaw &&
        typeof (eventDateRaw as { toDate: unknown }).toDate === "function"
            ? (eventDateRaw as { toDate(): Date }).toDate()
            : new Date()
    const label = date.toLocaleDateString("en-US", {
        month: "long",
        day: "numeric",
        year: "numeric",
    })
    return { date, label }
}

/** The email's note and subject, exactly as the send passes them to emailAllMembers. */
function emailWording(
    args: PublishSetlistArgs,
    setlist: Record<string, unknown>,
): { note: string | undefined; subject: string | undefined } {
    const trimmedNote =
        typeof args.note === "string" ? args.note.trim().slice(0, 2000) : undefined
    const trimmedSubject =
        typeof args.subject === "string"
            ? args.subject.trim().slice(0, 200)
            : undefined
    const serviceNotes =
        typeof setlist.serviceNotes === "string"
            ? setlist.serviceNotes.trim()
            : undefined
    const combinedNote =
        [trimmedNote, serviceNotes].filter(Boolean).join("\n\n") || undefined
    return { note: combinedNote, subject: trimmedSubject }
}

function inAppMessage(setlistId: string, setlistName: string) {
    return {
        title: "New setlist published",
        body: `"${setlistName}" is now available`,
        link: `/perform/setlist/${setlistId}`,
    }
}

function smsText(org: OrgId, setlistId: string, setlistName: string, eventDateStr: string): string {
    const origin = process.env.NEXT_PUBLIC_BASE_URL || "https://centralreform.live"
    return `${orgString(org, "sms.publishPrefix")}: "${setlistName}" for ${eventDateStr} has been published. View it at ${origin}/perform/setlist/${setlistId}`
}

/** The payload an idempotencyKey receipt is bound to. One definition, used by the send and the replay. */
function notifyInputHash(args: PublishSetlistArgs): string {
    return writeInputHash({
        setlistId: args.setlistId,
        recipients: args.recipients,
        audience: args.audience,
        note: args.note,
        subject: args.subject,
        force: args.force,
    })
}

/**
 * The completed receipt of a real send made with this idempotencyKey and this
 * exact payload, as the send returned it (replayed:true), or null. Sends
 * nothing and writes nothing: a transport retry of a confirmed send whose
 * token was already spent gets its receipt back this way. The caller must
 * still pass the same editor gate the send does (a receipt names its
 * recipients); otherwise the usual forbidden_role refusal.
 */
export async function replayNotifyBandReceipt(
    callerUid: string,
    args: PublishSetlistArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<PublishSetlistResult | RichErrorEnvelope | null> {
    const idempotencyKey = args.idempotencyKey?.trim()
    if (!idempotencyKey) return null
    initAdmin()
    const db = getFirestore()
    const editor = await assertEditor(db, callerUid, org)
    if (!editor.ok) return editor
    const receiptId = writeReceiptId("notify_band", callerUid, org, idempotencyKey)
    const snap = await db.collection(WRITE_RECEIPTS_COLLECTION).doc(receiptId).get()
    if (!snap.exists) return null
    const prior = snap.data() as StoredWriteReceipt<PublishSetlistResult>
    if (prior.tool !== "notify_band" || prior.uid !== callerUid || prior.orgId !== org) return null
    if (prior.inputHash !== notifyInputHash(args)) return null
    if (prior.state !== "complete" || !prior.result) return null
    return { ...prior.result, receiptId, replayed: true }
}

/** The refusal when the delivery set no longer matches what the preview showed. Nothing is sent. */
export function recipientsChangedError(setlistId: string) {
    return richError(
        "recipients_changed",
        "Who would be told, or how, has changed since the preview (someone joined or left, or an email, phone or SMS choice changed). Nothing was sent.",
        { setlistId },
        "Call notify_band again without confirmToken for a fresh preview, show it to the person, and confirm again.",
    )
}

export async function publishSetlist(
    callerUid: string,
    args: PublishSetlistArgs,
    // v11.2-02 (BUG-9): caller's resolved org. Used for the caller-org wall
    // (a caller may not publish/preview another tenant's setlist) and, post-
    // wall, as the recipient scope. Defaults crc so internal callers + the
    // emulator suite stay behavior-neutral; the MCP route passes orgFrom(extra).
    org: OrgId = DEFAULT_ORG_ID,
    opts: PublishSetlistOptions = {},
): Promise<
    | PublishSetlistResult
    | (PublishSetlistResult & { outgoing: NotifyBandOutgoing; dropped: Array<DroppedRecipient & { why: string }>; deliveryDigest: string })
    | NotifyBandAlreadySent
    | RichErrorEnvelope
    | StaleVersionEnvelope
> {
    const previewOnly = opts.previewOnly === true
    if (previewOnly && args.dryRun)
        return richError(
            "invalid_argument",
            "A confirmation preview runs the real send's checks; it cannot also be a dryRun.",
            { field: "dryRun" },
        )
    if (!args.setlistId?.trim())
        return richError(
            "invalid_argument",
            "setlistId must be a non-empty string.",
            { field: "setlistId" },
        )

    initAdmin()
    const db = getFirestore()

    const editor = await assertEditor(db, callerUid, org)
    if (!editor.ok) return editor

    const idempotencyKey = args.idempotencyKey?.trim()
    if (args.idempotencyKey !== undefined && (!idempotencyKey || idempotencyKey.length > 128)) {
        return richError(
            "invalid_argument",
            "idempotencyKey must be 1-128 non-whitespace characters when supplied.",
            { field: "idempotencyKey" },
        )
    }
    const receiptId = idempotencyKey
        ? writeReceiptId("notify_band", callerUid, org, idempotencyKey)
        : undefined
    const receiptRef = receiptId
        ? db.collection(WRITE_RECEIPTS_COLLECTION).doc(receiptId)
        : undefined
    const inputHash = idempotencyKey ? notifyInputHash(args) : undefined

    // A completed receipt is authoritative even though publish advanced the
    // setlist version: a transport retry with the old lastSeenVersion must
    // recover the success, not be misreported as a fresh stale-version error.
    if (!args.dryRun && receiptRef) {
        const priorSnap = await receiptRef.get()
        if (priorSnap.exists) {
            const prior = priorSnap.data() as StoredWriteReceipt<PublishSetlistResult>
            if (prior.inputHash !== inputHash) {
                return richError(
                    "idempotency_key_reused",
                    "This idempotencyKey was already used for a different notify_band payload.",
                    { idempotencyKey, receiptId },
                    "Use the original payload to retrieve its receipt, or mint a new key for a deliberate re-publish.",
                )
            }
            if (prior.state === "complete" && prior.result) {
                // The real call would hand this receipt back and send nothing,
                // so that is what the preview says, before any later check.
                if (previewOnly && receiptId)
                    return { alreadySent: true, receiptId, receipt: { ...prior.result, receiptId, replayed: true } }
                return { ...prior.result, receiptId, replayed: true }
            }
            return richError(
                "operation_in_progress",
                "A publish with this idempotencyKey is already in progress.",
                { idempotencyKey, receiptId, setlistId: args.setlistId },
                "Retry with the same key after the original publish finishes; do not mint a new key unless you intend another fan-out.",
            )
        }
    }

    // assertEditor already gates on admin OR band_leader; this re-read is just
    // for the rate-limit bypass + audit. The setlist-ownership branch is moot
    // for MCP (every caller that got past assertEditor is already a trusted
    // leader) but kept for parity with the HTTP route's auth contract.
    const role = await readTenantRole(db, callerUid, org)
    const bypass = role === "admin" || role === "band_leader"
    // A confirmation preview does not cost a rate-limit unit; the send does.
    const limited = previewOnly ? null : await checkUserRateLimit(callerUid, "api", { bypass })
    if (limited)
        return richError(
            "rate_limited",
            limited.error,
            undefined,
            "Retry after the cooldown window, or ask an admin to bypass via trusted-leader role.",
        )

    const setlistRef = db.collection("setlists").doc(args.setlistId)
    const setlistSnap = await setlistRef.get()
    if (!setlistSnap.exists)
        return richError(
            "setlist_not_found",
            `Setlist '${args.setlistId}' was not found.`,
            { setlistId: args.setlistId },
            "Verify the id via list_setlists.",
        )
    const setlist = setlistSnap.data() as Record<string, unknown>

    // v11.2-02 (BUG-9): caller-org wall. A caller may not publish (or preview,
    // since previewPublish routes through here with dryRun) a setlist in
    // another org — return the SAME setlist_not_found envelope as the absent
    // branch (no existence leak, no audience enumeration), mirroring
    // loadEditableSetlist's v11-02-03 check + the v11.2-01 commit wall. Applies
    // to dryRun too: tenant isolation is NOT an observability gate. setlistOrg
    // is then the authoritative recipient scope below.
    const setlistOrg = rowOrg(setlist.orgId)
    if (setlistOrg !== org)
        return richError(
            "setlist_not_found",
            `Setlist '${args.setlistId}' was not found.`,
            { setlistId: args.setlistId },
            "Verify the id via list_setlists.",
        )

    // Cycle-7 Lane 1 — Convergence A (closes C7I1-008 + C7I3-002 +
    // Instance-5 headline). Real-publish (NOT dryRun) refuses on two
    // owner-shape gates BEFORE recipient resolution so audience-leak to
    // real humans is structurally impossible even when an explicit
    // `recipients:[…]` override is supplied. dryRun stays observable per
    // `[[feedback_dryrun_is_observability]]` — callers can still inspect
    // would-be recipients without triggering the fanout.
    //
    //  Gate 1 — test-owner setlist: a setlist owned by a test-shape uid
    //  must NEVER fan out to real humans, regardless of caller. Closes
    //  the C7I1-008 audience-leak (caller=test, owner=test, recipients
    //  auto-derived → 18 real emails).
    //
    //  Gate 2 — test-caller on real-owner setlist: a test bearer
    //  cannot real-publish a real-owner setlist. dryRun is permitted
    //  (observability). Closes the C7I3-002 non-owner PII visibility
    //  concern for the real-publish path. Owners of their own real
    //  setlists are unaffected (caller is not a test uid).
    const ownerIdRaw = setlist.ownerId
    const ownerId = typeof ownerIdRaw === "string" ? ownerIdRaw : null
    if (!args.dryRun && isTestUid(ownerId)) {
        return richError(
            "test_owner_cannot_publish_to_real_humans",
            "Refusing to publish a test-owned setlist to real humans. The setlist owner uid is a test-shape uid (test-*, c<N>i<N>-*, cf<N>-*); fan-out would route to production band members.",
            {
                errorCode: 403,
                setlistId: args.setlistId,
                ownerId,
            },
            "Use dryRun:true to inspect would-be recipients without sending. To actually publish, the setlist must be owned by a real (non-test) uid.",
        )
    }
    if (!args.dryRun && isTestUid(callerUid) && ownerId && !isTestUid(ownerId)) {
        return richError(
            "cross_owner_publish_forbidden",
            "Test-bearer callers may NOT real-publish a setlist owned by a real (non-test) uid. dryRun is permitted (observability).",
            {
                errorCode: 403,
                setlistId: args.setlistId,
                callerUid,
                ownerId,
            },
            "Pass dryRun:true to inspect recipients, or use a real (non-test) bearer to actually publish on behalf of the owner.",
        )
    }

    // W-04 Plan 03: optional setlist-level stale-version gate. Fires
    // BEFORE the (expensive) chart-health pre-flight + recipient
    // resolution so a known-stale publish bails cheaply. dryRun is NOT
    // exempt — the version check is the agent's "is my view current?"
    // signal, and a stale dryRun report is worse than an honest refusal.
    if (args.lastSeenVersion !== undefined) {
        const currentVersion = readVersion(setlist)
        if (currentVersion !== args.lastSeenVersion) {
            return staleVersionEnvelope({
                resource: "setlist",
                currentVersion,
                lastSeenVersion: args.lastSeenVersion,
                lastModifiedBy: setlist.lastModifiedBy as string | undefined,
                lastModifiedAt: readLastModifiedAt(setlist),
            })
        }
    }

    const tracks = (await getTracksForSetlist(db, args.setlistId, setlist)) as Array<{
        id?: string
        fileId?: string
        title?: string
        key?: string
        type?: string
        mimeType?: string
    }>
    const songTracks = tracks.filter((t) => !t.type || t.type === "song")
    const hasSongs = songTracks.some((t) => !!t.fileId)
    if (!hasSongs) {
        return richError(
            "no_bonded_songs",
            "Setlist must have at least one song row with a bonded chart before publishing.",
            { setlistId: args.setlistId, trackCount: tracks.length },
            "Add tracks via add_track_to_setlist / bulk_add_tracks first.",
        )
    }

    // ── Pre-flight chart-health check (B-003 / A-001) ───────────────────
    // HEAD-probe every bonded chart so the band never gets a 404 on a row
    // they were emailed. Refuses to publish on broken charts unless the
    // caller explicitly passes `force: true`. dryRun still runs the check
    // so callers see the report in their plan response.
    const bondedSongTracks = songTracks.filter(
        (t): t is typeof t & { fileId: string } => !!t.fileId,
    )
    const healthRows = await Promise.all(
        bondedSongTracks.map(async (t) => {
            const health = await getChartHealth(t.fileId, t.mimeType)
            return {
                trackId: t.id ?? "",
                title: t.title ?? "",
                fileId: t.fileId,
                health,
            }
        }),
    )
    const unhealthy = healthRows
        .filter(
            (
                r,
            ): r is typeof r & {
                health: {
                    status: "missing" | "unreachable" | "shortcut_unresolved"
                }
            } =>
                r.health.status === "missing" ||
                r.health.status === "unreachable" ||
                r.health.status === "shortcut_unresolved",
        )
        .map((r) => ({
            trackId: r.trackId,
            title: r.title,
            fileId: r.fileId,
            status: r.health.status,
            reason:
                r.health.status === "missing"
                    ? r.health.reason
                    : r.health.status === "shortcut_unresolved"
                      ? r.health.reason
                      : r.health.error,
        }))
    const chartHealth = {
        bondedCount: bondedSongTracks.length,
        okCount: healthRows.filter((r) => r.health.status === "ok").length,
        missingCount: unhealthy.filter((u) => u.status === "missing").length,
        unreachableCount: unhealthy.filter((u) => u.status === "unreachable")
            .length,
        needsSyncCount: healthRows.filter(
            (r) => r.health.status === "needs_storage_sync",
        ).length,
        shortcutUnresolvedCount: unhealthy.filter(
            (u) => u.status === "shortcut_unresolved",
        ).length,
        unhealthy,
    }
    // F-05 (2026-05-16 bugstomp): dryRun NEVER refuses on the chart-health
    // gate. dryRun's purpose is to surface the report so the operator can
    // see what's broken BEFORE deciding whether to force-publish. Pre-fix,
    // the operator had to pass `force: true` just to see the preview —
    // they had to opt into "I'm okay shipping anyway" to learn whether they
    // were okay shipping anyway. The refuse-gate now fires only on a real
    // publish; dryRun always returns the report below, with chartHealth
    // populated.
    if (unhealthy.length > 0 && !args.force && !args.dryRun) {
        const list = unhealthy
            .slice(0, 5)
            .map((u) => `  - "${u.title}" (${u.fileId}): ${u.status}`)
            .join("\n")
        const more =
            unhealthy.length > 5
                ? `\n  ...and ${unhealthy.length - 5} more`
                : ""
        return richError(
            "publish_refused_unhealthy_charts",
            `Publish refused: ${unhealthy.length} bonded chart(s) won't render for the band:\n${list}${more}`,
            {
                setlistId: args.setlistId,
                unhealthyCount: unhealthy.length,
                chartHealth,
            },
            "Re-bond or remove these rows, or pass force: true to publish anyway (the band will see 404s on those charts).",
        )
    }

    // REG-003 (cycle-2): distinguish `recipients` UNDEFINED (auto-derive
    // from the audience preset) from `recipients: []` (literal empty —
    // operator-explicit "send to nobody"). Pre-cycle-2 we coerced both
    // through `args.recipients && length > 0`, which made the literal-
    // empty case silently fall back to the band default. Per Daniel's
    // 2026-05-17T22:55Z ratification: literal-empty → recipientCount:0,
    // no send (treated as success below); all-invalid-uid (every uid
    // resolves to no user doc AND no email override) → rich-envelope
    // refusal so the operator notices the typo instead of silently
    // sending to nobody.
    let recipients: ResolvedRecipient[]
    const dropped: DroppedRecipient[] = []
    if (args.recipients === undefined) {
        // v11.4-01 (D8 item 1 / tenancy invariant 3 = the v11.2 BUG-9 blast
        // class): a REAL publish must NEVER fan out to an implicitly-derived
        // generic roster. Refuse and point the caller at preview_notify_band,
        // which (via dryRun) still surfaces the default org-scoped candidate
        // audience for review. dryRun itself stays observable — it falls
        // through to resolveDefaultRecipients below so the candidate set is
        // returned WITHOUT sending ([[feedback_dryrun_is_observability]]).
        // Net: undefined + !dryRun → refuse (AC-1); undefined + dryRun →
        // auto-derive candidates (AC-2); explicit recipients[] unchanged (AC-3).
        if (!args.dryRun) {
            return richError(
                "recipients_required",
                "Explicit recipient selection is required — a notification never fans out to a generic roster (D8 item 1). Call preview_notify_band (or notify_band with dryRun:true) to review the default org-scoped audience, then re-call notify_band with an explicit recipients[].",
                {
                    errorCode: 400,
                    setlistId: args.setlistId,
                },
                "Run preview_notify_band to see the default org-scoped audience, then pass that set (or a subset) as recipients[] on the real send.",
            )
        }
        recipients = await resolveDefaultRecipients(
            db,
            callerUid,
            args.audience ?? "band",
            setlistOrg,
        )
    } else if (args.recipients.length === 0) {
        // Operator-explicit "no recipients" — honor it; don't auto-derive.
        recipients = []
    } else {
        // Explicit recipients[] — resolve, then guard against the
        // all-invalid case. An entry counts as VALID if it has a real
        // email OR its uid resolves to a known user doc.
        const validInputs = args.recipients.filter((r) => {
            if (r.uid === callerUid) return false // publisher filtered anyway
            if (typeof r.email === "string" && r.email.trim()) return true
            return typeof r.uid === "string" && r.uid.trim().length > 0
        })
        if (validInputs.length === 0 && args.recipients.length > 0) {
            return richError(
                "no_valid_recipients",
                "Every supplied recipient was either the publisher or had neither a uid nor an email — nothing to send.",
                {
                    setlistId: args.setlistId,
                    suppliedCount: args.recipients.length,
                },
                "Pass uid (a user account) or email per entry, or omit `recipients` to auto-derive from the band audience.",
            )
        }
        recipients = await resolveOverrideRecipients(
            db,
            callerUid,
            args.recipients,
            setlistOrg,
            dropped,
        )
        // Cycle-7 Lane 1 — defense-in-depth on the override path: drop any
        // resolved recipient whose uid matches `isTestUid`. The Gate-1 +
        // Gate-2 short-circuits above already block the load-bearing
        // audience-leak shapes; this filter ensures that even if a future
        // refactor moves either gate, an explicit `recipients:[<test-uid>]`
        // override can never fan a real notification to a test bearer.
        // Email-only entries (no uid) pass through unfiltered — operator
        // is explicit and accepts responsibility for non-band recipients.
        for (const r of recipients) {
            if (r.uid && isTestUid(r.uid)) dropped.push({ uid: r.uid, name: r.name, reason: "test_account" })
        }
        recipients = recipients.filter((r) => !isTestUid(r.uid))
        // Post-resolve validity guard: an entry is dispatchable if it has
        // either a Firestore-resolved user doc (uid-bearing entry that hit
        // userDataByUid) OR an explicit email. If none of the resolved
        // recipients qualify, refuse rather than silently send-to-noone.
        const dispatchable = recipients.filter((r) => {
            if (typeof r.email === "string" && r.email.trim()) return true
            return typeof r.uid === "string" && r.uid.trim().length > 0
        })
        if (dispatchable.length === 0) {
            return richError(
                "no_valid_recipients",
                "None of the supplied recipients resolved to a deliverable target (no email, and no uid that exists as a user doc).",
                {
                    setlistId: args.setlistId,
                    suppliedCount: args.recipients.length,
                    resolvedCount: recipients.length,
                },
                "Verify the uids via list_users (or omit `recipients` to auto-derive from the band audience).",
            )
        }
    }

    const snapshot = songTracks.map((t) => ({
        title: t.title ?? "",
        key: t.key ?? "",
        fileId: t.fileId ?? "",
    }))

    const setlistName =
        (typeof setlist.name === "string" && setlist.name) || args.setlistId
    const wasNotifiedBefore = !!setlist.lastNotifiedAt

    // version-echo: the version we have in `setlist` (read at line 281)
    // is correct for dryRun (unchanged) and the pre-commit baseline for
    // a real publish. Real publish overrides this below with the
    // post-bump value so callers chain `lastSeenVersion` correctly.
    const preCommitVersion = readVersion(setlist)
    const result: PublishSetlistResult = {
        ok: true,
        setlistId: args.setlistId,
        setlistName,
        wasNotifiedBefore: wasNotifiedBefore,
        dryRun: !!args.dryRun,
        recipientCount: recipients.length,
        recipients: recipients.map((r) => ({
            uid: r.uid,
            name: r.name,
            email: r.email,
            smsEligible: !!(r.smsOptIn && r.phone),
        })),
        delivery: {
            inApp: { sent: 0, failed: 0 },
            push: { sent: 0, failed: 0 },
            email: { sent: 0, failed: 0 },
            sms: { sent: 0, failed: 0, skippedRenotify: wasNotifiedBefore },
        },
        snapshot,
        version: preCommitVersion,
        chartHealth,
        ...(receiptId && !args.dryRun
            ? { receiptId, replayed: false }
            : {}),
    }

    if (previewOnly) {
        // Everything the real send checks has passed. Say what it would send,
        // and stop: nothing below this line runs for a preview.
        const { label: eventDateStr } = eventDateOf(setlist)
        const wording = emailWording(args, setlist)
        const uidCount = recipients.filter((r) => r.uid).length
        const emailCount = recipients.filter((r) => r.email).length
        const smsCount = wasNotifiedBefore ? 0 : recipients.filter((r) => r.smsOptIn && r.phone).length
        const message = inAppMessage(args.setlistId, setlistName)
        const { receiptId: _r, replayed: _p, ...plain } = result
        return {
            ...plain,
            dryRun: true,
            dropped: dropped.map((d) => ({ ...d, why: DROP_REASON_TEXT[d.reason] })),
            deliveryDigest: deliveryDigest(setlistOrg, wasNotifiedBefore, recipients),
            outgoing: {
                inApp: uidCount > 0 ? message : null,
                push: uidCount > 0 ? message : null,
                email:
                    emailCount > 0
                        ? {
                              recipientCount: emailCount,
                              subject: wording.subject ?? null,
                              note: wording.note ?? null,
                              songs: songTracks.map((t) => t.title ?? ""),
                              eventDate: eventDateStr,
                          }
                        : null,
                sms:
                    smsCount > 0
                        ? { recipientCount: smsCount, text: smsText(setlistOrg, args.setlistId, setlistName, eventDateStr) }
                        : null,
            },
        }
    }

    if (
        opts.expectDeliveryDigest !== undefined &&
        deliveryDigest(setlistOrg, wasNotifiedBefore, recipients) !== opts.expectDeliveryDigest
    ) {
        return recipientsChangedError(args.setlistId)
    }

    if (args.dryRun) {
        logger.info("[mcp] notify_band dry-run", {
            setlistId: args.setlistId,
            recipientCount: recipients.length,
            wasNotifiedBefore,
        })
        return result
    }

    // ── Commit phase ────────────────────────────────────────────────────
    // W-04: bump version + stamp lastModifiedAt so wait_for_setlist_change
    // observers wake on a publish, and so a subsequent edit can pass the
    // post-publish version as its `lastSeenVersion`.
    if (receiptRef && idempotencyKey && inputHash) {
        const claim = await maintainSetlist<
            | { kind: "claimed"; version: number; wasNotifiedBefore: boolean }
            | { kind: "replay"; result: PublishSetlistResult }
            | { kind: "conflict" }
            | { kind: "in_progress" }
            | { kind: "stale"; envelope: StaleVersionEnvelope }
        >(db, org, args.setlistId, async (tx, m) => {
            const [liveReceiptSnap, liveSetlistSnap] = await Promise.all([
                tx.get(receiptRef),
                tx.get(setlistRef),
            ])
            if (liveReceiptSnap.exists) {
                const prior = liveReceiptSnap.data() as StoredWriteReceipt<PublishSetlistResult>
                if (prior.inputHash !== inputHash) return { kind: "conflict" }
                if (prior.state === "complete" && prior.result) {
                    return {
                        kind: "replay",
                        result: { ...prior.result, receiptId, replayed: true },
                    }
                }
                return { kind: "in_progress" }
            }
            if (!liveSetlistSnap.exists) throw new Error(`Setlist '${args.setlistId}' no longer exists.`)
            const liveSetlist = liveSetlistSnap.data() as Record<string, unknown>
            const liveVersion = readVersion(liveSetlist)
            // Chart health, recipients, and the published snapshot were all
            // derived from preCommitVersion. If an editor wins the race while
            // those checks run, do not publish that stale view or overwrite
            // the editor's newer lastNotifiedSnapshot metadata.
            if (liveVersion !== preCommitVersion) {
                return {
                    kind: "stale",
                    envelope: staleVersionEnvelope({
                        resource: "setlist",
                        currentVersion: liveVersion,
                        lastSeenVersion: preCommitVersion,
                        lastModifiedBy: liveSetlist.lastModifiedBy as string | undefined,
                        lastModifiedAt: readLastModifiedAt(liveSetlist),
                    }),
                }
            }
            const liveWasNotified = !!liveSetlist.lastNotifiedAt
            const version = liveVersion + 1
            // version, updatedAt and lastModifiedAt/By are stamped by the writer.
            m.updateSetlist({
                lastNotifiedSnapshot: snapshot,
                lastNotifiedAt: FieldValue.serverTimestamp(),
            })
            tx.create(receiptRef, {
                tool: "notify_band",
                uid: callerUid,
                orgId: org,
                idempotencyKey,
                inputHash,
                state: "in_progress",
                createdAt: FieldValue.serverTimestamp(),
            } satisfies StoredWriteReceipt<PublishSetlistResult>)
            return { kind: "claimed", version, wasNotifiedBefore: liveWasNotified }
        }, { actor: callerUid })
        if (claim.kind === "conflict") {
            return richError(
                "idempotency_key_reused",
                "This idempotencyKey was already used for a different notify_band payload.",
                { idempotencyKey, receiptId },
                "Use the original payload to retrieve its receipt, or mint a new key for a deliberate re-publish.",
            )
        }
        if (claim.kind === "in_progress") {
            return richError(
                "operation_in_progress",
                "A publish with this idempotencyKey is already in progress.",
                { idempotencyKey, receiptId, setlistId: args.setlistId },
                "Retry with the same key after the original publish finishes; do not mint a new key unless you intend another fan-out.",
            )
        }
        if (claim.kind === "stale") return claim.envelope
        if (claim.kind === "replay") return claim.result
        result.version = claim.version
        result.wasNotifiedBefore = claim.wasNotifiedBefore
        result.delivery.sms.skippedRenotify = claim.wasNotifiedBefore
    } else {
        const commit = await maintainSetlist<
            | { kind: "committed"; version: number; wasNotifiedBefore: boolean }
            | { kind: "stale"; envelope: StaleVersionEnvelope }
        >(db, org, args.setlistId, async (tx, m) => {
            const liveSnap = await tx.get(setlistRef)
            if (!liveSnap.exists) {
                throw new Error(`Setlist '${args.setlistId}' no longer exists.`)
            }
            const liveSetlist = liveSnap.data() as Record<string, unknown>
            const liveVersion = readVersion(liveSetlist)
            if (liveVersion !== preCommitVersion) {
                return {
                    kind: "stale",
                    envelope: staleVersionEnvelope({
                        resource: "setlist",
                        currentVersion: liveVersion,
                        lastSeenVersion: preCommitVersion,
                        lastModifiedBy: liveSetlist.lastModifiedBy as string | undefined,
                        lastModifiedAt: readLastModifiedAt(liveSetlist),
                    }),
                }
            }
            const liveWasNotified = !!liveSetlist.lastNotifiedAt
            // version, updatedAt and lastModifiedAt/By are stamped by the writer.
            m.updateSetlist({
                lastNotifiedSnapshot: snapshot,
                lastNotifiedAt: FieldValue.serverTimestamp(),
            })
            return {
                kind: "committed",
                version: liveVersion + 1,
                wasNotifiedBefore: liveWasNotified,
            }
        }, { actor: callerUid })
        if (commit.kind === "stale") return commit.envelope
        result.version = commit.version
        result.wasNotifiedBefore = commit.wasNotifiedBefore
        result.delivery.sms.skippedRenotify = commit.wasNotifiedBefore
    }

    // No today.json emit here. It used to sit on this path because the reader
    // and the overlays "keyed off publish" — but publish never fired, which is
    // how today.json came to be a cron artifact in practice and then in name
    // (R2-f, then R-0919-audit-3). /api/cron/emit-today owns the file now,
    // runs every 15 minutes and checks its own work; a second writer on a
    // user action was only a way for the two to disagree.

    // Song-usage record — fire-and-forget; never fail publish on its account.
    const { date: eventDate, label: eventDateStr } = eventDateOf(setlist)
    // recordSongUsage's track contract requires `title` to be a defined string;
    // our raw tracks come back as `title?: string` from Firestore. Normalize
    // before handing off so the type narrows without an `as` cast.
    const usageTracks = tracks.map((t) => ({
        fileId: t.fileId,
        title: t.title ?? "",
        key: t.key,
        type: t.type,
    }))
    void recordSongUsage(args.setlistId, setlistName, eventDate, usageTracks, setlistOrg).catch(
        (err) => logger.warn("[mcp notify_band] song-usage record failed", err),
    )

    // In-app notifications + FCM push to uid-bearing recipients.
    const uidRecipients = recipients.filter((r) => r.uid)
    if (uidRecipients.length > 0) {
        const BATCH = 50
        for (let i = 0; i < uidRecipients.length; i += BATCH) {
            const chunk = uidRecipients.slice(i, i + BATCH)
            const batch = db.batch()
            for (const r of chunk) {
                const ref = db
                    .collection("users")
                    .doc(r.uid!)
                    .collection("notifications")
                    .doc()
                batch.set(ref, {
                    type: "setlist_published",
                    ...inAppMessage(args.setlistId, setlistName),
                    entityId: args.setlistId,
                    read: false,
                    createdAt: FieldValue.serverTimestamp(),
                })
            }
            try {
                await batch.commit()
                result.delivery.inApp.sent += chunk.length
            } catch (err) {
                logger.warn("[mcp notify_band] in-app batch failed", err)
                result.delivery.inApp.failed += chunk.length
            }
        }

        try {
            const pushResult = await sendPushToUsers(
                uidRecipients.map((r) => r.uid!),
                inAppMessage(args.setlistId, setlistName),
            )
            result.delivery.push.sent = pushResult?.sent ?? 0
            result.delivery.push.failed = pushResult?.failed ?? 0
        } catch (err) {
            logger.warn("[mcp notify_band] FCM push failed", err)
            result.delivery.push.failed = uidRecipients.length
        }
    }

    // Email — every recipient with an email gets the standard setlist email.
    const emailTargets = recipients
        .filter((r) => r.email)
        .map((r) => ({ email: r.email!, displayName: r.name }))
    if (emailTargets.length > 0) {
        const origin =
            process.env.NEXT_PUBLIC_BASE_URL || "https://centralreform.live"
        // Best-effort publisher name; same fallback chain as the HTTP route.
        // MCP bearer tokens don't carry an email claim, so we read it off the
        // user doc when needed.
        let publisherName = "A band member"
        try {
            const publisherDoc = await db
                .collection("users")
                .doc(callerUid)
                .get()
            const d = publisherDoc.exists ? publisherDoc.data() : undefined
            const callerEmail = typeof d?.email === "string" ? d.email : undefined
            publisherName =
                (typeof d?.displayName === "string" && d.displayName) ||
                callerEmail?.split("@")[0] ||
                publisherName
        } catch {
            // ignore — fall back to default
        }
        const songNames = songTracks.map((t) => t.title ?? "")
        const { note: combinedNote, subject: trimmedSubject } = emailWording(args, setlist)
        try {
            const emailResult = await emailAllMembers(
                emailTargets,
                args.setlistId,
                setlistName,
                eventDateStr,
                publisherName,
                songNames,
                origin,
                combinedNote,
                trimmedSubject,
                // v11.4-02 (D8 item 4): brand the email by the publishing
                // tenant (the setlist's org), not a hardcoded CRC default.
                setlistOrg,
            )
            result.delivery.email.sent = emailResult.sent
            result.delivery.email.failed = emailResult.failed
        } catch (err) {
            logger.warn("[mcp notify_band] email send failed", err)
            result.delivery.email.failed = emailTargets.length
        }
    }

    // SMS — first-publish only, opt-in users only, matches HTTP route policy.
    if (!result.wasNotifiedBefore) {
        for (const r of recipients) {
            if (!r.smsOptIn || !r.phone) continue
            try {
                await sendSMS(
                    r.phone,
                    smsText(setlistOrg, args.setlistId, setlistName, eventDateStr),
                )
                result.delivery.sms.sent++
            } catch (err) {
                logger.warn("[mcp notify_band] SMS failed", { uid: r.uid, err })
                result.delivery.sms.failed++
            }
        }
    }

    // History audit — fire-and-forget; never fail publish on this.
    void setlistRef
        .collection("history")
        .doc()
        .set({
            action: "published",
            userId: callerUid,
            userName: "mcp",
            timestamp: FieldValue.serverTimestamp(),
            details: {
                wasNotifiedBefore: wasNotifiedBefore,
                source: "mcp",
                recipientCount: recipients.length,
                recipientNames: recipients.map((r) => r.name),
            },
        })
        .catch((err) => logger.warn("[mcp notify_band] audit log failed", err))

    if (receiptRef) {
        // Strip undefined optional recipient fields before persisting; the
        // public response retains its existing shape.
        const storedResult = JSON.parse(
            JSON.stringify(result),
        ) as PublishSetlistResult
        await receiptRef.update({
            state: "complete",
            result: storedResult,
            completedAt: FieldValue.serverTimestamp(),
        })
    }

    logger.info("[mcp] setlist published", {
        setlistId: args.setlistId,
        wasNotifiedBefore,
        recipientCount: recipients.length,
        emailed: result.delivery.email.sent,
    })

    return result
}
