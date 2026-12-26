import { getAuth } from "firebase-admin/auth"
import type { OrgId } from "@/lib/org/types"
import { eventWord } from "@/lib/org/vocab"
import type { StagePlan, StagePlanSnapshot, StageRoom } from "@/types/stage"
import { planDiff } from "./derive"
import { composeStageEmails, sendStageEmails, type SendStageEmailsDeps, type StageEmail } from "./email"
import { buildPageView, shareUrlFor, tenantClock } from "./page-data"
import { readStageSettings } from "./settings"
import { renderStageSheetPdf, type PdfRenderFn } from "./sheet"
import { isRenderFailure } from "@/lib/chart-render/render-client"
import { formatStageDate } from "./view"
import * as store from "./store"
import { MIXER_ORG_ID } from "@/lib/org/features-client"
import { logger } from "@/lib/logger"
import type { WedgeReconcileReport } from "@/lib/monitor/wedge-grants-server"

/**
 * Stage maps — finalizing a plan and the change notice, shared by the MCP tool
 * (finalize_stage_plan, after its two-step confirm) and the plan page's Mark
 * final button (after its confirm dialog). Emails go only while the tenant's
 * `emailEnabled` is on; with it off the result says exactly who WOULD have
 * been emailed and nothing is sent.
 */

type DB = FirebaseFirestore.Firestore

export interface FinalizeContext {
    plan: StagePlan
    room: StageRoom | null
    setlistName: string
    serviceDate?: string
    revisionWouldBe: number
    changes: { facilities: string[]; sound: string[] }
    emails: StageEmail[]
    emailEnabled: boolean
}

export async function finalizeContext(db: DB, org: OrgId, setlistId: string): Promise<FinalizeContext | store.StoreError> {
    const plan = await store.getPlan(db, org, setlistId)
    if (!plan) return { ok: false, code: "not_found", resource: "plan", id: setlistId, message: `Setlist '${setlistId}' has no stage plan here.` }
    const [setlist, room, settings, clock] = await Promise.all([
        store.loadSetlistBrief(db, org, setlistId),
        store.getRoom(db, org, plan.roomId),
        readStageSettings(db, org),
        tenantClock(org),
    ])
    const prev: StagePlanSnapshot | undefined = plan.finalSnapshot
    const changes = {
        facilities: planDiff(prev, plan, "facilities", room ?? undefined),
        sound: planDiff(prev, plan, "sound", room ?? undefined),
    }
    const revisionWouldBe = (plan.revision ?? 0) + 1
    const serviceDate = formatStageDate(setlist?.eventDate ?? setlist?.date, clock.timeZone, false)
    const setlistName = setlist?.name ?? setlistId
    return {
        plan,
        room,
        setlistName,
        serviceDate,
        revisionWouldBe,
        changes,
        emails: composeStageEmails(settings.recipients, { setlistName, serviceDate, revision: revisionWouldBe, changes }),
        emailEnabled: settings.emailEnabled,
    }
}

export type FinalizeEmails =
    | { enabled: false; sent: []; wouldSend: StageEmail[] }
    | { enabled: true; sent: StageEmail[]; failed: Array<{ to: string; reason: string }>; wouldSend: StageEmail[] }

/**
 * Wedge control after a finalize (DESIGN-MONITORS.md 3.3): `not_linked` for any
 * tenant but CRC or a room without `consoleLinked` (nothing touched); `failed`
 * when the reconcile threw (the finalize still stands; the 15-minute wedge-sync
 * cron rebuilds the grants); otherwise the reconcile's report.
 */
export type FinalizeWedges =
    | { status: "not_linked" }
    | { status: "failed"; reason: string }
    | ({ status: "reconciled" } & WedgeReconcileReport)

export interface FinalizeOutcome {
    ok: true
    plan: StagePlan
    changes: { facilities: string[]; sound: string[] }
    emails: FinalizeEmails
    wedges: FinalizeWedges
}

export interface FinalizeDeps {
    /** Replaces the whole send (MCP tests). */
    send?: typeof sendStageEmails
    /** Passed to sendStageEmails (mailer, Reply-To lookup, PDF render). */
    mail?: SendStageEmailsDeps
    render?: PdfRenderFn
    /** Replaces the wedge reconcile (tests). */
    reconcileWedges?: (db: DB, now: number) => Promise<WedgeReconcileReport>
}

/**
 * Rebuild wedge grants and the desk plan after a finalize. CRC only, and only
 * for a console-linked room; never throws, so a failure here never fails the
 * finalize.
 */
export async function wedgesAfterFinalize(db: DB, org: OrgId, room: StageRoom | null, deps: Pick<FinalizeDeps, "reconcileWedges"> = {}): Promise<FinalizeWedges> {
    if (org !== MIXER_ORG_ID || room?.consoleLinked !== true) return { status: "not_linked" }
    try {
        const reconcile = deps.reconcileWedges ?? (await import("@/lib/monitor/wedge-grants-server")).reconcileWedgeGrants
        const report = await reconcile(db, Date.now())
        return { status: "reconciled", ...report }
    } catch (err) {
        logger.warn("[stage finalize] wedge grants not rebuilt (the finalize stands; wedge-sync will retry):", err)
        return { status: "failed", reason: err instanceof Error ? err.message : String(err) }
    }
}

async function finalizerEmail(uid: string): Promise<string | null> {
    try {
        return (await getAuth().getUser(uid)).email ?? null
    } catch {
        return null
    }
}

/**
 * Marks the plan final when its rev is still `expectRev`, then sends (or, with
 * emails off, reports) the notice. `ctx` is the context the caller previewed.
 */
export async function finalizeAndNotify(db: DB, org: OrgId, uid: string, setlistId: string, expectRev: number, ctx: FinalizeContext, deps: FinalizeDeps = {}): Promise<FinalizeOutcome | store.StoreError> {
    const out = await store.finalizePlan(db, org, uid, setlistId, { expectRev })
    if (!out.ok) return out
    const wedges = await wedgesAfterFinalize(db, org, ctx.room, deps)
    if (!ctx.emailEnabled) return { ok: true, plan: out.plan, changes: ctx.changes, emails: { enabled: false, sent: [], wouldSend: ctx.emails }, wedges }

    // The second lock: read the switch again at send time.
    const settings = await readStageSettings(db, org)
    const clock = await tenantClock(org)
    const shareUrl = shareUrlFor(out.plan.shareId, clock)
    const setlist = await store.loadSetlistBrief(db, org, setlistId)
    const view = ctx.room ? buildPageView(out.plan, ctx.room, setlist, clock) : null
    const renderPdf = async (v: "facilities" | "sound") => {
        if (!view) return null
        const r = await renderStageSheetPdf(view, [v], { shareUrl, eventWord: eventWord(org), render: deps.render })
        return isRenderFailure(r) ? null : r.bytes
    }
    const result = await (deps.send ?? sendStageEmails)(
        { orgId: org, plan: out.plan, emails: ctx.emails, replyToUid: uid, settings, shareUrl, setlistName: ctx.setlistName, serviceDate: ctx.serviceDate },
        { lookupEmail: finalizerEmail, renderPdf, ...deps.mail },
    )
    return {
        ok: true,
        plan: out.plan,
        changes: ctx.changes,
        emails: { enabled: true, sent: result.sent, failed: (result.failed ?? []).map((f) => ({ to: f.email.to.email, reason: f.reason })), wouldSend: ctx.emails },
        wedges,
    }
}
