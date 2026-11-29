import { getStorage } from "firebase-admin/storage"
import { initAdmin } from "@/lib/firebase-admin"
import { getCandidatePaths } from "@/lib/firebase-storage"
import { logger } from "@/lib/logger"

/**
 * download_chart's way out for a chart too big to carry inline
 * (inline-file-limit.ts): a short-lived v4 signed READ URL on the library
 * object that already holds its bytes. Nothing is written; generate_gig_packet
 * signs its packets the same way and for the same ten minutes.
 *
 * Only a chart whose bytes are in Storage can be signed. A legacy chart served
 * from the Drive fallback has no Storage object, and this returns null.
 */
export const CHART_DOWNLOAD_URL_TTL_MS = 10 * 60 * 1000

export interface SignedChartDownload {
    downloadUrl: string
    expiresAt: string
    storagePath: string
}

export async function signChartDownloadUrl(
    fileId: string,
    mimeType?: string,
): Promise<SignedChartDownload | null> {
    try {
        initAdmin()
        const bucketName =
            process.env.FIREBASE_STORAGE_BUCKET ||
            process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
            `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
        const bucket = getStorage().bucket(bucketName)
        // The same id clean-up and candidate paths fetchFileById reads through.
        const cleanId = fileId.replace(/\.(pdf|xml|musicxml|mp3)$/i, "")
        for (const path of getCandidatePaths(cleanId, mimeType)) {
            const file = bucket.file(path)
            const [exists] = await file.exists()
            if (!exists) continue
            const expiresAtMs = Date.now() + CHART_DOWNLOAD_URL_TTL_MS
            const [url] = await file.getSignedUrl({ action: "read", version: "v4", expires: expiresAtMs })
            return { downloadUrl: url, expiresAt: new Date(expiresAtMs).toISOString(), storagePath: path }
        }
        return null
    } catch (err) {
        logger.warn("[mcp] download_chart could not sign a download URL", {
            fileId,
            err: err instanceof Error ? err.message : String(err),
        })
        return null
    }
}
