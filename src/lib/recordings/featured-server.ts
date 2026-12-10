import "server-only"

import type { Firestore } from "firebase-admin/firestore"
import { richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { rowOrg } from "@/lib/org/membership"
import type { Recording } from "@/types/models"
import { isPlayable, pickFeatured, toFeatured, type FeaturedRecording } from "./featured"

/**
 * Recordings 2026-11 — server reads and writes of the featured take. Every
 * read keeps the caller's congregation only (`rowOrg(orgId) === org`): the
 * files are public, but each tenant LISTS only its own recordings.
 */

const COLLECTION = "recordings"
const IN_CHUNK = 30

/** A refusal from a recordings write; `envelope` is the richError to return. */
export class RecordingRefusal extends Error {
    constructor(
        public readonly envelope: RichErrorEnvelope,
        public readonly status: number,
    ) {
        super(envelope.error.message)
        this.name = "RecordingRefusal"
    }
}

export function recordingFromDoc(id: string, data: Record<string, unknown>): Recording {
    return { ...(data as Omit<Recording, "id">), id }
}

/** This org's recordings for the given songs, all statuses. Queried in `in` chunks of 30. */
export async function loadRecordingsForSongs(
    db: Firestore,
    orgId: string,
    songIds: string[],
): Promise<Map<string, Recording[]>> {
    const ids = [...new Set(songIds.filter((s) => typeof s === "string" && s.length > 0))]
    const out = new Map<string, Recording[]>()
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const chunk = ids.slice(i, i + IN_CHUNK)
        const snap = await db.collection(COLLECTION).where("songId", "in", chunk).get()
        for (const d of snap.docs) {
            const data = d.data() as Record<string, unknown>
            if (rowOrg(data.orgId) !== orgId) continue
            const songId = data.songId as string
            const list = out.get(songId) ?? []
            list.push(recordingFromDoc(d.id, data))
            out.set(songId, list)
        }
    }
    return out
}

const SERVICE_ID_RE = /^srec-[a-f0-9]{20}$/
const SERVICE_BATCH = 100
/** A valid public media name (`<id>.<ext>`, mp3/m4a), as the release step writes it. */
const PUBLIC_NAME_RE = /^[a-z0-9][a-z0-9_-]{5,127}\.(mp3|m4a)$/

/**
 * songId → its one featured take, for songs that have a playable take. `url` is site-relative.
 *
 * This feeds pages anyone may open (Rehearse), so a clip cut from a service
 * recording counts only when it has a public copy and its service is released
 * with visibility `public`, of this tenant (strict orgId). A members-only or
 * unreleased service's clip is never offered here, featured or not; its `url`
 * is the public copy's `/media/<name>`, never the recordings file route.
 */
export async function getFeaturedForSongs(
    db: Firestore,
    orgId: string,
    songIds: string[],
): Promise<Record<string, FeaturedRecording>> {
    const bySong = await loadRecordingsForSongs(db, orgId, songIds)
    // Every service these takes name, read in one batch.
    const sids = new Set<string>()
    for (const recs of bySong.values()) {
        for (const r of recs) if (typeof r.serviceRecordingId === "string" && SERVICE_ID_RE.test(r.serviceRecordingId)) sids.add(r.serviceRecordingId)
    }
    const publicServices = new Set<string>()
    const ids = [...sids]
    for (let i = 0; i < ids.length; i += SERVICE_BATCH) {
        const chunk = ids.slice(i, i + SERVICE_BATCH)
        const snaps = await db.getAll(...chunk.map((sid) => db.collection("service_recordings").doc(sid)))
        snaps.forEach((snap, j) => {
            const d = snap.exists ? (snap.data() as Record<string, unknown>) : null
            if (d && d.orgId === orgId && d.state === "released" && d.visibility === "public") publicServices.add(chunk[j])
        })
    }
    const out: Record<string, FeaturedRecording> = {}
    for (const [songId, recs] of bySong) {
        const shown: Recording[] = []
        for (const r of recs) {
            if (r.serviceRecordingId === undefined || r.serviceRecordingId === null) shown.push(r)
            else if (typeof r.publicMedia === "string" && PUBLIC_NAME_RE.test(r.publicMedia) && publicServices.has(r.serviceRecordingId)) shown.push(r)
        }
        const pick = pickFeatured(shown)
        if (!pick) continue
        out[songId] = pick.serviceRecordingId ? { id: pick.id, title: pick.title, url: `/media/${pick.publicMedia}` } : toFeatured(pick)
    }
    return out
}

/**
 * Make `recordingId` its song's featured take, in one transaction: the target
 * gets `featured: true`, the song's other takes in this org `featured: false`.
 * Refuses (RecordingRefusal) a recording of another org (answered as not
 * found), one with no song, or one that is held or hidden. The target is
 * stamped with who chose it and when (service recording C2: a person's change).
 */
export async function setFeaturedRecording(
    db: Firestore,
    orgId: string,
    recordingId: string,
    /** The person choosing: stamped as editedBy/editedAt, so a later recorder manifest never overwrites it. */
    editedBy: string,
): Promise<{ songId: string; unset: string[] }> {
    const ref = db.collection(COLLECTION).doc(recordingId)
    return db.runTransaction(async (tx) => {
        const snap = await tx.get(ref)
        const data = snap.exists ? (snap.data() as Record<string, unknown>) : null
        if (!data || rowOrg(data.orgId) !== orgId) {
            throw new RecordingRefusal(
                richError("recording_not_found", `Recording '${recordingId}' was not found.`, { recordingId, errorCode: 404 }, "Use list_recordings to find the id."),
                404,
            )
        }
        const songId = typeof data.songId === "string" && data.songId ? data.songId : null
        if (!songId) {
            throw new RecordingRefusal(
                richError("recording_has_no_song", "This recording is not attached to a song.", { recordingId, errorCode: 409 }, "Attach it to a song first."),
                409,
            )
        }
        if (!isPlayable(data as Pick<Recording, "status">)) {
            throw new RecordingRefusal(
                richError(
                    "recording_not_playable",
                    `Recording '${recordingId}' is ${String(data.status)}; only a live take can be featured.`,
                    { recordingId, status: data.status, errorCode: 409 },
                    "Set its status to live first.",
                ),
                409,
            )
        }
        const siblings = await tx.get(db.collection(COLLECTION).where("songId", "==", songId))
        const unset: string[] = []
        for (const d of siblings.docs) {
            if (d.id === recordingId) continue
            const sd = d.data() as Record<string, unknown>
            if (rowOrg(sd.orgId) !== orgId || sd.featured !== true) continue
            tx.update(d.ref, { featured: false })
            unset.push(d.id)
        }
        tx.update(ref, { featured: true, editedBy, editedAt: new Date().toISOString() })
        return { songId, unset }
    })
}
