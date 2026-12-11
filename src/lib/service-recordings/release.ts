import "server-only"

import { randomBytes } from "node:crypto"

import type { DocumentReference, Firestore } from "firebase-admin/firestore"

import { logger } from "@/lib/logger"
import { recordingReleaseFor, releaseRuleOnFor } from "@/lib/org/config-code"
import { rowOrg } from "@/lib/org/membership"
import { isPlayable } from "@/lib/recordings/featured"
import { AUDIO_HEAD_BYTES, SERVICE_RECORDING_ID_RE, audioHeadMatches, parsePublicMediaName } from "@/lib/service-recordings/media"
import {
    copyToPublic,
    deleteObject,
    privateMediaBucket,
    publicMediaBucket,
    readObjectHead,
    statObject,
} from "@/lib/service-recordings/storage"
import { SERVICE_RECORDINGS, humanEdited, nowIso, recordingPrivateRef, releasePlanRef } from "@/lib/service-recordings/store"
import type {
    RecordingPrivateMedia,
    ServiceRecording,
    ServiceRecordingReleasePlan,
    ServiceRecordingState,
} from "@/types/service-recording"

/**
 * Service recording C2: the release rule. Run at the end of every accepted
 * manifest, when a person sets a service clip live again, and callable on its
 * own (a leader's release, later).
 *
 * - Switch off (`releaseRuleOnFor`): nothing happens; the service stays
 *   `processed` (the manifest already stored every item held).
 * - `members` tenant: the service becomes `released` with visibility
 *   `members`. Nothing is copied to the public bucket, `publicMix` and
 *   `publicMedia` are never written, nothing is marked featured.
 * - `auto` tenant: the service MP3 and each `live` clip are COPIED from the
 *   private bucket to the public bucket under new unguessable names. The run
 *   claims the plan and records the names in it first (in a transaction that
 *   merges with what is there), so a retry reuses them and nothing unplanned
 *   is ever written; a name already copied for the same bytes is not copied
 *   again. A clip or mix whose first bytes are not the audio its extension
 *   says is never copied (the clip is held). Only when every copy succeeded
 *   are the names linked and the service `released` + `public`, in one
 *   transaction that also gives a song `featured` when it has no playable take
 *   yet. A run that another run superseded links nothing and deletes the
 *   copies it made that no plan names. Any copy failure leaves the service
 *   `processed` and links nothing; the next manifest post retries.
 *
 * `unpublishItem` takes one clip's public copy away (a person hid or held it,
 * or a later manifest held it).
 */

export type ReleaseOutcome =
    | { ok: true; state: ServiceRecordingState; released: boolean; reason?: "rule_off" | "not_ready" }
    | { ok: false; error: "not_found" | "storage_not_configured" | "copy_failed" | "superseded" }

const CONTENT_TYPES: Record<string, string> = { mp3: "audio/mpeg", m4a: "audio/mp4" }
const RELEASABLE: ReadonlySet<ServiceRecordingState> = new Set(["processed", "released"])

type PlanName = { name: string; sha256: string }
type Source = { id: string; media: RecordingPrivateMedia; confidence: number; startSec: number; songId: string | null }

/** A new public name: 128 random bits, passes the public-name rule (`<id>.<ext>`, mp3/m4a). */
function newPublicName(ext: string): string {
    const name = `${randomBytes(16).toString("hex")}.${ext}`
    if (!parsePublicMediaName(name)) throw new Error("public name rule")
    return name
}

function readPlan(snap: { exists: boolean; data: () => unknown }, org: string): ServiceRecordingReleasePlan | null {
    if (!snap.exists) return null
    const p = snap.data() as ServiceRecordingReleasePlan
    return p && p.orgId === org ? p : null
}

/** Every public name a plan holds: items, mix and orphans. */
function planNames(p: ServiceRecordingReleasePlan | null): Set<string> {
    if (!p) return new Set()
    return new Set([...Object.values(p.items ?? {}).map((v) => v.name), ...(p.mix ? [p.mix.name] : []), ...(p.orphans ?? [])])
}

function without<T extends Record<string, unknown>>(d: T, key: string): T {
    const out = { ...d }
    delete out[key]
    return out
}

/** The names a plan links or means to link (items and mix): never the orphans, which are only waiting to be deleted. */
function liveNames(p: ServiceRecordingReleasePlan | null): Set<string> {
    if (!p) return new Set()
    return new Set([...Object.values(p.items ?? {}).map((v) => v.name), ...(p.mix ? [p.mix.name] : [])])
}

/**
 * Deletes public copies. A name leaves the plan's orphans only once its delete
 * succeeded; a failed delete is kept (or put) there for the next try. A name a
 * newer run has planned again in the meantime is left alone. Never throws.
 */
async function deletePublic(db: Firestore, pub: string, serviceRecordingId: string, org: string, names: Iterable<string>, code: string): Promise<void> {
    const failed: string[] = []
    const deleted: string[] = []
    const planRef = releasePlanRef(db, serviceRecordingId)
    let live = new Set<string>()
    try {
        live = liveNames(readPlan(await planRef.get(), org))
    } catch {
        /* no plan read: delete as asked */
    }
    for (const name of new Set(names)) {
        if (!parsePublicMediaName(name) || live.has(name)) continue
        try {
            await deleteObject(pub, name, null)
            deleted.push(name)
        } catch {
            failed.push(name)
        }
    }
    if (failed.length) logger.warn("[service-recording] public copy not deleted; it will be tried again", { code, serviceRecordingId, count: failed.length })
    if (!failed.length && !deleted.length) return
    try {
        await db.runTransaction(async (tx) => {
            const p = readPlan(await tx.get(planRef), org)
            if (!p) return
            const orphans = new Set([...(p.orphans ?? []), ...failed])
            for (const n of deleted) orphans.delete(n)
            tx.set(planRef, { ...p, orphans: [...orphans], updatedAt: nowIso() })
        })
    } catch {
        logger.warn("[service-recording] orphan not recorded", { code: "orphan_record_failed", serviceRecordingId })
    }
}

/** A clip whose boundaries a leader changed and the recorder has not cut again: the stored audio is the old cut, so it is never published. */
function recutPending(r: Record<string, unknown>): boolean {
    return (r.recut as { status?: unknown } | undefined)?.status === "pending"
}

export async function releaseServiceRecording(db: Firestore, serviceRecordingId: string, expectedOrg?: string): Promise<ReleaseOutcome> {
    const ref = db.collection(SERVICE_RECORDINGS).doc(serviceRecordingId)
    const snap = await ref.get()
    if (!snap.exists) return { ok: false, error: "not_found" }
    const svc = { ...(snap.data() as ServiceRecording), id: serviceRecordingId }
    const org = svc.orgId
    if (expectedOrg !== undefined && org !== expectedOrg) return { ok: false, error: "not_found" }
    await retryOrphans(db, serviceRecordingId, org)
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
    const sources: Source[] = []
    for (const d of itemsSnap.docs) {
        const r = d.data() as Record<string, unknown>
        if (r.orgId !== org || r.status !== "live" || recutPending(r)) continue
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

    // 1. Claim the plan and record the names, merged with what is there, before any copy.
    const runId = randomBytes(8).toString("hex")
    const planRef = releasePlanRef(db, serviceRecordingId)
    const planned = await db.runTransaction(async (tx) => {
        const s = await tx.get(planRef)
        if (s.exists && (s.data() as ServiceRecordingReleasePlan).orgId !== org) return null
        const prev = readPlan(s, org)
        const items: Record<string, PlanName> = { ...(prev?.items ?? {}) }
        const orphans = new Set(prev?.orphans ?? [])
        const reused = new Set<string>()
        const take = (was: PlanName | undefined, sha256: string, ext: string): PlanName => {
            if (was && was.sha256 === sha256 && parsePublicMediaName(was.name)) {
                reused.add(was.name)
                return was
            }
            if (was) orphans.add(was.name) // re-cut: the old copy goes
            return { name: newPublicName(ext), sha256 }
        }
        const mixName = mix ? take(prev?.mix, mix.sha256, mix.ext) : undefined
        if (!mix && prev?.mix) orphans.add(prev.mix.name)
        for (const src of sources) items[src.id] = take(prev?.items?.[src.id], src.media.sha256, src.media.ext)
        const next: ServiceRecordingReleasePlan = { orgId: org, items, ...(mixName ? { mix: mixName } : {}), orphans: [...orphans], runId, updatedAt: at }
        tx.set(planRef, next)
        return { next, reused }
    })
    if (!planned) return { ok: false, error: "not_found" }
    const plan = planned.next

    // 2. Copy. A name already copied for the same bytes is not copied again; a file that is not the audio it claims is never copied.
    const copiedNow: string[] = []
    const badItems = new Set<string>()
    let mixOk = !!mix
    const copyOne = async (object: string, name: string, ext: string): Promise<boolean> => {
        if (planned.reused.has(name) && (await statObject(pub, name))) return true
        const head = await readObjectHead(priv, object, AUDIO_HEAD_BYTES)
        if (!audioHeadMatches(ext, head)) return false
        await copyToPublic(priv, object, pub, name, CONTENT_TYPES[ext])
        copiedNow.push(name)
        return true
    }
    try {
        if (mix && plan.mix) mixOk = await copyOne(mix.object, plan.mix.name, mix.ext)
        for (const s of sources) if (!(await copyOne(s.media.object, plan.items[s.id].name, s.media.ext))) badItems.add(s.id)
    } catch {
        logger.warn("[service-recording] release copy failed; the service stays processed", { code: "release_copy_failed", serviceRecordingId })
        return { ok: false, error: "copy_failed" }
    }
    if (!mixOk && mix) logger.warn("[service-recording] mix is not the audio it claims; not published", { code: "mix_not_audio", serviceRecordingId })
    if (badItems.size) logger.warn("[service-recording] clips are not the audio they claim; held", { code: "clip_not_audio", serviceRecordingId, count: badItems.size })
    const good = sources.filter((s) => !badItems.has(s.id))

    // 3. Featured: songs of this release with no playable take elsewhere in this tenant (queried outside the transaction, re-read inside).
    const songs = [...new Set(good.flatMap((s) => (s.songId ? [s.songId] : [])))]
    const songTakes = new Map<string, DocumentReference[]>()
    for (const songId of songs) {
        const takes = await db.collection("recordings").where("songId", "==", songId).get()
        songTakes.set(
            songId,
            takes.docs.filter((t) => rowOrg((t.data() as Record<string, unknown>).orgId) === org).map((t) => t.ref as DocumentReference),
        )
    }

    // 4. Link, only if this run still holds the plan and the manifest it read is current.
    const out = await db.runTransaction(async (tx) => {
        const f = await tx.get(ref)
        const fresh = f.exists ? (f.data() as ServiceRecording) : null
        if (!fresh || fresh.orgId !== org) return "not_found" as const
        const p = readPlan(await tx.get(planRef), org)
        if ((fresh.manifestSeq ?? 0) !== seq || !p || p.runId !== runId) return "superseded" as const
        if (!RELEASABLE.has(fresh.state)) return "not_ready" as const
        // Each item again: a person may have held or hidden it since.
        const linked: Source[] = []
        const toHold: Array<{ ref: DocumentReference; r: Record<string, unknown> }> = []
        const oldLinks: string[] = []
        // The song each item is linked to now: a person may have unlinked it since the plan was read.
        const songNow = new Map<string, unknown>()
        for (const s of sources) {
            const dref = db.collection("recordings").doc(s.id) as unknown as DocumentReference
            const d = await tx.get(dref)
            const r = d.exists ? (d.data() as Record<string, unknown>) : null
            if (!r || r.orgId !== org || r.serviceRecordingId !== serviceRecordingId || r.status !== "live" || recutPending(r)) continue
            songNow.set(s.id, r.songId)
            if (typeof r.publicMedia === "string") oldLinks.push(r.publicMedia)
            if (badItems.has(s.id)) toHold.push({ ref: dref, r })
            else linked.push(s)
        }
        // A song is featured only when it has no playable take in this tenant outside this service.
        const featured = new Set<string>()
        for (const songId of songs) {
            let other = false
            let ownFeatured = false
            for (const tref of songTakes.get(songId) ?? []) {
                const t = await tx.get(tref)
                const r = t.exists ? (t.data() as Record<string, unknown>) : null
                if (!r || rowOrg(r.orgId) !== org || r.songId !== songId) continue
                if (r.serviceRecordingId === serviceRecordingId) {
                    if (r.featured === true && humanEdited(r)) ownFeatured = true
                    continue
                }
                if (isPlayable({ status: r.status as never })) other = true
            }
            if (other || ownFeatured) continue
            const best = linked.filter((s) => s.songId === songId && songNow.get(s.id) === songId).sort((a, b) => b.confidence - a.confidence || a.startSec - b.startSec)[0]
            if (best) featured.add(best.id)
        }
        const base = mixOk && plan.mix ? { ...fresh, publicMix: plan.mix.name } : without(fresh as unknown as Record<string, unknown>, "publicMix")
        tx.set(ref, { ...base, state: "released", visibility: "public", releasedAt: fresh.releasedAt ?? at, updatedAt: at })
        for (const s of linked) {
            tx.update(db.collection("recordings").doc(s.id), { publicMedia: plan.items[s.id].name, ...(featured.has(s.id) ? { featured: true } : {}) })
        }
        // A link this run replaces (a re-cut clip, a new mix) is queued for deletion, never just overwritten.
        const live = liveNames(plan)
        const replaced = [...oldLinks, ...(typeof fresh.publicMix === "string" ? [fresh.publicMix] : [])].filter((n) => !live.has(n))
        if (replaced.length) tx.set(planRef, { ...p, orphans: [...new Set([...(p.orphans ?? []), ...replaced])], updatedAt: at })
        for (const h of toHold) {
            const rest = without(h.r, "publicMedia")
            tx.set(h.ref, humanEdited(h.r) ? rest : { ...rest, status: "held", featured: false, updatedAt: at })
        }
        return { linked: new Set(linked.map((s) => s.id)) }
    })
    if (out === "not_ready") return { ok: true, state: svc.state, released: false, reason: "not_ready" }
    if (out === "superseded") {
        // Delete what this run copied that no plan names any more (names still planned belong to the run that superseded this one).
        await deletePublic(db, pub, serviceRecordingId, org, copiedNow, "superseded_copy_not_deleted")
        return { ok: false, error: "superseded" }
    }
    if (typeof out === "string") return { ok: false, error: out }

    // 5. Prune: names no doc links any more (held, removed, re-cut, unpublished) leave the plan, then are deleted.
    const stale = await db.runTransaction(async (tx) => {
        const p = readPlan(await tx.get(planRef), org)
        if (!p || p.runId !== runId) return copiedNow // a newer run prunes the plan; this run still answers for its own copies
        const items: Record<string, PlanName> = {}
        for (const id of out.linked) if (p.items[id]) items[id] = p.items[id]
        const mixKept = mixOk && p.mix ? p.mix : undefined
        const keep = new Set([...Object.values(items).map((v) => v.name), ...(mixKept ? [mixKept.name] : [])])
        // Everything else the plan held, and everything this run copied, waits in orphans until its delete succeeds.
        const stale = [...new Set([...planNames(p), ...copiedNow])].filter((n) => !keep.has(n))
        tx.set(planRef, { orgId: org, items, ...(mixKept ? { mix: mixKept } : {}), orphans: stale, runId, updatedAt: nowIso() })
        return stale
    })
    await deletePublic(db, pub, serviceRecordingId, org, stale, "stale_copy_not_deleted")
    return { ok: true, state: "released", released: true }
}

/** Tries again to delete the public copies a service's plan still lists as orphans. Never throws. */
export async function retryOrphans(db: Firestore, serviceRecordingId: string, org: string): Promise<void> {
    const pub = publicMediaBucket()
    if (!pub) return
    try {
        const p = readPlan(await releasePlanRef(db, serviceRecordingId).get(), org)
        if (p?.orphans?.length) await deletePublic(db, pub, serviceRecordingId, org, p.orphans, "orphan_not_deleted")
    } catch {
        logger.warn("[service-recording] orphan retry failed", { code: "orphan_retry_failed", serviceRecordingId })
    }
}

/** Services the daily orphan pass retries per run, across tenants. */
export const ORPHAN_PASS_MAX = 10

/**
 * The recorder-watch cron's daily orphan pass: for each tenant with the
 * feature on, its `released` services whose release plan still lists public
 * copies waiting to be deleted get retryOrphans, at most `max` services a
 * run. Strict tenant equality on the service and the plan. Never throws.
 */
export async function retryReleasedOrphans(db: Firestore, tenantsOn: string[], max = ORPHAN_PASS_MAX): Promise<{ retried: number }> {
    let retried = 0
    for (const org of tenantsOn) {
        if (retried >= max) break
        try {
            const snap = await db.collection(SERVICE_RECORDINGS).where("orgId", "==", org).where("state", "==", "released").get()
            for (const d of snap.docs) {
                if (retried >= max) break
                if ((d.data() as ServiceRecording).orgId !== org || !SERVICE_RECORDING_ID_RE.test(d.id)) continue
                const p = readPlan(await releasePlanRef(db, d.id).get(), org)
                if (!p?.orphans?.length) continue
                await retryOrphans(db, d.id, org)
                retried++
            }
        } catch {
            logger.warn("[service-recording] orphan pass failed for a tenant", { code: "orphan_pass_failed", org })
        }
    }
    return { retried }
}

export type UnpublishOutcome = { unpublished: boolean }

/**
 * Takes one service clip's public copy away, in this order: `publicMedia`
 * leaves the recording, the name leaves the service's release plan (kept as
 * an orphan until its delete succeeds), then the public object is deleted. A
 * failed delete is logged by code and retried by the next release run; the
 * link is already gone. Strict tenant equality: a recording or plan of
 * another tenant is never touched. A no-op for anything else.
 */
export async function unpublishItem(db: Firestore, org: string, recordingId: string): Promise<UnpublishOutcome> {
    const ref = db.collection("recordings").doc(recordingId)
    const at = nowIso()
    const out = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const r = snap.exists ? (snap.data() as Record<string, unknown>) : null
        if (!r || r.orgId !== org) return null
        const sid = r.serviceRecordingId
        if (typeof sid !== "string" || !SERVICE_RECORDING_ID_RE.test(sid)) return null
        const planRef = releasePlanRef(db, sid)
        const plan = readPlan(await tx.get(planRef), org)
        const names = new Set<string>()
        if (typeof r.publicMedia === "string") names.add(r.publicMedia)
        const planned = plan?.items?.[recordingId]
        if (planned) names.add(planned.name)
        if (!names.size) return null
        if ("publicMedia" in r) tx.set(ref, without(r, "publicMedia"))
        if (plan) {
            const items = { ...plan.items }
            delete items[recordingId]
            // A new run id: a release run already in progress for this service links nothing and cleans up after itself.
            tx.set(planRef, { ...plan, items, orphans: [...new Set([...(plan.orphans ?? []), ...names])], runId: randomBytes(8).toString("hex"), updatedAt: at })
        }
        return { sid, names: [...new Set([...names, ...(plan?.orphans ?? [])])] }
    })
    if (!out) return { unpublished: false }
    const pub = publicMediaBucket()
    if (!pub) {
        logger.warn("[service-recording] unpublish: public bucket not configured", { code: "unpublish_no_bucket", recordingId })
        return { unpublished: true }
    }
    await deletePublic(db, pub, out.sid, org, out.names, "unpublish_delete_failed")
    return { unpublished: true }
}

/**
 * A person moved a service clip back to `live`: on an `auto` tenant with the
 * switch on, the release runs again for its service (strict tenant). On a
 * `members` tenant, or with the switch off, nothing is copied.
 */
export async function releaseAfterRelive(db: Firestore, org: string, serviceRecordingId: unknown): Promise<void> {
    if (typeof serviceRecordingId !== "string" || !SERVICE_RECORDING_ID_RE.test(serviceRecordingId)) return
    if (recordingReleaseFor(org) !== "auto" || !releaseRuleOnFor(org)) return
    const r = await releaseServiceRecording(db, serviceRecordingId, org)
    if (!r.ok) logger.warn("[service-recording] release after relive did not finish", { code: `relive_${r.error}`, serviceRecordingId })
}
