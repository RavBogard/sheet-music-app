import "server-only"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { forbiddenRoleEnvelope, richError } from "@/lib/mcp/error-envelopes"
import { logger } from "@/lib/logger"
import { readTenantRole } from "@/lib/org/access"
import { recordingReleaseFor, releaseRuleOnFor } from "@/lib/org/config-code"
import { hasFeature } from "@/lib/org/features"
import type { OrgId } from "@/lib/org/types"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"
import { releaseServiceRecording } from "@/lib/service-recordings/release"
import { SERVICE_RECORDINGS, recordingPrivateRef } from "@/lib/service-recordings/store"
import type { RecordingPrivateMedia, ServiceRecording } from "@/types/service-recording"

/**
 * release_processed_services (ops): the day the release rule is switched on
 * for a tenant, the services that reached `processed` while it was off are
 * never revisited (the rule runs on a manifest or a leader's Release). This
 * lists the caller's tenant's `processed` services, oldest first, at most 50
 * a call, and reports what a release would publish. A real run
 * (`dryRun: false, force: true`) calls releaseServiceRecording one service at
 * a time; that is the only writer, so every rule it keeps (held, hidden and
 * re-cut-pending items never published, nothing public on a members tenant)
 * holds here too. With the rule off for the tenant, nothing is released and
 * the answer says so. No bypass.
 *
 * Orphaned public copies: releaseServiceRecording retries them itself
 * (retryOrphans) before anything else, so this tool does not call it again.
 *
 * F-05. Admin / band_leader. Strictly the caller's tenant (`orgId ===`).
 */

type DB = FirebaseFirestore.Firestore
type Data = Record<string, unknown>

export const RELEASE_PROCESSED_MAX = 50
/** A real run stops starting new services after this long (the route has 60 s); the rest are reported as not reached. */
export const RELEASE_RUN_BUDGET_MS = 40_000
const MEDIA_EXT: ReadonlySet<string> = new Set(["mp3", "m4a"])

export interface ReleaseProcessedArgs {
    limit?: number
    dryRun?: boolean
    force?: boolean
}

export interface ServiceReleasePreview {
    serviceRecordingId: string
    name: string
    eventDate: string
    /** Who a release makes it visible to: `public` (auto tenant) or `members`. */
    visibility: "public" | "members"
    items: {
        /** Live items with their audio: released with the service (copied to the public site on an auto tenant). */
        live: number
        /** Live items with no stored clip of this service: never published. */
        liveWithoutAudio: number
        held: number
        hidden: number
        /** A boundary change is waiting for the recorder to cut the clip again: never published. */
        pendingRecut: number
    }
    /** The whole-service mix: `public` copied to the public site, `members` for members only, `none` when there is no mix. */
    mix: "public" | "members" | "none"
    released?: boolean
    /** Why a real run did not release it. */
    reason?: string
}

function recutPending(r: Data): boolean {
    return (r.recut as { status?: unknown } | undefined)?.status === "pending"
}

async function preview(db: DB, org: string, id: string, svc: ServiceRecording, auto: boolean): Promise<ServiceReleasePreview> {
    const items = { live: 0, liveWithoutAudio: 0, held: 0, hidden: 0, pendingRecut: 0 }
    const clipPrefix = `${org}/service/${id}/clip/`
    const snap = await db.collection("recordings").where("serviceRecordingId", "==", id).get()
    for (const d of snap.docs) {
        const r = d.data() as Data
        if (r.orgId !== org) continue
        if (r.status === "hidden") items.hidden++
        else if (recutPending(r)) items.pendingRecut++
        else if (r.status !== "live") items.held++
        else {
            const m = await recordingPrivateRef(db, d.id).get()
            const media = m.exists ? (m.data() as RecordingPrivateMedia) : null
            const ok = !!media && media.orgId === org && media.serviceRecordingId === id && media.object.startsWith(clipPrefix) && MEDIA_EXT.has(media.ext)
            if (ok) items.live++
            else items.liveWithoutAudio++
        }
    }
    const hasMix = !!svc.mix && typeof svc.mix.object === "string" && svc.mix.object.startsWith(`${org}/service/${id}/mix/`) && MEDIA_EXT.has(svc.mix.ext)
    return {
        serviceRecordingId: id,
        name: typeof svc.name === "string" && svc.name.trim() ? svc.name.trim() : svc.eventDate,
        eventDate: svc.eventDate,
        visibility: auto ? "public" : "members",
        items,
        mix: !hasMix ? "none" : auto ? "public" : "members",
    }
}

export async function releaseProcessedServicesTool(uid: string, args: ReleaseProcessedArgs, org: OrgId) {
    const limit = args?.limit ?? RELEASE_PROCESSED_MAX
    if (!Number.isInteger(limit) || limit < 1 || limit > RELEASE_PROCESSED_MAX) {
        return richError("invalid_argument", `\`limit\` is a whole number from 1 to ${RELEASE_PROCESSED_MAX}.`, { field: "limit" })
    }
    initAdmin()
    const db = getFirestore()
    const role = await readTenantRole(db, uid, org)
    if (role !== "admin" && role !== "band_leader") {
        return forbiddenRoleEnvelope({
            callerRole: role ?? null,
            requiredRoles: ["admin", "band_leader"],
            message: "Service recordings are released by an admin or band leader.",
            hint: "Ask an admin or band leader to run it.",
        })
    }
    if (!(await hasFeature(org, "serviceRecordings"))) {
        return richError("feature_off", "Service recording is switched off for this organization.", { errorCode: 404 })
    }

    try {
        const ruleOn = releaseRuleOnFor(org)
        const auto = recordingReleaseFor(org) === "auto"
        const snap = await db.collection(SERVICE_RECORDINGS).where("orgId", "==", org).where("state", "==", "processed").get()
        const all = snap.docs
            .map((d) => ({ id: d.id, svc: d.data() as ServiceRecording }))
            .filter(({ id, svc }) => svc.orgId === org && svc.state === "processed" && SERVICE_RECORDING_ID_RE.test(id) && typeof svc.eventDate === "string")
            .sort((a, b) => (a.svc.eventDate < b.svc.eventDate ? -1 : a.svc.eventDate > b.svc.eventDate ? 1 : a.id.localeCompare(b.id)))
        const batch = all.slice(0, limit)
        const remaining = all.length - batch.length
        const services: ServiceReleasePreview[] = []
        for (const { id, svc } of batch) services.push(await preview(db, org, id, svc, auto))
        const ruleNote = ruleOn
            ? null
            : "Release is switched off for this organization: nothing is published. Processed services stay waiting until it is switched on."
        const base = { ok: true as const, ruleOn, release: auto ? ("auto" as const) : ("members" as const), total: all.length, remaining, ...(ruleNote ? { message: ruleNote } : {}) }

        if (args?.dryRun !== false) return { ...base, dryRun: true, applied: false, services }
        if (args.force !== true) {
            return richError(
                "force_required",
                "A real run releases services; it needs force:true.",
                { dryRunPlan: { total: all.length, services: services.map((s) => s.serviceRecordingId) } },
                "Re-call with `dryRun: false, force: true`.",
            )
        }
        if (!ruleOn) return { ...base, dryRun: false, applied: false, released: 0, services }

        let released = 0
        let notReached = 0
        const startedAt = Date.now()
        for (const s of services) {
            s.released = false
            if (Date.now() - startedAt > RELEASE_RUN_BUDGET_MS) {
                s.reason = "not_reached"
                notReached++
                continue
            }
            // One service failing never hides what the earlier ones did: each is reported on its own.
            try {
                const out = await releaseServiceRecording(db, s.serviceRecordingId, org)
                if (out.ok && out.released) {
                    s.released = true
                    released++
                } else s.reason = out.ok ? (out.reason ?? "not_released") : out.error
            } catch (err) {
                s.reason = "error"
                logger.error("[mcp] release_processed_services: one service failed", { serviceRecordingId: s.serviceRecordingId, err: err instanceof Error ? err.message : err })
            }
        }
        logger.info("[mcp] release_processed_services committed", { uid, org, released, tried: services.length - notReached, notReached, remaining })
        return { ...base, remaining: remaining + notReached, dryRun: false, applied: released > 0, released, notReached, services }
    } catch (err) {
        logger.error("[mcp] release_processed_services failed", { err: err instanceof Error ? err.message : err })
        return richError("release_failed", "Could not release the processed services.", { errorCode: 500 }, "Run it again; a release is safe to repeat.")
    }
}
