/**
 * Test support (not a test): writes a small archive for one tenant into any
 * Firestore-shaped store (the in-memory fake in unit tests, the emulator's Admin
 * SDK in emulator tests). Times are Firestore Timestamp-shaped
 * ({ seconds, nanoseconds }), as the engine writes them, so a reader that only handles ISO strings
 * fails here.
 */
interface Store {
    collection(name: string): { doc(id: string): { set(data: Record<string, unknown>): Promise<unknown> } }
}

export const ts = (iso: string) => ({ seconds: Math.floor(Date.parse(iso) / 1000), nanoseconds: 0 })

export const SREC = (n: number) => `srec-${String(n).padStart(20, "0")}`

export interface SeedIds {
    service: string
    held: string
    unreleased: string
    membersOnly: string
    setlist: string
}

/** One released public service with two songs and a teaching, plus a held clip, a hidden clip, an unreleased service and a members-only service. */
export async function seedArchive(db: Store, org: string, base: number): Promise<SeedIds> {
    const ids: SeedIds = {
        service: SREC(base + 1),
        held: SREC(base + 2),
        unreleased: SREC(base + 3),
        membersOnly: SREC(base + 4),
        setlist: `sl-${org}-1`,
    }
    const svc = (id: string, over: Record<string, unknown>) =>
        db.collection("service_recordings").doc(id).set({
            orgId: org,
            recorderId: "rcdr-0",
            eventDate: "2026-12-04",
            name: `Friday night ${org}`,
            serviceType: "friday_night",
            startedAt: ts("2026-12-04T23:00:00Z"),
            state: "released",
            visibility: "public",
            setlistId: ids.setlist,
            publicMix: `mix-${org}-${id.slice(-3)}.mp3`,
            chapters: [
                { atSec: 600, title: "Lecha Dodi", kind: "song", trackId: "t2" },
                { atSec: 0, title: "Opening", kind: "other" },
                { atSec: 1500, title: "Withheld Song", kind: "song", trackId: "t3" },
            ],
            // Fields that must never reach a response.
            mix: { object: `${org}/service/${id}/mix/mix.flac`, size: 1, sha256: "x", crc32c: "y", ext: "flac", storageClass: "STANDARD" },
            counts: { stems: 3, bytes: 99 },
            ...over,
        })
    await svc(ids.service, {})
    await svc(ids.held, { state: "processed", eventDate: "2026-12-05" })
    await svc(ids.unreleased, { state: "uploaded", eventDate: "2026-12-06" })
    await svc(ids.membersOnly, { visibility: "members", eventDate: "2026-12-07", name: `Members only ${org}` })
    await db.collection("setlists").doc(ids.setlist).set({ orgId: org, rabbi: "Rabbi Test", name: "Fri" })
    await db.collection("tracks").doc("t1").set({ orgId: org, setlistId: ids.setlist, order: 2, title: "Shalom Rav" })
    await db.collection("tracks").doc("t2").set({ orgId: org, setlistId: ids.setlist, order: 1, title: "Lecha Dodi" })
    await db.collection("songs").doc(`song-${org}-lecha`).set({ orgId: org, title: "Lecha Dodi.pdf" })
    const rec = (id: string, over: Record<string, unknown>) =>
        db.collection("recordings").doc(id).set({
            orgId: org,
            title: "Lecha Dodi",
            songId: `song-${org}-lecha`,
            serviceRecordingId: ids.service,
            trackId: "t2",
            status: "live",
            createdAt: ts("2026-12-05T01:00:00Z"),
            storagePath: `recordings/secret-${id}.mp3`,
            fileName: "private-original.wav",
            source: { file: "/box/secret.flac", startSec: 600, endSec: 900, serviceDate: "2026-12-04" },
            ingestKey: "k",
            publicMedia: `clip-${id}.mp3`,
            ...over,
        })
    await rec(`${org}-r1`, {})
    await rec(`${org}-r2`, { title: "Shalom Rav", songId: `song-${org}-shalom`, trackId: "t1", source: { file: "f", startSec: 1200, endSec: 1300, serviceDate: "2026-12-04" } })
    await rec(`${org}-held`, { status: "held" })
    await rec(`${org}-hidden`, { status: "hidden" })
    await rec(`${org}-hidden3`, { status: "hidden", trackId: "t3", title: "Withheld Song" })
    await rec(`${org}-nomedia`, { publicMedia: undefined, title: "No public copy" })
    await rec(`${org}-teach`, { kind: "teaching", songId: undefined, trackId: undefined, title: "Sermon", speaker: "Rabbi Test", teachingKind: "sermon" })
    await rec(`${org}-heldsvc`, { serviceRecordingId: ids.held, title: "From processed service" })
    await rec(`${org}-membersvc`, { serviceRecordingId: ids.membersOnly, createdAt: ts("2026-12-08T01:00:00Z"), title: "Members take" })
    await rec(`${org}-feat`, { featured: true, createdAt: ts("2026-11-01T01:00:00Z"), serviceRecordingId: ids.service })
    return ids
}
