/**
 * Save chart sources (the MusicXML stored beside a PDF chart) on this device
 * ahead of time, so live view opens without a connection. Best-effort and
 * quiet: it runs after the PDFs are saved, one small file at a time, and a
 * failure leaves the PDF as the chart, exactly as before.
 *
 * The viewer reads the same store under the same key (`source:<fileId>`).
 */
import { hasFile, putFile } from "@/lib/offline-idb"

export const sourceCacheKey = (fileId: string) => `source:${fileId}`

export async function prefetchChartSources(
    fileIds: readonly string[],
    opts: { fetchImpl?: typeof fetch; refresh?: boolean } = {},
): Promise<{ saved: number; skipped: number; failed: number }> {
    const doFetch = opts.fetchImpl ?? fetch
    let saved = 0
    let skipped = 0
    let failed = 0
    for (const id of fileIds) {
        if (typeof navigator !== "undefined" && navigator.onLine === false) break
        try {
            if (!opts.refresh && (await hasFile(sourceCacheKey(id)))) {
                skipped++
                continue
            }
            const res = await doFetch(`/api/library/source/${id}`)
            if (!res.ok) {
                failed++
                continue
            }
            const blob = await res.blob()
            if (blob.size === 0) {
                failed++
                continue
            }
            await putFile(sourceCacheKey(id), blob)
            saved++
        } catch {
            failed++
        }
    }
    return { saved, skipped, failed }
}
