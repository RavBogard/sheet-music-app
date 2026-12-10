/**
 * Service recording D1: what the archive shows. Plain JSON only (no Firestore
 * types, no storage paths, no tenant ids), built field by field in read.ts so
 * a new field on a stored document can never reach a response by accident.
 * Pure: client components import it.
 */

export type ArchiveItemKind = "song" | "teaching"

/** One recorded performance of a song, or one spoken item. */
export interface ArchiveItem {
    id: string
    kind: ArchiveItemKind
    title: string
    songId: string | null
    /** Who spoke, for a teaching. */
    speaker: string | null
    teachingKind: "sermon" | "bnei_mitzvah" | "short" | null
    /** The one the song's page marks as the featured take. */
    featured: boolean
    /** ISO time the take was made. */
    createdAt: string
    /** Seconds into the service mix where this item starts, when known. */
    startSec: number | null
    /** `/media/<name>` when audio is public; null when none is (members-only items). */
    mediaUrl: string | null
    serviceId: string | null
    serviceName: string | null
    /** YYYY-MM-DD of the service the take came from, when known. */
    eventDate: string | null
}

export interface ArchiveChapter {
    atSec: number
    title: string
    kind: "song" | "teaching" | "other"
}

export interface ArchiveService {
    id: string
    name: string
    /** YYYY-MM-DD. */
    eventDate: string
    year: number
    /** The service type word (for the kind filter), or null. */
    serviceType: string | null
    /** The rabbi's name from the setlist, or null. */
    ledBy: string | null
    /** `/media/<name>` for the whole service, or null. */
    mediaUrl: string | null
    chapters: ArchiveChapter[]
}

/** The service page: the service, its songs in setlist order, its teachings. */
export interface ArchiveServicePage {
    service: ArchiveService
    songs: ArchiveItem[]
    teachings: ArchiveItem[]
}

export interface ArchiveSongPage {
    songId: string
    title: string
    /** Newest first. */
    takes: ArchiveItem[]
}

/** One row of the per-tenant search index (small: names, dates, song titles). */
export interface ArchiveIndexEntry {
    id: string
    name: string
    eventDate: string
    year: number
    serviceType: string | null
    songs: string[]
}

export interface ArchiveIndex {
    v: 1
    services: ArchiveIndexEntry[]
}
