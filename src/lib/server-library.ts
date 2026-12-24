import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { logger } from "@/lib/logger"
import { z } from "zod"
import type { OrgId } from "@/lib/org/types"
import { inLibraryOf } from "@/lib/library/visibility" // pure helper (firebase-admin-free)
import { isJunkLibraryRow } from "@/lib/library/junk-filter" // pure (firebase-admin-free)

const LibraryFileSchema = z.object({
    id: z.string(),
    name: z.string(),
    mimeType: z.string(),
    parents: z.array(z.string()).default([]),
    modifiedTime: z.string().nullable().optional(),
    webViewLink: z.string().nullable().optional(),
    metadata: z.record(z.string(), z.any()).nullable().optional(),
    // Owning tenant and row status, so client filters on the SSR rows (the
    // recording song picker: own rows only) match the /api/library/list rows.
    orgId: z.string().optional(),
    status: z.string().optional(),
    hasSource: z.boolean().optional(),
})

export type LibraryFile = z.infer<typeof LibraryFileSchema>

// ─── Lean cached fetch (doc-import resolve hot path) ─────────────────
// Module-scoped TTL cache: 60s is long enough that resolve retries within a
// doc-import session skip the full scan, short enough that a freshly-uploaded
// chart surfaces quickly.
const LEAN_CACHE_TTL_MS = 60_000
// v11.1-03: cache keyed by org scope ("all" when unfiltered) so a crc-scoped and
// a broslaz-scoped resolve don't poison each other.
const leanCache = new Map<string, { files: LibraryFile[]; expiresAt: number }>()

/** Test helper — clears the lean-library cache so tests stay deterministic. */
export function __resetServerLibraryCache(): void {
    leanCache.clear()
}

/**
 * Lean, cached library fetch for the doc-import resolve hot path.
 *
 * Projects only the fields resolve needs (`name`, `mimeType`) via `.select()`,
 * and serves repeat calls within a 60s TTL from a module-scoped cache so a
 * resolve retry doesn't re-scan the whole `library_index` collection. Returns
 * `LibraryFile[]` directly — resolve only reads `id`/`name`/`mimeType`;
 * `parents` is filled with `[]` (it has a schema default). Never throws — an
 * internal failure returns `[]` (an empty library is usable, not a failure).
 */
export async function getServerLibraryLean(orgId?: OrgId): Promise<LibraryFile[]> {
    const cacheKey = orgId ?? "all"
    const cached = leanCache.get(cacheKey)
    if (cached && Date.now() < cached.expiresAt) {
        return cached.files
    }
    try {
        initAdmin()
        const db = getFirestore()

        const limit = 500
        let lastVisible = null
        const files: LibraryFile[] = []

        while (true) {
            let query = db.collection('library_index')
                .orderBy('name')
                // v11.1-03: project orgId too so we can host-filter when scoped
                // (phase 5: plus the visibility fields inLibraryOf reads).
                .select('name', 'mimeType', 'orgId', 'libraryOrgs', 'visibleToOrgs')
                .limit(limit)

            if (lastVisible) {
                query = query.startAfter(lastVisible)
            }

            const snapshot = await query.get()
            if (snapshot.empty) {
                break
            }

            snapshot.docs.forEach(doc => {
                const data = doc.data()
                // v11.1-03 / phase 5: host-org filter (display-only) when an org
                // is passed — the org's default library (own rows + collections
                // assigned to it).
                if (orgId && !inLibraryOf(data, orgId)) return
                // Minimal inline guard — the full LibraryFileSchema parse is
                // unnecessary for two projected fields.
                if (
                    typeof data.name === 'string' &&
                    typeof data.mimeType === 'string'
                ) {
                    files.push({
                        id: doc.id,
                        name: data.name,
                        mimeType: data.mimeType,
                        parents: [],
                    })
                } else {
                    logger.warn(
                        `Skipping malformed library document (lean): ${doc.id}`,
                    )
                }
            })

            lastVisible = snapshot.docs[snapshot.docs.length - 1]
            if (snapshot.docs.length < limit) {
                break
            }
        }

        leanCache.set(cacheKey, { files, expiresAt: Date.now() + LEAN_CACHE_TTL_MS })
        return files
    } catch (error) {
        logger.error("Lean server library fetch failed:", error)
        return []
    }
}

/**
 * Fetch the entire library index server-side.
 */
export async function getServerLibrary(orgId?: OrgId) {
    try {
        initAdmin()
        const db = getFirestore()

        const limit = 500
        let lastVisible = null
        let maxModified = ''
        const files: LibraryFile[] = []

        while (true) {
            let query = db.collection('library_index')
                .orderBy('name')
                .limit(limit)

            if (lastVisible) {
                query = query.startAfter(lastVisible)
            }

            const snapshot = await query.get()
            if (snapshot.empty) {
                break
            }

            snapshot.docs.forEach(doc => {
                const data = doc.data()
                // v11.1-03: host-org filter (display-only) when an org is passed.
                // Unfiltered when omitted → existing callers byte-identical.
                if (orgId && !inLibraryOf(data, orgId)) return
                // v11.5-04-02: hide test/junk rows from the consumer browse
                // surface (.DS_Store + audio/office artifacts, orphaned/
                // duplicate/archived cruft, test-uid uploads). Real charts pass.
                // Skipped BEFORE maxModified so junk can't bump lastModified.
                if (
                    isJunkLibraryRow({
                        name: data.name,
                        mimeType: data.mimeType,
                        status: data.status,
                        uploadedBy: data.uploadedBy,
                    })
                )
                    return
                if (data.lastSyncedAt && data.lastSyncedAt > maxModified) {
                    maxModified = data.lastSyncedAt
                }

                const parsed = LibraryFileSchema.safeParse({
                    id: doc.id,
                    name: data.name,
                    mimeType: data.mimeType,
                    parents: data.parents || [],
                    modifiedTime: data.modifiedTime || null,
                    webViewLink: data.webViewLink || null,
                    metadata: data.metadata || null,
                    ...(typeof data.orgId === 'string' && { orgId: data.orgId }),
                    ...(typeof data.status === 'string' && { status: data.status }),
                    ...(data.chartSource?.kind === 'musicxml' && { hasSource: true }),
                })

                if (parsed.success) {
                    files.push(parsed.data)
                } else {
                    logger.warn(`Skipping malformed library document: ${doc.id}`, parsed.error.issues)
                }
            })

            lastVisible = snapshot.docs[snapshot.docs.length - 1]
            if (snapshot.docs.length < limit) {
                break
            }
        }

        return {
            files,
            lastModified: maxModified || new Date().toISOString()
        }
    } catch (error) {
        logger.error("Server library fetch failed:", error)
        return { files: [], lastModified: new Date().toISOString() }
    }
}
