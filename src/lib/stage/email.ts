import { Resend } from "resend"
import { logger } from "@/lib/logger"
import { orgString } from "@/lib/org/strings"
import { primeTenantConfig } from "@/lib/org/org-exists"
import type { OrgId } from "@/lib/org/types"
import type { StageMapsSettings, StagePlan, StageRecipient, StageView } from "@/types/stage"
import { esc } from "./render"

/**
 * Stage maps — the change-notice email. `composeStageEmails` builds exactly
 * what would be sent; `sendStageEmails` sends it, through Resend (the
 * provider the scheduling emails use), and only while the tenant's
 * `emailEnabled` is on. Each recipient gets their own view: facilities
 * recipients the room set-up, sound recipients the sound view. A re-final
 * leads with what changed. Reply-To is the person who finalized.
 */

export interface StageEmail {
    to: { name: string; email: string }
    view: Exclude<StageView, "full">
    subject: string
    /** planDiff lines for this reader's view (empty on a first finalize). */
    changes: string[]
}

export interface StageEmailPlanInput {
    setlistName: string
    serviceDate?: string
    revision: number
    changes: { facilities: string[]; sound: string[] }
}

export function stageEmailSubject(p: Pick<StageEmailPlanInput, "setlistName" | "serviceDate" | "revision">): string {
    return `Stage plan: ${[p.setlistName, p.serviceDate].filter(Boolean).join(", ")} (revision ${p.revision})`
}

/** One email per recipient, in the view they asked for. */
export function composeStageEmails(recipients: StageRecipient[], input: StageEmailPlanInput): StageEmail[] {
    return recipients.map((r) => ({
        to: { name: r.name, email: r.email },
        view: r.view,
        subject: stageEmailSubject(input),
        changes: input.changes[r.view],
    }))
}

// ── sending ─────────────────────────────────────────────────────────────────

export interface MailMessage {
    from: string
    to: string
    subject: string
    html: string
    replyTo?: string
    attachments?: Array<{ filename: string; content: Buffer }>
}

export type Mailer = (msg: MailMessage) => Promise<{ ok: true; id?: string } | { ok: false; reason: string }>

let resend: Resend | null = null

/** The app's mailer (Resend, as the scheduling emails). Null when no API key is configured. */
function resendMailer(): Mailer | null {
    const key = process.env.RESEND_API_KEY
    if (!key) return null
    if (!resend) resend = new Resend(key)
    const client = resend
    return async (msg) => {
        const { data, error } = await client.emails.send(msg)
        if (error) return { ok: false, reason: error.message || JSON.stringify(error) }
        return { ok: true, id: data?.id }
    }
}

export interface SendStageEmailsArgs {
    orgId: string
    plan: StagePlan
    emails: StageEmail[]
    /** The person who finalized; their address is the Reply-To. */
    replyToUid: string
    settings: StageMapsSettings
    /** The public map. */
    shareUrl?: string | null
    setlistName?: string
    serviceDate?: string
}

export interface SendStageEmailsDeps {
    mailer?: Mailer | null
    /** The finalizer's email address (the Reply-To). */
    lookupEmail?: (uid: string) => Promise<string | null>
    /** The sheet PDF for one view, attached when it renders; null leaves it out. */
    renderPdf?: (view: "facilities" | "sound") => Promise<Buffer | null>
}

export interface SendStageEmailsResult {
    sent: StageEmail[]
    failed?: Array<{ email: StageEmail; reason: string }>
}

const VIEW_NAME = { facilities: "room set-up", sound: "sound" } as const

export function stageEmailHtml(email: StageEmail, a: Pick<SendStageEmailsArgs, "plan" | "shareUrl" | "setlistName" | "serviceDate">, attached: boolean): string {
    const what = [a.setlistName, a.serviceDate].filter(Boolean).join(", ")
    const changes =
        a.plan.revision > 1 && email.changes.length
            ? `<p style="margin:0 0 6px 0;font-weight:700">What changed since the last revision</p><ul style="margin:0 0 16px 18px;padding:0">${email.changes.map((c) => `<li>${esc(c)}</li>`).join("")}</ul>`
            : ""
    const link = a.shareUrl ? `<p style="margin:0 0 12px 0"><a href="${esc(a.shareUrl)}">Open the live map</a> (always the latest version).</p>` : ""
    const sheet = attached ? `<p style="margin:0 0 12px 0">The ${VIEW_NAME[email.view]} sheet is attached.</p>` : ""
    return (
        `<!DOCTYPE html><html><body style="margin:0;padding:24px;font-family:Arial,sans-serif;color:#18202E;font-size:14px;line-height:1.5">` +
        changes +
        `<p style="margin:0 0 12px 0">The ${VIEW_NAME[email.view]} plan${what ? ` for ${esc(what)}` : ""} is final at revision ${a.plan.revision}.</p>` +
        link +
        sheet +
        `</body></html>`
    )
}

/**
 * Sends the stage emails. Refuses (sends nothing) unless `settings.emailEnabled`
 * is true: the caller checks too, this is the second lock. One failed address
 * never stops the others.
 */
export async function sendStageEmails(args: SendStageEmailsArgs, deps: SendStageEmailsDeps = {}): Promise<SendStageEmailsResult> {
    const out = { sent: [] as StageEmail[], failed: [] as Array<{ email: StageEmail; reason: string }> }
    if (args.settings.emailEnabled !== true || !args.emails.length) return out
    const mailer = deps.mailer === undefined ? resendMailer() : deps.mailer
    if (!mailer) {
        for (const email of args.emails) out.failed.push({ email, reason: "No mail provider is configured." })
        return out
    }
    const org = args.orgId as OrgId
    await primeTenantConfig(org)
    const from = `${orgString(org, "email.notificationFromName")} <${process.env.RESEND_FROM_EMAIL || "noreply@centralreform.live"}>`
    const replyTo = (await deps.lookupEmail?.(args.replyToUid).catch(() => null)) ?? undefined

    const pdfs = new Map<"facilities" | "sound", Buffer | null>()
    for (const view of new Set(args.emails.map((e) => e.view))) {
        pdfs.set(view, deps.renderPdf ? await deps.renderPdf(view).catch(() => null) : null)
    }
    for (const email of args.emails) {
        const pdf = pdfs.get(email.view) ?? null
        const filename = `stage-${email.view}-r${args.plan.revision}.pdf`
        try {
            const res = await mailer({
                from,
                to: email.to.email,
                subject: email.subject,
                html: stageEmailHtml(email, args, !!pdf),
                ...(replyTo ? { replyTo } : {}),
                ...(pdf ? { attachments: [{ filename, content: pdf }] } : {}),
            })
            if (res.ok) out.sent.push(email)
            else out.failed.push({ email, reason: res.reason })
        } catch (err) {
            out.failed.push({ email, reason: err instanceof Error ? err.message : String(err) })
        }
    }
    if (out.failed.length) logger.warn("[stage] some stage emails failed", { orgId: args.orgId, failed: out.failed.length })
    return out
}
