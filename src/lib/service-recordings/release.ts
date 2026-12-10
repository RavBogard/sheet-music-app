import "server-only"

import { randomBytes } from "node:crypto"

import type { Firestore } from "firebase-admin/firestore"

import { logger } from "@/lib/logger"
import { recordingReleaseFor, releaseRuleOnFor } from "@/lib/org/config-code"
import { rowOrg } from "@/lib/org/membership"
import { isPlayable } from "@/lib/recordings/featured"
import { recordingPrivateRef } from "@/lib/service-recordings/manifest"
import { parsePublicMediaName } from "@/lib/service-recordings/media"
import { copyToPublic, deleteObject, privateMediaBucket, publicMediaBucket } from "@/lib/service-recordings/storage"
import { SERVICE_RECORDINGS, nowIso } from "@/lib/service-recordings/store"
import type {
    RecordingPrivateMedia,
    ServiceRecording,
    ServiceRecordingReleasePlan,
    ServiceRecordingState,
} from "@/types/service-recording"

/**
 * Service recording C2: the release rule. Run at the end of every accepted
 * manifest, and callable on its own (a leader's release, later).
 *
 * - Switch off (`releaseRuleOnFor`): nothing happens; the service stays
 *   `processed` (the manifest already stored every item held).
 * - `members` tenant: the service becomes `released` with visibility
 *   `members`. Nothing is copied to the public bucket, `publicMix` and
 *   `publicMedia` are never written, nothing is marked featured.
 * - `auto` tenant: the service MP3 and each `live` clip are COPIED from the
 *   private bucket to the public bucket under new unguessable names (planned
 *   first, so a retry reuses them). Only when every copy succeeded are the
 *   names linked and the service `released` + `public`, in one transaction
 *   that also gives a song `featured` when it has no playable take yet. Any
 *   copy failure leaves the service `processed` and links nothing; the next
 *   manifest post retries.
 */

export type ReleaseOutcome =
    | { ok: true; state: ServiceRecordingState; released: boolean; reason?: "rule_off" | "not_ready" }
    | { ok: false; error: "not_found" | "storage_not_configured" | "copy_failed" | "superseded" }

const CONTENT_TYPES: Record<string, string> = { mp3: "audio/mpeg", m4a: "audio/mp4" }
const RELEASABLE: ReadonlySet<ServiceRecordingState> = new Set(["processed", "released"])

function releasePlanRef(db: Firestore, serviceRecordingId: string) {
    return db.collection(SERVICE_RECORDINGS).doc(serviceRecordingId).collection("private").doc("release")
}

/** A new public name: 128 random bits, passes the public-name rule (`<id>.<ext>`, mp3/m4a). */
function newPublicName(ext: string): string {
    const name = `${randomBytes(16).toString("hex")}.${ext}`
    if (!parsePublicMediaName(name)) throw new Error("public name rule")
    return name
}

export async function releaseServiceRecording(db: Firestore, serviceRecordingId: string): Promise<ReleaseOutcome> {
    const ref = db.collection(SERVICE_RECORDINGS).doc(serviceRecordingId)
    const snap = await ref.get()
    if (!snap.exists) return { ok: false, error: "not_found" }
    const svc = { ...(snap.data() as ServiceRecording), id: serviceRecordingId }
    const org = svc.orgId
    if (!RELEASABLE.has(svc.state)) return { ok: true, state: svc.state, released: false, reason: "not_ready" }
    if (!releaseRuleOnFor(org)) return { ok: true, state: svc.state, released: false, reason: "rule_off" }
    const seq = typeof svc.manifestSeq === "number" ? svc.manifestSeq : 0
    const at = nowIso()

    if (recordingReleaseFor(org) !== "auto") {
        // Members only: no public copy, no public field, nothing featured.
        const out = await db.runTransaction(async (tx) => {
            const f = await tx.get(ref)
            const fresh = f.exists ? (f.data() as ServiceRecording) : null
            if (!fresh || fresh.orgId !== org) return "not_found" as const
            if ((fresh.manifestSeq ?? 0) !== seq) return "superseded" as const
            if (!RELEASABLE.has(fresh.state)) return "not_ready" as const
            tx.update(ref, { state: "released", visibility: "members", releasedAt: fresh.releasedAt ?? at, updatedAt: at })
            return "released" as const
        })
        if (out === "released") return { ok: true, state: "released", released: true }
        if (out === "not_ready") return { ok: true, state: svc.state, released: false, reason: "not_ready" }
        return { ok: false, error: out }
    }

    const priv = privateMediaBucket()
    const pub = publicMediaBucket()
    if (!priv || !pub) return { ok: false, error: "storage_not_configured" }

    // What to copy: the mix (mp3/m4a only) and every live clip of this tenant with a private object of this service.
    const clipPrefix = `${org}/service/${serviceRecordingId}/clip/`
    const mixPrefix = `${org}/service/${serviceRecordingId}/mix/`
    const itemsSnap = await db.collection("recordings").where("serviceRecordingId", "==", serviceRecordingId).get()
    const sources: Array<{ id: string; media: RecordingPrivateMedia; confidence: number; startSec: number; songId: string | null }> = []
    for (const d of itemsSnap.docs) {
        const r = d.data() as Record<string, unknown>
        if (r.orgId !== org || r.status !== "live") continue
        const m = await recordingPrivateRef(db, d.id).get()
        const media = m.exists ? (m.data() as RecordingPrivateMedia) : null
        if (!media || media.orgId !== org || media.serviceRecordingId !== serviceRecordingId) continue
        if (!media.object.startsWith(clipPrefix) || !CONTENT_TYPES[media.ext]) continue
        const source = (r.source ?? {}) as { confidence?: unknown; startSec?: unknown }
        sources.push({
            id: d.id,
            media,
            confidence: typeof source.confidence === "number" ? source.confidence : 0,
            startSec: typeof source.startSec === "number" ? source.startSec : 0,
            songId: typeof r.songId === "string" && r.songId ? r.songId : null,
        })
    }
    const mix = svc.mix && svc.mix.object.startsWith(mixPrefix) && CONTENT_TYPES[svc.mix.ext] ? svc.mix : null

    // Plan the names first, so a retried copy reuses them and nothing unplanned is ever written.
    const planRef = releasePlanRef(db, serviceRecordingId)
    const planSnap = await planRef.get()
    const prev = planSnap.exists ? (planSnap.data() as ServiceRecordingReleasePlan) : null
    const plan: ServiceRecordingReleasePlan = { orgId: org, items: {}, updatedAt: at }
    if (mix) plan.mix = prev?.mix && prev.mix.sha256 === mix.sha256 ? prev.mix : { name: newPublicName(mix.ext), sha256: mix.sha256 }
    for (const s of sources) {
        const was = prev?.items?.[s.id]
        plan.items[s.id] = was && was.sha256 === s.media.sha256 && parsePublicMediaName(was.name) ? was : { name: newPublicName(s.media.ext), sha256: s.media.sha256 }
    }
    // Earlier names no longer planned are kept in the plan until they are deleted below.
    const keepMix = plan.mix ?? prev?.mix
    await planRef.set({ orgId: org, items: { ...(prev?.items ?? {}), ...plan.items }, ...(keepMix ? { mix: keepMix } : {}), updatedAt: at })

    try {
        if (mix && plan.mix) await copyToPublic(priv, mix.object, pub, plan.mix.name, CONTENT_TYPES[mix.ext])
        for (const s of sources) await copyToPublic(priv, s.media.object, pub, plan.items[s.id].name, CONTENT_TYPES[s.media.ext])
    } catch (err) {
        logger.warn("[service-recording] release copy failed; the service stays processed", { serviceRecordingId, err: String(err) })
        return { ok: false, error: "copy_failed" }
    }

    const songs = [...new Set(sources.flatMap((s) => (s.songId ? [s.songId] : [])))]
    const out = await db.runTransaction(async (tx) => {
        const f = await tx.get(ref)
        const fresh = f.exists ? (f.data() as ServiceRecording) : null
        if (!fresh || fresh.orgId !== org) return "not_found" as const
        if ((fresh.manifestSeq ?? 0) !== seq) return "superseded" as const
        if (!RELEASABLE.has(fresh.state)) return "not_ready" as const
        // Each item again: a person may have held or hidden it since.
        const linked: typeof sources = []
        for (const s of sources) {
            const d = await tx.get(db.collection("recordings").doc(s.id))
            const r = d.exists ? (d.data() as Record<string, unknown>) : null
            if (r && r.orgId === org && r.status === "live" && r.serviceRecordingId === serviceRecordingId) linked.push(s)
        }
        // A song is featured only when it has no playable take in this tenant outside this service.
        const featured = new Set<string>()
        for (const songId of songs) {
            const takes = await tx.get(db.collection("recordings").where("songId", "==", songId))
            let other = false
            let ownFeatured = false
            for (const t of takes.docs) {
                const r = t.data() as Record<string, unknown>
                if (rowOrg(r.orgId) !== org) continue
                if (r.serviceRecordingId === serviceRecordingId) {
                    if (r.featured === true && humanSet(r)) ownFeatured = true
                    continue
                }
                if (isPlayable({ status: r.status as never })) other = true
            }
            if (other || ownFeatured) continue
            const best = linked.filter((s) => s.songId === songId).sort((a, b) => b.confidence - a.confidence || a.startSec - b.startSec)[0]
            if (best) featured.add(best.id)
        }
        tx.update(ref, {
            state: "released",
            visibility: "public",
            ...(mix && plan.mix ? { publicMix: plan.mix.name } : {}),
            releasedAt: fresh.releasedAt ?? at,
            updatedAt: at,
        })
        for (const s of linked) {
            tx.update(db.collection("recordings").doc(s.id), { publicMedia: plan.items[s.id].name, ...(featured.has(s.id) ? { featured: true } : {}) })
        }
        return { linked: new Set(linked.map((s) => s.id)) }
    })
    if (out === "not_ready") return { ok: true, state: svc.state, released: false, reason: "not_ready" }
    if (typeof out === "string") return { ok: false, error: out }

    // Public copies no longer linked (an item now held, removed or re-cut, or held by a person meanwhile): deleted, best effort.
    const final: ServiceRecordingReleasePlan = { orgId: org, items: {}, ...(plan.mix ? { mix: plan.mix } : {}), updatedAt: at }
    for (const id of out.linked) final.items[id] = plan.items[id]
    const keep = new Set([...Object.values(final.items).map((v) => v.name), ...(final.mix ? [final.mix.name] : [])])
    const stale = new Set(
        [...Object.values(prev?.items ?? {}), ...Object.values(plan.items), ...(prev?.mix ? [prev.mix] : [])].map((v) => v.name).filter((n) => !keep.has(n)),
    )
    for (const name of stale) {
        try {
            await deleteObject(pub, name, null)
        } catch (err) {
            logger.warn("[service-recording] stale public copy not deleted", { serviceRecordingId, err: String(err) })
        }
    }
    await planRef.set(final)
    return { ok: true, state: "released", released: true }
}

function humanSet(r: Record<string, unknown>): boolean {
    return (typeof r.editedBy === "string" && r.editedBy !== "") || (r.editedAt !== undefined && r.editedAt !== null)
}
