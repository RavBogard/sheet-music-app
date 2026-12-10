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
