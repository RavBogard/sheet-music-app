import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { richError } from "@/lib/mcp/error-envelopes"
import {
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
import { publishSetlist, replayNotifyBandReceipt, type PublishSetlistArgs } from "./setlist-publish"
import { deleteSetlist, previewDeleteSetlist, type DeleteSetlistArgs } from "./setlist-write"
import { deleteChart, type DeleteChartArgs } from "./library-upload"
import { deleteTemplate } from "./templates"
import { deleteContact } from "./contacts"

/**
 * The five confirmed MCP tools, each as ONE function the tool handler calls:
 * without `confirmToken` it previews (every check, nothing written or sent,
 * a sealed token returned); with one it opens the token against this call,
 * spends it, and runs the real action. See confirm-token.ts for the token.
 *
 * The underlying functions (publishSetlist, deleteSetlist, ...) are unchanged
 * for their other callers; the yes is enforced here, at the MCP surface, which
 * is the only place these actions are reachable from an agent.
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

function freshPreviewHint(tool: ConfirmTool): string {
    return `Call ${tool} again WITHOUT confirmToken to get a fresh preview and a new token, show the preview to the person, and only after they say yes call again with that new token.`
}

function refusal(tool: ConfirmTool, code: string, message: string) {
    return richError(code, `${message} Nothing was done.`, { tool }, freshPreviewHint(tool))
}

function keyUnavailable(tool: ConfirmTool) {
    return richError(
        "confirm_unavailable",
        `${tool} needs a confirmation the server cannot issue or check right now (its signing key is not configured). Nothing was done.`,
        { tool },
        "This is a server configuration problem; tell the person, and do not retry until it is fixed.",
    )
}

interface ConfirmedSpec<R> {
    tool: ConfirmTool
    uid: string
    org: OrgId
    args: Record<string, unknown> & ConfirmArgs
    /** Argument keys the token is NOT bound to, beyond confirmToken. */
    omitFromBinding?: readonly string[]
    /**
     * Every check of the real call, writing and sending nothing. Returns a
     * refusal (passed through as is), `{ noop }` when the real call would do
     * nothing (returned as is, no token), or `{ preview, pin? }`; the pin is
     * sealed into the token and handed to `execute`.
     */
    preview: () => Promise<{ preview: unknown; pin?: ConfirmPin } | { noop: unknown } | unknown>
    execute: (pin: ConfirmPin) => Promise<R>
    /**
     * A token that was already spent: a chance to return the stored receipt of
     * the one action it ran (never to run another). null refuses.
     */
    replayWhenSpent?: () => Promise<unknown | null>
    describe: string
}

async function confirmed<R>(spec: ConfirmedSpec<R>): Promise<unknown> {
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
        if (out && typeof out === "object" && "noop" in out) return (out as { noop: unknown }).noop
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
        if (opened.reason === "expired")
            return refusal(tool, "confirm_token_expired", "This confirmToken has expired (a token lasts 10 minutes).")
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
    const spent = await spendConfirmToken(db, opened, binding)
    if (spent === "already_spent") {
        const replay = spec.replayWhenSpent ? await spec.replayWhenSpent() : null
        if (replay) return replay
        return refusal(tool, "confirm_token_used", "This confirmToken has already been used.")
    }
    logger.info("[mcp confirm] confirmed action", { tool, org })
    return spec.execute(opened.pin)
}

// ── notify_band ─────────────────────────────────────────────────────────────

export type ConfirmedNotifyBandArgs = PublishSetlistArgs & ConfirmArgs

/**
 * notify_band. `dryRun: true` is unchanged observability (it may derive the
 * default audience and relaxes the send-only refusals); it never sends and
 * never spends a token. Otherwise: no token previews, a valid token sends.
 * The token is bound to every argument but confirmToken and dryRun.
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
            return { preview: out, pin: { version: (out as { version: number }).version } }
        },
        // The send is held to the setlist the person saw: edited since the
        // preview, it is refused as stale_version and nothing goes out.
        execute: (pin) =>
            publishSetlist(uid, { ...sendArgs, lastSeenVersion: sendArgs.lastSeenVersion ?? pin.version }, org),
        replayWhenSpent: () => replayNotifyBandReceipt(uid, sendArgs, org),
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
            return isRefusal(out) ? out : { preview: out }
        },
        execute: () => deleteChart(uid, rest, org),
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
            return { preview: out }
        },
        execute: () => deleteTemplate(uid, rest.templateId, org),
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
            return isRefusal(out) ? out : { preview: out }
        },
        execute: () => deleteContact(uid, rest, org),
    })
}
