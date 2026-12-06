import type { StageMapsSettings, StagePlan, StageRecipient, StageView } from "@/types/stage"

/**
 * Stage maps — the change-notice email. Slice A builds the report of exactly
 * what would be sent; slice C builds the sending. `sendStageEmails` is the one
 * seam: finalize_stage_plan calls it only when the tenant's `emailEnabled` is
 * on, and today it sends nothing.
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

export interface SendStageEmailsArgs {
    orgId: string
    plan: StagePlan
    emails: StageEmail[]
    /** The person who finalized; slice C makes them the Reply-To. */
    replyToUid: string
    settings: StageMapsSettings
}

/** Slice C sends these. Until then nothing goes out. */
export async function sendStageEmails(_args: SendStageEmailsArgs): Promise<{ sent: StageEmail[] }> {
    return { sent: [] }
}
