import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { richError, staleVersionEnvelope } from "@/lib/mcp/error-envelopes"
import {
    CONFIRM_SPENT_COLLECTION,
    ConfirmKeyUnavailableError,
    confirmArgsHash,
    mintConfirmToken,
    openConfirmToken,
    spendConfirmToken,
    type ConfirmBinding,
    type ConfirmPin,
    type ConfirmTool,
} from "@/lib/mcp/confirm-token"
import { logger } from "@/lib/logger"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"
import {
    publishSetlist,
    recipientsChangedError,
    replayNotifyBandReceipt,
    type PublishSetlistArgs,
} from "./setlist-publish"
import { deleteSetlist, previewDeleteSetlist, type DeleteSetlistArgs } from "./setlist-write"
import { deleteChart, type DeleteChartArgs } from "./library-upload"
import { deleteTemplate } from "./templates"
import { deleteContact } from "./contacts"

/**
 * The five confirmed MCP tools, each as ONE function the tool handler calls:
 * without `confirmToken` it previews (every check, nothing written or sent,
 * a sealed token returned); with one it opens the token against this call,
 * re-runs the preview and refuses if what it would do differs from what was
 * shown, spends the token, and runs the real action, which itself refuses
 * again if the state moved in between. See confirm-token.ts for the token.
 *
 * The server enforces the two calls and that the second matches the first.
 * It cannot verify that a person said yes in between; the tool descriptions
 * and agent guides tell the agent to wait for that. The underlying functions
 * (publishSetlist, deleteSetlist, ...) keep their behaviour for their other
 * callers; the two-step lives at the MCP surface, the only place an agent
 * reaches these actions.
 */

export interface ConfirmArgs {
    confirmToken?: string
}

/** What a preview call returns. `ok: true`, so it is never read as an error. */
export interface ConfirmationPreview {
    ok: true
    confirmationRequired: true
    done: false
    tool: ConfirmTool
    message: string
    preview: unknown
    confirmToken: string
    expiresAt: string
    next: string
}

function isRefusal(value: unknown): boolean {
    if (!value || typeof value !== "object") return false
    const v = value as Record<string, unknown>
    return v.ok === false || (v.ok === undefined && typeof v.error === "string")
}

export function freshPreviewHint(tool: ConfirmTool): string {
    return `Call ${tool} again WITHOUT confirmToken to get a fresh preview and a new token, show the preview to the person, and only after they say yes call again with that new token.`
}

function refusal(tool: ConfirmTool, code: string, message: string) {
    return richError(code, `${message} Nothing was done.`, { tool }, freshPreviewHint(tool))
}

/** What to check before asking again, when a token turns out to be spent already. */
const USED_CHECK: Record<ConfirmTool, string> = {
    notify_band:
        "First check whether the band was already told (get_setlist: lastNotifiedAt) and tell the person what you find; do NOT ask for a fresh preview to send again unless they want a second message. A retry is safe when the send carries an idempotencyKey: the same call then returns the original receipt.",
    delete_setlist: "Check whether the setlist is gone (get_setlist) before doing anything else.",
    delete_chart: "Check whether the chart is gone (get_chart_status or list_library) before doing anything else.",
    delete_template: "Check whether the template is gone (get_template) before doing anything else.",
    delete_contact: "Check whether the contact is gone (list_contacts) before doing anything else.",
    finalize_stage_plan: "Check the plan's revision and status (get_stage_plan) before doing anything else; do not finalize again unless the person wants a new revision.",
    enable_stage_emails: "Check the stage email setting (get_stage_plan or set_stage_recipients with dryRun) before doing anything else.",
    undo_usual_mix: "Check the usual mix (get_usual_mix) before doing anything else; do not undo again unless the person wants to go back one more version.",
}

function tokenUsed(tool: ConfirmTool) {
    return richError(
        "confirm_token_used",
        `This confirmToken was already used. The ${tool} action it confirmed may have run, been refused, or still be running. This call did nothing.`,
        { tool },
        USED_CHECK[tool],
    )
}

function keyUnavailable(tool: ConfirmTool) {
    return richError(
        "confirm_unavailable",
        `${tool} needs a confirmation the server cannot issue or check right now (its signing key is not configured). Nothing was done.`,
        { tool },
        "This is a server configuration problem; tell the person, and do not retry until it is fixed.",
    )
}

type PreviewOutcome = { preview: unknown; pin?: ConfirmPin } | { noop: unknown } | unknown

export interface ConfirmedSpec<R> {
    tool: ConfirmTool
    uid: string
    org: OrgId
    args: Record<string, unknown> & ConfirmArgs
    /** Argument keys the token is NOT bound to, beyond confirmToken. */
    omitFromBinding?: readonly string[]
    /**
     * Every check of the real call, writing and sending nothing, and no
     * rate-limit charge. Returns a refusal (passed through as is), `{ noop }`
     * when the real call would do nothing new (returned as is, no token), or
     * `{ preview, pin? }`; the pin is sealed into the token, compared again
     * before the token is spent, and handed to `execute`.
     */
    preview: () => Promise<PreviewOutcome>
    /** The refusal when the state behind the preview has moved (the pin no longer matches). */
    changed: (what: "version" | "digest", pinned: ConfirmPin, now: ConfirmPin) => unknown
    execute: (pin: ConfirmPin) => Promise<R>
    /**
     * The stored receipt of the one action this call already ran (never runs
     * another), for a token that is spent or has expired. null refuses.
     */
    replayReceipt?: () => Promise<unknown | null>
    describe: string
}

function isNoop(out: unknown): out is { noop: unknown } {
    return !!out && typeof out === "object" && "noop" in out
}

export async function confirmed<R>(spec: ConfirmedSpec<R>): Promise<unknown> {
    const { tool, uid, org, args } = spec
    const binding: ConfirmBinding = {
        uid,
        org,
        tool,
        argsHash: confirmArgsHash(args, spec.omitFromBinding ?? []),
    }
    const token = args.confirmToken

    if (token === undefined) {
        const out = await spec.preview()
        if (isRefusal(out)) return out
        if (isNoop(out)) return out.noop
        let minted
        try {
            minted = mintConfirmToken(binding, Date.now(), (out as { pin?: ConfirmPin }).pin ?? {})
        } catch (err) {
            if (err instanceof ConfirmKeyUnavailableError) return keyUnavailable(tool)
            throw err
        }
        const result: ConfirmationPreview = {
            ok: true,
            confirmationRequired: true,
            done: false,
            tool,
            message: `Nothing has happened yet: nothing was ${spec.describe}. This is a preview of exactly what would happen.`,
            preview: (out as { preview: unknown }).preview,
            confirmToken: minted.confirmToken,
            expiresAt: minted.expiresAt,
            next: `Show the person this preview and ask whether to go ahead. Only after they say yes, call ${tool} again with exactly the same arguments plus this confirmToken. It works once, for this call only, until ${minted.expiresAt}.`,
        }
        return result
    }

    let opened
    try {
        opened = openConfirmToken(token, binding)
    } catch (err) {
        if (err instanceof ConfirmKeyUnavailableError) return keyUnavailable(tool)
        throw err
    }
    if (!opened.ok) {
        if (opened.reason === "expired") {
            // A late transport retry of a send that completed gets its receipt,
            // not "expired" (only a completed receipt of this caller's own
            // send, for exactly these arguments; nothing is sent).
            const receipt = spec.replayReceipt ? await spec.replayReceipt() : null
            if (receipt) return receipt
            return refusal(tool, "confirm_token_expired", "This confirmToken has expired (a token lasts 10 minutes).")
        }
        if (opened.reason === "mismatch")
            return refusal(
                tool,
                "confirm_token_mismatch",
                `This confirmToken was issued for a different call: another person, organization or tool, or different arguments. Pass exactly the arguments the preview was made for.`,
            )
        return refusal(tool, "confirm_token_invalid", "This confirmToken is not a valid token for this server.")
    }

    initAdmin()
    const db = getFirestore()

    // A token already spent confirmed an action that has run or is running.
    // Say so first, before the state that action changed is re-read.
    if ((await db.collection(CONFIRM_SPENT_COLLECTION).doc(opened.id).get()).exists) {
        const receipt = spec.replayReceipt ? await spec.replayReceipt() : null
        return receipt ?? tokenUsed(tool)
    }

    // Before the token is spent: does the call still do what the preview
    // showed? A refusal or a moved state costs the person nothing but a
    // fresh preview; the token stays unspent.
    const again = await spec.preview()
    if (isRefusal(again)) return again
    if (isNoop(again)) {
        // notify_band: the idempotencyKey names a completed send; deletes:
        // nothing left to delete. Either way the confirmed call would do
        // nothing new, so it returns that and spends nothing.
        return again.noop
    }
    const nowPin = (again as { pin?: ConfirmPin }).pin ?? {}
    if (opened.pin.version !== nowPin.version) return spec.changed("version", opened.pin, nowPin)
    if (opened.pin.digest !== nowPin.digest) return spec.changed("digest", opened.pin, nowPin)

    const spent = await spendConfirmToken(db, opened, binding)
    if (spent === "already_spent") {
        const receipt = spec.replayReceipt ? await spec.replayReceipt() : null
        if (receipt) return receipt
        return tokenUsed(tool)
    }
    logger.info("[mcp confirm] confirmed action", { tool, org })
    return spec.execute(opened.pin)
}

/** The setlist moved between the preview and the confirmed call. */
function setlistChanged(pinned: ConfirmPin, now: ConfirmPin) {
    return staleVersionEnvelope({
        resource: "setlist",
        currentVersion: now.version ?? 0,
        lastSeenVersion: pinned.version ?? 0,
    })
}

function deleteChanged(tool: ConfirmTool, what: string) {
    return richError(
        "changed_since_preview",
        `${what} has changed since the preview. Nothing was deleted.`,
        { tool },
        freshPreviewHint(tool),
    )
}

/** The preview as shown to the person: the internal digest is sealed into the token, not displayed. */
export function shown(out: Record<string, unknown>, ...hidden: string[]): Record<string, unknown> {
    const copy: Record<string, unknown> = { ...out }
    for (const k of hidden) delete copy[k]
    return copy
}

// ── notify_band ─────────────────────────────────────────────────────────────

export type ConfirmedNotifyBandArgs = PublishSetlistArgs & ConfirmArgs

/**
 * notify_band. `dryRun: true` is unchanged observability (it may derive the
 * default audience and relaxes the send-only refusals); it never sends and
 * never spends a token. Otherwise: no token previews, a valid token sends.
 * The token is bound to every argument but confirmToken and dryRun, and pins
 * the setlist version and the resolved delivery set the preview showed.
 */
export async function confirmedNotifyBand(
    uid: string,
    args: ConfirmedNotifyBandArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<unknown> {
    const { confirmToken, ...rest } = args
    if (rest.dryRun) return publishSetlist(uid, rest, org)
    const sendArgs: PublishSetlistArgs = { ...rest }
    delete sendArgs.dryRun
    return confirmed({
        tool: "notify_band",
        uid,
        org,
        args: { ...sendArgs, confirmToken },
        omitFromBinding: ["dryRun"],
        describe: "sent to anyone and nothing was written",
        preview: async () => {
            const out = await publishSetlist(uid, sendArgs, org, { previewOnly: true })
            if (isRefusal(out)) return out
            const o = out as unknown as Record<string, unknown>
            if (o.alreadySent === true) {
                // This idempotencyKey names a send that already completed. Not a
                // preview: no token, and it says plainly what happened before.
                return {
                    noop: {
                        ok: true,
                        alreadySent: true,
                        confirmationRequired: false,
                        tool: "notify_band",
                        message:
                            "The band was already told with this idempotencyKey; nothing was sent now. This is the receipt of that earlier send. To send another message, use a new idempotencyKey.",
                        receiptId: o.receiptId,
                        receipt: o.receipt,
                    },
                }
            }
            return {
                preview: shown(o, "deliveryDigest"),
                pin: { version: o.version as number, digest: o.deliveryDigest as string },
            }
        },
        changed: (what, pinned, now) =>
            what === "digest" ? recipientsChangedError(sendArgs.setlistId) : setlistChanged(pinned, now),
        // Held to the setlist and the delivery set the person saw: if either
        // moved after the check above, the send refuses before anything goes out.
        execute: (pin) =>
            publishSetlist(
                uid,
                { ...sendArgs, lastSeenVersion: sendArgs.lastSeenVersion ?? pin.version },
                org,
                { expectDeliveryDigest: pin.digest },
            ),
        replayReceipt: () => replayNotifyBandReceipt(uid, sendArgs, org),
    })
}

// ── deletes ─────────────────────────────────────────────────────────────────

export async function confirmedDeleteSetlist(
    uid: string,
    args: DeleteSetlistArgs & ConfirmArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<unknown> {
    const { confirmToken, ...rest } = args
    return confirmed({
        tool: "delete_setlist",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "deleted",
        preview: async () => {
            const out = await previewDeleteSetlist(uid, rest, org)
            if (isRefusal(out)) return out
            return { preview: out, pin: { version: (out as { version: number }).version } }
        },
        changed: (_what, pinned, now) => setlistChanged(pinned, now),
        // Held to the setlist the person saw: edited since, it is refused.
        execute: (pin) => deleteSetlist(uid, { ...rest, lastSeenVersion: rest.lastSeenVersion ?? pin.version }, org),
    })
}

export async function confirmedDeleteChart(
    uid: string,
    args: DeleteChartArgs & ConfirmArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<unknown> {
    const { confirmToken, ...rest } = args
    return confirmed({
        tool: "delete_chart",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "deleted",
        preview: async () => {
            const out = await deleteChart(uid, rest, org, { preview: true })
            if (isRefusal(out)) return out
            const o = out as unknown as Record<string, unknown>
            return { preview: shown(o, "digest"), pin: { digest: o.digest as string } }
        },
        changed: () => deleteChanged("delete_chart", `Chart '${rest.fileId}'`),
        execute: (pin) => deleteChart(uid, rest, org, { expectDigest: pin.digest }),
    })
}

export async function confirmedDeleteTemplate(
    uid: string,
    args: { templateId: string } & ConfirmArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<unknown> {
    const { confirmToken, ...rest } = args
    return confirmed({
        tool: "delete_template",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "deleted",
        preview: async () => {
            const out = await deleteTemplate(uid, rest.templateId, org, { preview: true })
            if (isRefusal(out)) return out
            // Absent, or another tenant's: the idempotent {deleted:false} the
            // real call would return. Nothing to confirm.
            if ((out as { deleted?: unknown }).deleted === false) return { noop: out }
            const o = out as unknown as Record<string, unknown>
            return { preview: shown(o, "digest"), pin: { digest: o.digest as string } }
        },
        changed: () =>
            deleteChanged("delete_template", `Template '${rest.templateId}' (renamed, rows changed, or otherwise edited)`),
        execute: (pin) => deleteTemplate(uid, rest.templateId, org, { expectDigest: pin.digest }),
    })
}

export async function confirmedDeleteContact(
    uid: string,
    args: { id: string } & ConfirmArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<unknown> {
    const { confirmToken, ...rest } = args
    return confirmed({
        tool: "delete_contact",
        uid,
        org,
        args: { ...rest, confirmToken },
        describe: "deleted",
        preview: async () => {
            const out = await deleteContact(uid, rest, org, { preview: true })
            if (isRefusal(out)) return out
            const o = out as unknown as Record<string, unknown>
            return { preview: shown(o, "digest"), pin: { digest: o.digest as string } }
        },
        changed: () => deleteChanged("delete_contact", `Contact '${rest.id}'`),
        execute: (pin) => deleteContact(uid, rest, org, { expectDigest: pin.digest }),
    })
}
