import type { Logger } from "./logger"
import type { Prepared } from "./updater"
import { ITEM_ID_RE } from "./util/safe"
import { DAY } from "./util/time"
import { DELIVER_ONCE, DISRUPTIVE_ACTIONS, RECORDER_ACTIONS, type RecorderAckStatus, type RecorderAction, type RecorderActionName, type SelfCheckResult } from "./wire"

/**
 * Admin actions from the config poll. A CLOSED list: the action word picks one
 * of the functions below; no action runs a command or takes a path or an
 * argument from the server. Each id is handled once, ever (ids are kept on
 * disk across restarts). Disruptive actions are refused while recording and
 * in the 30 minutes before a scheduled recording. reboot, restart_agent and
 * update_agent are acked `started` BEFORE the disruptive step and
 * `done`/`failed` after the agent comes back. After asking Windows to reboot
 * the agent stays up (and starts nothing) until Windows takes it down; the
 * next start decides done/failed from the saved marker and the boot time.
 */

/** A reboot that has not happened this long after it was asked for is reported failed. */
export const REBOOT_GRACE_MS = 15 * 60_000
/** The boot time must move by more than this to count as a restart (clock jitter). */
const BOOT_TIME_SLACK_MS = 60_000

export type DisruptiveOnce = "reboot" | "restart_agent" | "update_agent"

export interface PendingFinish {
    id: string
    action: DisruptiveOnce
    at: number
    fromVersion: string
    bootTime: number
}

export type AckOutcome = "ok" | "retry" | "refused"

/** Why a `reprocess` was not taken: a fixed code, sent as the ack's whole message (never free text). */
export const REPROCESS_REFUSALS = ["not_this_recorder", "recording_in_progress", "local_files_gone", "not_processable", "processing_off", "processing_busy"] as const
export type ReprocessRefusal = (typeof REPROCESS_REFUSALS)[number]

export interface ActionContext {
    now(): number
    /** Our clock plus the measured offset to the server's: judges item expiry. */
    serverNow(): number
    log: Logger
    version: string
    /** Why disruptive actions are refused now (recording, or a recording within 30 minutes), or null. */
    busy(): string | null
    tenants(): readonly string[]
    /** Already handled (or being handled) ids. */
    isHandled(id: string): boolean
    /** Remember the id on disk before anything else happens. */
    markHandled(id: string): void
    /** "ok" accepted; "retry" no answer (try later); "refused" the app said no (409/404). */
    ack(id: string, status: RecorderAckStatus, message: string): Promise<AckOutcome>
    selfCheck(): Promise<SelfCheckResult>
    restartAudio(): Promise<void>
    retryUploads(): number
    /** Queue a recording this box made for `tenant` to be processed again, or say why not. */
    reprocess(tenant: string, serviceRecordingId: unknown): "queued" | ReprocessRefusal
    prepareUpdate(): Promise<Prepared>
    installUpdate(p: { version: string; bytes: Buffer }): void
    addPendingFinish(p: PendingFinish): void
    removePendingFinish(id: string): void
    bootTime(): number
    reboot(): Promise<void>
    /** After asking for a reboot: stay up, start nothing new. */
    markRebooting(): void
    exitForRestart(): void
}

const isKnownAction = (a: unknown): a is RecorderActionName => typeof a === "string" && (RECORDER_ACTIONS as readonly string[]).includes(a)

/** Handles one delivered action. Returns what it did, for tests and logs. */
export async function handleAction(a: RecorderAction, ctx: ActionContext): Promise<string> {
    if (typeof a.id !== "string" || !ITEM_ID_RE.test(a.id)) return "ignored: bad id"
    if (ctx.isHandled(a.id)) return "ignored: already handled"
    ctx.markHandled(a.id)
    if (!(a.expiresAt > ctx.serverNow())) {
        await ctx.ack(a.id, "failed", "The action expired before the recorder could act on it.")
        return "failed: expired"
    }
    if (!ctx.tenants().includes(a.tenant)) {
        await ctx.ack(a.id, "failed", "This recorder does not serve that organization.")
        return "failed: tenant"
    }
    if (!isKnownAction(a.action)) {
        await ctx.ack(a.id, "failed", "Unknown action.")
        return "failed: unknown action"
    }
    const name = a.action
    ctx.log.machine(`action ${name} (${a.id}) received`)
    const busy = DISRUPTIVE_ACTIONS.has(name) ? ctx.busy() : null
    if (busy) {
        await ctx.ack(a.id, "refused", `Refused: ${busy}.`)
        ctx.log.machine(`action ${name} (${a.id}) refused: ${busy}`)
        return "refused: busy"
    }

    switch (name) {
        case "self_check": {
            const r = await ctx.selfCheck()
            const bad = r.items.filter((i) => !i.ok).map((i) => i.name)
            await ctx.ack(a.id, "done", r.ok ? "Self-check passed." : `Self-check found problems: ${bad.join(", ")}.`)
            return "done"
        }
        case "retry_uploads": {
            const n = ctx.retryUploads()
            await ctx.ack(a.id, "done", `${n} upload(s) will be tried again now (stems still wait for the night window).`)
            return "done"
        }
        case "reprocess": {
            const r = ctx.reprocess(a.tenant, a.serviceRecordingId)
            if (r !== "queued") {
                await ctx.ack(a.id, "failed", r)
                ctx.log.machine(`action reprocess (${a.id}) refused: ${r}`)
                return `failed: ${r}`
            }
            await ctx.ack(a.id, "done", "Queued to process again; the manifest is sent again when it finishes.")
            return "done"
        }
        case "restart_audio": {
            if ((await ctx.ack(a.id, "started", "Restarting the audio half.")) !== "ok") return "failed: could not ack"
            try {
                await ctx.restartAudio()
                await ctx.ack(a.id, "done", "Reaper restarted.")
                return "done"
            } catch (err) {
                await ctx.ack(a.id, "failed", `Restart failed: ${(err as Error).message}`)
                return "failed"
            }
        }
        case "restart_agent":
        case "reboot":
            return disruptiveOnce(name, a, ctx, async () => {
                if (name === "reboot") {
                    // Windows takes the process down; exiting ourselves would restart us on the same boot.
                    await ctx.reboot()
                    ctx.markRebooting()
                } else ctx.exitForRestart()
            })
        case "update_agent": {
            const p = await ctx.prepareUpdate()
            if (p.kind === "none") {
                await ctx.ack(a.id, "done", `Already on the newest version (${p.current}).`)
                return "done: none newer"
            }
            if (p.kind === "error") {
                await ctx.ack(a.id, "failed", p.message)
                return "failed: prepare"
            }
            return disruptiveOnce(name, a, ctx, async () => {
                ctx.installUpdate(p)
                ctx.log.machine(`installed ${p.version}; restarting`)
                ctx.exitForRestart()
            })
        }
    }
}

async function disruptiveOnce(name: DisruptiveOnce, a: RecorderAction, ctx: ActionContext, step: () => Promise<void>): Promise<string> {
    if (!DELIVER_ONCE.has(name)) throw new Error("not a once-only action")
    // Remember it first, so the agent that comes back reports on it and never runs it again.
    ctx.addPendingFinish({ id: a.id, action: name, at: ctx.now(), fromVersion: ctx.version, bootTime: ctx.bootTime() })
    if ((await ctx.ack(a.id, "started", `${name} starting.`)) !== "ok") {
        ctx.removePendingFinish(a.id)
        ctx.log.machine(`action ${name} (${a.id}) not run: the app did not take the "started" ack`)
        return "failed: could not ack"
    }
    try {
        await step()
        return "started"
    } catch (err) {
        ctx.removePendingFinish(a.id)
        await ctx.ack(a.id, "failed", `${name} failed: ${(err as Error).message}`)
        return "failed"
    }
}

/**
 * On startup: report on once-only actions the previous run began. Returns the
 * ones still to report (the ack did not get through).
 */
export async function finishPending(pending: readonly PendingFinish[], ctx: Pick<ActionContext, "ack" | "version" | "bootTime" | "now" | "log">): Promise<PendingFinish[]> {
    const left: PendingFinish[] = []
    for (const p of pending) {
        if (ctx.now() - p.at > DAY) continue // the app has long since given up on it
        let status: "done" | "failed" = "done"
        let message = ""
        if (p.action === "restart_agent") message = "Agent restarted."
        else if (p.action === "reboot") {
            const rebooted = ctx.bootTime() > p.bootTime + BOOT_TIME_SLACK_MS
            if (!rebooted && ctx.now() - p.at < REBOOT_GRACE_MS) {
                left.push(p) // the same boot: Windows has not restarted yet; decide on a later start
                continue
            }
            status = rebooted ? "done" : "failed"
            message = rebooted ? "Machine restarted." : "The machine did not restart."
        } else {
            const moved = ctx.version !== p.fromVersion
            status = moved ? "done" : "failed"
            message = moved ? `Updated ${p.fromVersion} → ${ctx.version}.` : `Still on ${ctx.version}; the update did not take.`
        }
        const out = await ctx.ack(p.id, status, message)
        ctx.log.machine(`action ${p.action} (${p.id}) ${status}: ${message}`)
        if (out === "retry") left.push(p)
    }
    return left
}
