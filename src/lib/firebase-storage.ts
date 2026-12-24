/**
 * Firebase Storage admin helpers.
 *
 * Used server-side to:
 * 1. Copy files from Google Drive to Firebase Storage during sync
 * 2. Serve files from Storage with CDN caching
 * 3. Check if a file already exists in Storage
 *
 * Architecture: Google Drive (intake) → Sync → Firebase Storage (serving) → CDN → Client
 */

import { initAdmin } from './firebase-admin'
import { getStorage } from 'firebase-admin/storage'
import type { OrgId } from '@/lib/org/types'

// ─── Discriminated Result Types ───

export type StorageError = { success: false; reason: 'not_found' | 'network' | 'invalid_input'; message: string }
type StorageSuccess<T> = { success: true; data: T }
export type StorageResult<T> = StorageSuccess<T> | StorageError

/**
 * Get the Firebase Storage bucket instance.
 */
function getBucket() {
    initAdmin()
    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
    return getStorage().bucket(bucketName)
}

/**
 * Path convention for library files in Storage.
 * Mirrors a flat structure keyed by Drive file ID for easy lookup.
 */
function getStoragePath(fileId: string, mimeType?: string): string {
    let ext = mimeType?.includes('pdf') ? '.pdf'
        : mimeType?.includes('xml') ? '.xml'
            : mimeType?.includes('audio') ? '.mp3'
                : ''
    
    // Prevent double extensions if the ID somehow already includes it
    if (ext && fileId.toLowerCase().endsWith(ext)) {
        ext = ''
    }
    
    return `library/${fileId}${ext}`
}

/**
 * v70-02: Storage path convention for recording audio files.
 * Recordings live under their own top-level `recordings/` prefix,
 * keyed by recording doc id — parallel to library/{fileId} for charts.
 */
export function getRecordingStoragePath(recordingId: string, ext: string): string {
    const clean = ext.replace(/^\.+/, '')           // tolerate caller passing '.mp3' or 'mp3'
    if (!clean) return `recordings/${recordingId}`
    if (recordingId.toLowerCase().endsWith(`.${clean.toLowerCase()}`)) {
        return `recordings/${recordingId}`           // no double-extension (mirrors getStoragePath guard)
    }
    return `recordings/${recordingId}.${clean}`
}

/**
 * Build the list of candidate paths for a file ID,
 * trying both the original and hyphenated variant.
 * Exported so download_chart can sign a read URL on the object it found
 * (src/lib/mcp/tools/chart-download-url.ts) instead of carrying its bytes.
 */
export function getCandidatePaths(fileId: string, mimeType?: string): string[] {
    const altFileId = fileId.replace(/_/g, '-')
    const fileIdsToTry = fileId === altFileId ? [fileId] : [fileId, altFileId]

    // Some systems prefix manual uploads with 'upload-' while others don't.
    // Try both variants to be absolutely sure we find the file.
    const expandedIds = new Set<string>()
    for (const id of fileIdsToTry) {
        expandedIds.add(id)
        if (!id.startsWith('upload-')) expandedIds.add(`upload-${id}`)
        if (id.startsWith('upload-')) expandedIds.add(id.replace('upload-', ''))
    }

    const paths: string[] = []
    for (const id of Array.from(expandedIds)) {
        if (mimeType) {
            paths.push(getStoragePath(id, mimeType))
        } else {
            paths.push(getStoragePath(id))
            paths.push(getStoragePath(id, 'pdf'))
            paths.push(getStoragePath(id, 'xml'))
            paths.push(getStoragePath(id, 'audio'))
        }
    }
    return paths
}

/**
 * Check if a file exists in Firebase Storage.
 */
export async function fileExistsInStorage(fileId: string, mimeType?: string): Promise<StorageResult<boolean>> {
    try {
        const bucket = getBucket()
        const paths = getCandidatePaths(fileId, mimeType)

        for (const path of paths) {
            const [exists] = await bucket.file(path).exists()
            if (exists) return { success: true, data: true }
        }
        return { success: true, data: false }
    } catch (err) {
        return { success: false, reason: 'network', message: (err as Error).message || 'Storage check failed' }
    }
}

/**
 * Upload a file buffer to Firebase Storage.
 * Returns the public/signed URL for serving.
 * Throws on error (callers already handle throws).
 *
 * Multi-tenant phase 2 (W11): `orgId` (required) is written to the object's
 * custom metadata (`metadata.metadata.orgId`) so storage rules and later
 * phases can scope `library/**` objects by tenant.
 */
export async function uploadToStorage(
    fileId: string,
    buffer: Buffer,
    mimeType: string = 'application/pdf',
    orgId: OrgId,
): Promise<string> {
    const bucket = getBucket()
    const path = getStoragePath(fileId, mimeType)
    const file = bucket.file(path)

    await file.save(buffer, {
        metadata: {
            contentType: mimeType,
            cacheControl: 'public, max-age=86400, s-maxage=604800', // 1 day browser, 7 days CDN
            metadata: {
                driveFileId: fileId,
                uploadedAt: new Date().toISOString(),
                orgId,
            }
        }
    })

    const bucketName = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
    return `gs://${bucketName}/${path}`
}

/**
 * Get the public URL for a file in Storage.
 * Returns discriminated result distinguishing not_found from network errors.
 */
export async function getStorageUrl(fileId: string, mimeType?: string): Promise<StorageResult<string>> {
    try {
        const bucket = getBucket()
        const paths = getCandidatePaths(fileId, mimeType)

        for (const path of paths) {
            const file = bucket.file(path)
            const [exists] = await file.exists()
            if (exists) {
                const bucketName = process.env.FIREBASE_STORAGE_BUCKET || process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
                return { success: true, data: `gs://${bucketName}/${path}` }
            }
        }

        return { success: false, reason: 'not_found', message: `File ${fileId} not found in storage` }
    } catch (err) {
        return { success: false, reason: 'network', message: (err as Error).message || 'Storage URL lookup failed' }
    }
}

/**
 * Download a file from Storage as a Buffer.
 * Returns discriminated result distinguishing not_found from network errors.
 * When mimeType is unknown, tries common extensions.
 */
export async function downloadFromStorage(fileId: string, mimeType?: string): Promise<StorageResult<{ buffer: Buffer; contentType: string }>> {
    try {
        const bucket = getBucket()
        const paths = getCandidatePaths(fileId, mimeType)

        for (const path of paths) {
            const file = bucket.file(path)
            const [exists] = await file.exists()
            if (exists) {
                const [buffer] = await file.download()
                const [metadata] = await file.getMetadata()
                return {
                    success: true,
                    data: {
                        buffer: Buffer.from(buffer),
                        contentType: metadata.contentType || 'application/pdf'
                    }
                }
            }
        }

        return { success: false, reason: 'not_found', message: `File ${fileId} not found in storage` }
    } catch (err) {
        return { success: false, reason: 'network', message: (err as Error).message || 'Storage download failed' }
    }
}

/**
 * v70-03: Upload a recording audio buffer to its `recordings/{id}.{ext}` path.
 * Recordings-specific — does NOT reuse uploadToStorage/getStoragePath, which
 * hardcode the `library/` prefix. Returns the storage path written.
 */
export async function uploadRecordingToStorage(
    recordingId: string,
    buffer: Buffer,
    mimeType: string,
    ext: string,
): Promise<string> {
    const bucket = getBucket()
    const path = getRecordingStoragePath(recordingId, ext)
    await bucket.file(path).save(buffer, {
        metadata: {
            contentType: mimeType,
            cacheControl: 'public, max-age=86400, s-maxage=604800',
            metadata: {
                recordingId,
                uploadedAt: new Date().toISOString(),
            },
        },
    })
    return path
}

/**
 * A chart's source: the MusicXML read from (or kept beside) a PDF chart. It
 * lives under `library/sources/` so the library Storage rules cover it, and
 * is written and read by exact path, never by the fileId path-guessing above.
 */
export function getChartSourceStoragePath(fileId: string): string {
    return `library/sources/${fileId}.musicxml`
}

export async function uploadChartSourceToStorage(fileId: string, buffer: Buffer, orgId: string): Promise<string> {
    const bucket = getBucket()
    const path = getChartSourceStoragePath(fileId)
    await bucket.file(path).save(buffer, {
        metadata: {
            contentType: "application/vnd.recordare.musicxml+xml",
            cacheControl: "private, max-age=0",
            metadata: { sourceOf: fileId, orgId, uploadedAt: new Date().toISOString() },
        },
    })
    return path
}

/**
 * 2026-05-15 — read-verify the size of a Storage object at an exact path.
 * Returns the byte count if present, null if missing or on any error.
 * Used by processChartUpload's atomic-guard to confirm the Storage write
 * actually persisted bytes before proceeding to the Firestore writes.
 */
export async function getStorageObjectSize(
    path: string,
): Promise<number | null> {
    try {
        const bucket = getBucket()
        const file = bucket.file(path)
        const [exists] = await file.exists()
        if (!exists) return null
        const [meta] = await file.getMetadata()
        const size = Number(meta.size || 0)
        return Number.isFinite(size) ? size : null
    } catch {
        return null
    }
}

/**
 * storage-phase2 (Storage→Drive byte-mirror). Resolve a library `fileId` to
 * its Storage object's content MD5 (base64, as GCS stores it in `md5Hash`),
 * byte size, and the exact path — WITHOUT downloading the bytes. The backup
 * cron compares this md5 (base64→hex) against the Drive mirror's
 * `md5Checksum` to decide create / skip / update, so a steady-state run does
 * zero downloads. Returns null when no candidate path holds the object (or on
 * error); the `path` lets the caller download via downloadFromStoragePath.
 */
export async function getStorageObjectMd5(
    fileId: string,
    mimeType?: string,
): Promise<{ md5Base64: string; size: number; path: string } | null> {
    try {
        const bucket = getBucket()
        const paths = getCandidatePaths(fileId, mimeType)
        for (const path of paths) {
            const file = bucket.file(path)
            const [exists] = await file.exists()
            if (!exists) continue
            const [meta] = await file.getMetadata()
            const size = Number(meta.size || 0)
            return {
                md5Base64: typeof meta.md5Hash === 'string' ? meta.md5Hash : '',
                size: Number.isFinite(size) ? size : 0,
                path,
            }
        }
        return null
    } catch {
        return null
    }
}

/**
 * 2026-05-15 — compensating-delete for a Storage object at an exact path.
 * Used by processChartUpload's atomic-guard when a downstream Firestore
 * write fails — rolls back the Storage blob so no reverse orphan stays.
 */
export async function deleteStorageObjectAtPath(path: string): Promise<void> {
    const bucket = getBucket()
    await bucket.file(path).delete()
}

/**
 * v70-03: Download a file from Storage at an EXACT known path.
 * Unlike downloadFromStorage (which takes a fileId and guesses library/ paths),
 * recordings docs already carry their exact `storagePath` — so this does a
 * direct read with no path-guessing.
 */
export async function downloadFromStoragePath(
    path: string,
): Promise<StorageResult<{ buffer: Buffer; contentType: string }>> {
    try {
        const bucket = getBucket()
        const file = bucket.file(path)
        const [exists] = await file.exists()
        if (!exists) {
            return { success: false, reason: 'not_found', message: `File ${path} not found in storage` }
        }
        const [buffer] = await file.download()
        const [metadata] = await file.getMetadata()
        return {
            success: true,
            data: {
                buffer: Buffer.from(buffer),
                contentType: metadata.contentType || 'application/octet-stream',
            },
        }
    } catch (err) {
        return { success: false, reason: 'network', message: (err as Error).message || 'Storage download failed' }
    }
}

export interface ExactStorageDownload {
    buffer: Buffer
    contentType: string
    generation: string
    sizeBytes: number
}

/**
 * Read one immutable GCS generation at an exact, already-authorized path.
 *
 * Public serving must never use the candidate-path resolver: that resolver is
 * deliberately fuzzy for private legacy recovery.  Here we inspect metadata
 * first, reject the wrong generation/MIME/size before opening a stream, then
 * enforce the same byte ceiling while consuming the provider stream.  The
 * generation is also attached to the File handle and its request precondition,
 * so an overwrite between metadata and download cannot substitute new bytes.
 */
export async function downloadExactStorageGeneration(args: {
    path: string
    generation: string
    contentType: string
    expectedSizeBytes: number
    maxBytes: number
}): Promise<StorageResult<ExactStorageDownload>> {
    try {
        if (
            !args.path ||
            !/^[1-9][0-9]*$/.test(args.generation) ||
            !Number.isSafeInteger(args.expectedSizeBytes) ||
            args.expectedSizeBytes <= 0 ||
            !Number.isSafeInteger(args.maxBytes) ||
            args.maxBytes <= 0 ||
            args.expectedSizeBytes > args.maxBytes
        ) {
            return {
                success: false,
                reason: 'invalid_input',
                message: 'Invalid exact-generation download contract',
            }
        }

        const bucket = getBucket()
        const file = bucket.file(args.path, {
            generation: args.generation,
            preconditionOpts: { ifGenerationMatch: args.generation },
        })
        const [metadata] = await file.getMetadata()
        const generation = String(metadata.generation ?? '')
        const sizeBytes = Number(metadata.size)
        const contentType = (metadata.contentType ?? '').split(';', 1)[0]!.trim().toLowerCase()
        if (
            generation !== args.generation ||
            !Number.isSafeInteger(sizeBytes) ||
            sizeBytes !== args.expectedSizeBytes ||
            sizeBytes <= 0 ||
            sizeBytes > args.maxBytes ||
            contentType !== args.contentType
        ) {
            return {
                success: false,
                reason: 'invalid_input',
                message: 'Exact storage metadata does not match publication manifest',
            }
        }

        const chunks: Buffer[] = []
        let total = 0
        const stream = file.createReadStream({ validation: 'crc32c' })
        for await (const raw of stream) {
            const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as Uint8Array)
            total += chunk.byteLength
            if (total > args.maxBytes || total > args.expectedSizeBytes) {
                stream.destroy(new Error('Exact storage object exceeded byte limit'))
                return {
                    success: false,
                    reason: 'invalid_input',
                    message: 'Exact storage object exceeded byte limit',
                }
            }
            chunks.push(chunk)
        }
        if (total !== args.expectedSizeBytes) {
            return {
                success: false,
                reason: 'invalid_input',
                message: 'Exact storage object size changed during download',
            }
        }
        return {
            success: true,
            data: {
                buffer: Buffer.concat(chunks, total),
                contentType,
                generation,
                sizeBytes,
            },
        }
    } catch (err) {
        const code = (err as { code?: number | string } | null)?.code
        return {
            success: false,
            reason: code === 404 ? 'not_found' : 'network',
            message: (err as Error).message || 'Exact storage download failed',
        }
    }
}
