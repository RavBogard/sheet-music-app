import "server-only"

import { getStorage, initAdmin } from "@/lib/firebase-admin"

/**
 * Service recording: the two media buckets, reached with the server's own
 * credentials. The recorder never holds a Google credential: it gets one
 * resumable-session URI per object.
 *
 * SERVICE_MEDIA_PRIVATE_BUCKET holds stems, masters and everything not yet
 * released (uniform access, no public access). SERVICE_MEDIA_PUBLIC_BUCKET is
 * for released public media; nothing in slice A1 writes to it.
 * Both are optional in the env schema; routes answer 503 when unset.
 */

export function privateMediaBucket(): string | null {
    const v = process.env.SERVICE_MEDIA_PRIVATE_BUCKET?.trim()
    return v ? v.replace(/^gs:\/\//, "") : null
}

export function publicMediaBucket(): string | null {
    const v = process.env.SERVICE_MEDIA_PUBLIC_BUCKET?.trim()
    return v ? v.replace(/^gs:\/\//, "") : null
}

export interface ResumableInit {
    bucket: string
    object: string
    contentType: string
    storageClass: string
    /** Exact byte count. Sent as X-Upload-Content-Length: GCS refuses any other size. */
    size: number
    /** base64 big-endian CRC32C; GCS refuses the finished upload if it differs. */
    crc32c: string
    custom: Record<string, string>
}

/**
 * Starts a GCS resumable upload session that can only CREATE the object
 * (ifGenerationMatch: 0), so a session can never overwrite stored audio, and
 * only with exactly the declared number of bytes.
 */
export async function startResumableUpload(init: ResumableInit): Promise<string> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const file = getStorage().bucket(init.bucket).file(init.object)
    const [uri] = await file.createResumableUpload({
        metadata: {
            contentType: init.contentType,
            // The library moves this into the X-Upload-Content-Length header of the
            // session-creating request (@google-cloud/storage 7.19,
            // resumable-upload.js createURIAsync), which binds the session to it.
            contentLength: init.size,
            storageClass: init.storageClass,
            crc32c: init.crc32c,
            metadata: init.custom,
        },
        preconditionOpts: { ifGenerationMatch: 0 },
    })
    return uri
}

export interface StoredObject {
    size: number
    crc32c: string | null
    generation: string | null
}

export async function statObject(bucket: string, object: string): Promise<StoredObject | null> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const file = getStorage().bucket(bucket).file(object)
    const [exists] = await file.exists()
    if (!exists) return null
    const [meta] = await file.getMetadata()
    return {
        size: Number(meta.size ?? -1),
        crc32c: typeof meta.crc32c === "string" ? meta.crc32c : null,
        generation: meta.generation !== undefined ? String(meta.generation) : null,
    }
}

/** Deletes exactly the generation that was checked, when known. */
export async function deleteObject(bucket: string, object: string, generation: string | null): Promise<void> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const file = getStorage().bucket(bucket).file(object)
    await file.delete({
        ignoreNotFound: true,
        ...(generation ? { ifGenerationMatch: Number(generation) } : {}),
    })
}

/**
 * Copies a private object to the public bucket under `name` (slice C2). The
 * name is chosen by the release step (unguessable, checked against the
 * public-name rule); the source is a stored object name, never a client path.
 * Copying to the same name again (a retried release) writes the same bytes.
 * Cached for an hour only: an unpublished copy is deleted, and caches must
 * stop serving it soon after.
 */
export const PUBLIC_COPY_CACHE_CONTROL = "public, max-age=3600"

export async function copyToPublic(fromBucket: string, object: string, toBucket: string, name: string, contentType: string): Promise<void> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const storage = getStorage()
    await storage
        .bucket(fromBucket)
        .file(object)
        .copy(storage.bucket(toBucket).file(name), { contentType, cacheControl: PUBLIC_COPY_CACHE_CONTROL })
}

/** The first `bytes` bytes of a stored object (to check what it is before it is published). */
export async function readObjectHead(bucket: string, object: string, bytes: number): Promise<Uint8Array> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const [buf] = await getStorage()
        .bucket(bucket)
        .file(object)
        .download({ start: 0, end: bytes - 1 })
    return new Uint8Array(buf)
}

/** A whole small object (slice D2: a service's peaks file), or null when it is missing or larger than `maxBytes`. */
export async function readSmallObject(bucket: string, object: string, maxBytes: number): Promise<Uint8Array | null> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    const file = getStorage().bucket(bucket).file(object)
    const [exists] = await file.exists()
    if (!exists) return null
    const [meta] = await file.getMetadata()
    if (!(Number(meta.size ?? Infinity) <= maxBytes)) return null
    const [buf] = await file.download()
    return buf.length <= maxBytes ? new Uint8Array(buf) : null
}

/** A V4 signed read URL for a private object, valid `ttlMs`. GCS serves byte ranges on it. */
export async function signedReadUrl(bucket: string, object: string, ttlMs: number, opts: { downloadName?: string } = {}): Promise<string> {
    if (!initAdmin()) throw new Error("firebase admin not initialised")
    // A download name (slice D2 stems) is a fixed `ch07.flac`-style word, never a path.
    const name = opts.downloadName && /^[a-z0-9-]{1,40}\.[a-z0-9]{1,8}$/.test(opts.downloadName) ? opts.downloadName : null
    const [url] = await getStorage()
        .bucket(bucket)
        .file(object)
        .getSignedUrl({ version: "v4", action: "read", expires: Date.now() + ttlMs, ...(name ? { responseDisposition: `attachment; filename="${name}"` } : {}) })
    return url
}
