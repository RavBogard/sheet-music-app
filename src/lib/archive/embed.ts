import "server-only"

import type { Firestore } from "firebase-admin/firestore"

import { rowOrg } from "@/lib/org/membership"
import { SERVICE_RECORDING_ID_RE } from "@/lib/service-recordings/media"

import { teachingTitle } from "./feeds"
import { getServicePage, itemOf, listServices, mediaUrlOf, serviceShows } from "./read"
import type { ArchiveChapter } from "./types"

/**
 * Service recording E: what one embed shows. Reads through read.ts, so a held
 * or hidden item, an unreleased or members-only service, another tenant's id
 * and a withheld chapter mark are all absent (null here, 404 at the route).
 */
export interface EmbedData {
    kind: "s" | "t"
    id: string
    title: string
    date: string
    /** `/media/<name>`. */
    src: string
    chapters: ArchiveChapter[]
    /** Site-relative Archive page. */
    archivePath: string
}

type Doc = Record<string, unknown>

export async function getEmbedService(db: Firestore, orgId: string, id: string): Promise<EmbedData | null> {
    const page = await getServicePage(db, orgId, "public", id)
    if (!page || !page.service.mediaUrl) return null
    const s = page.service
    return { kind: "s", id: s.id, title: s.name, date: s.eventDate, src: s.mediaUrl as string, chapters: s.chapters, archivePath: `/archive/s/${s.id}` }
}

/** The newest released public service that has a public whole-service mix. */
export async function getEmbedLatest(db: Firestore, orgId: string): Promise<EmbedData | null> {
    for (const { id, doc } of await listServices(db, orgId, "public")) {
        if (!mediaUrlOf(doc.publicMix)) continue
        const data = await getEmbedService(db, orgId, id)
        if (data) return data
    }
    return null
}

/** A teaching of a released public service of this tenant, live and with a public copy; any kind of teaching. */
export async function getEmbedTeaching(db: Firestore, orgId: string, id: string): Promise<(EmbedData & { serviceId: string }) | null> {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) return null
    const snap = await db.collection("recordings").doc(id).get()
    const d = snap.exists ? (snap.data() as Doc) : null
    if (!d || rowOrg(d.orgId) !== orgId || d.kind !== "teaching") return null
    const sid = d.serviceRecordingId
    if (typeof sid !== "string" || !SERVICE_RECORDING_ID_RE.test(sid)) return null
    const ss = await db.collection("service_recordings").doc(sid).get()
    const sd = ss.exists ? (ss.data() as Doc) : null
    if (!sd || !serviceShows(sd, orgId, "public")) return null
    const name = typeof sd.name === "string" && sd.name.trim() ? sd.name.trim() : (sd.eventDate as string)
    const item = itemOf(id, d, "public", { id: sid, name, eventDate: sd.eventDate as string })
    if (!item || !item.mediaUrl) return null
    return {
        kind: "t",
        id,
        serviceId: sid,
        title: teachingTitle(item),
        date: sd.eventDate as string,
        src: item.mediaUrl,
        chapters: [],
        archivePath: `/archive/t/${id}`,
    }
}
