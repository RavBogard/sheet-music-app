import crypto from "crypto"
import { PDFDocument, StandardFonts, rgb } from "pdf-lib"
import { stagePageForPacket } from "@/lib/stage/sheet-service"
import { getStorage } from "firebase-admin/storage"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { fetchFileById } from "@/lib/file-fetcher"
import { getTracksForSetlist } from "@/lib/server-tracks"
import { richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { logger } from "@/lib/logger"
import { renderTextChartToPdf } from "@/lib/pdf/text-chart-pdf"
import { renderServiceSheetPdf } from "@/lib/pdf/service-sheet-pdf"
import { pdfI18nForOrg } from "@/lib/pdf/pdf-i18n-server"
import { getRegistryEntry } from "@/lib/books/registry"
import { isPrintRowMode, type PrintRowMode } from "@/lib/print/row-mode"
import { rowOrg } from "@/lib/org/membership"
import { visibleTo } from "@/lib/library/visibility"
import { orgString } from "@/lib/org/strings"
import { readTenantRole } from "@/lib/org/access"
import type { OrgId } from "@/lib/org/types"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import { MCP_INLINE_FILE_MAX_BYTES, MCP_INLINE_FILE_MAX_LABEL } from "@/lib/mcp/tools/inline-file-limit"
import { signChartDownloadUrl } from "@/lib/mcp/tools/chart-download-url"
import { assertEditor } from "@/lib/mcp/server-tracks-write"
import { buildContactPartPdf, readContactPart, type ContactPartInfo } from "./contact-part"

/**
 * MCP chart-download tool — return one chart's bytes (base64) + mimeType so
 * Claude Desktop can save or print it. Wraps the same `fetchFileById` path
 * the in-app file proxy / print pipeline use; Firebase Storage primary,
 * Google Drive fallback for legacy entries (`hasBrowserFetchMetadata`
 * heuristic intentionally allows public-read per Daniel's chart-access
 * policy — chart bytes are not security-sensitive).
 *
 * Auth model: any authenticated MCP token-holder may download. Per the
 * chart-access policy ([[feedback_chart_access_policy]] in auto-memory),
 * charts are intentionally accessible — there's no role gate beyond
 * "authenticated MCP request".
 *
 * Rate limit: `api` tier (60/min). Trusted leaders (admin / band_leader)
 * bypass — David Lazaroff bulk-downloading for a gig packet shouldn't get
 * 429'd. See [[feedback_admin_rate_limit_bypass]].
 */

// Cycle-2 REG-001b: download_chart returns the canonical rich envelope.
// generate_gig_packet uses its own rich shape (GigPacketErrorEnvelope) for
// the extra `sizeBytes` / `storagePath` context fields below.

/** The most raw bytes returned inline as base64. It was 20 MB, but one MCP
 *  response cannot carry more than about 4.5 MB (inline-file-limit.ts), so a
 *  chart over ~3.3 MB answered with a dead call. Above this a chart whose
 *  bytes are in Storage comes back as a 10-minute signed URL instead; a legacy
 *  Drive-only chart is refused with a reason. */
export const DOWNLOAD_CHART_MAX_BYTES = MCP_INLINE_FILE_MAX_BYTES

export interface DownloadChartArgs {
    fileId: string
}

interface DownloadChartCommon {
    ok: true
    fileId: string
    title: string
    fileName: string | null
    mimeType: string
    sizeBytes: number
    source: "firebase-storage" | "google-drive-fallback"
}

export type DownloadChartResult =
    | (DownloadChartCommon & { delivery: "inline"; contentBase64: string })
    | (DownloadChartCommon & { delivery: "signed_url"; downloadUrl: string; expiresAt: string })

// Exported so generate_service_sheet (service-sheet.ts) can reuse the exact
// same trusted-leader lookup + rate-limit-bypass logic instead of a second
// implementation.
export async function readLeaderRole(
    db: FirebaseFirestore.Firestore,
    uid: string,
    // Multi-tenant P2: the role in the token tenant.
    org: OrgId,
): Promise<"admin" | "band_leader" | "other"> {
    const role = await readTenantRole(db, uid, org)
    if (role === "admin") return "admin"
    if (role === "band_leader") return "band_leader"
    return "other"
}

export async function downloadChart(
    uid: string,
    args: DownloadChartArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<DownloadChartResult | RichErrorEnvelope> {
    if (!args.fileId?.trim())
        return richError(
            "invalid_argument",
            "fileId must be a non-empty string.",
            { field: "fileId" },
        )

    initAdmin()
    const db = getFirestore()

    const role = await readLeaderRole(db, uid, org)
    const bypass = role === "admin" || role === "band_leader"

    const limited = await checkUserRateLimit(uid, "api", { bypass })
    if (limited)
        return richError("rate_limited", limited.error, undefined, "Retry after the cooldown window.")

    const indexRef = db.collection("library_index").doc(args.fileId)
    const indexSnap = await indexRef.get()
    // Phase 5: the caller may download a chart it can SEE (its own, or one
    // another tenant shares with it). Any other row answers exactly like a
    // missing one, so a cross-tenant fileId learns nothing.
    if (!indexSnap.exists || !visibleTo(indexSnap.data() as Record<string, unknown>, org))
        return richError(
            "chart_not_found",
            `Chart '${args.fileId}' was not found in library_index.`,
            { fileId: args.fileId },
            "Verify the fileId via list_library / search_library.",
        )
    const indexData = indexSnap.data() as Record<string, unknown>

    const title =
        (typeof indexData.name === "string" && indexData.name) ||
        (typeof indexData.title === "string" && indexData.title) ||
        args.fileId
    const indexMimeHint =
        typeof indexData.mimeType === "string" ? indexData.mimeType : undefined
    const indexFileName =
        typeof indexData.fileName === "string" ? indexData.fileName : null

    let fetched
    try {
        fetched = await fetchFileById(args.fileId, indexMimeHint)
    } catch (err) {
        logger.warn("[mcp] download_chart fetch threw", {
            fileId: args.fileId,
            err: err instanceof Error ? err.message : err,
        })
        return richError(
            "fetch_failed",
            "Failed to fetch chart bytes.",
            { fileId: args.fileId },
            "Retry; if the failure persists the underlying Storage / Drive blob may be unavailable.",
        )
    }
    if (!fetched) {
        return richError(
            "chart_bytes_missing",
            "Chart file not found in Storage or Drive — the library entry exists but the underlying bytes are missing.",
            { fileId: args.fileId },
            "Re-upload the chart via upload_chart / import_chart_from_drive.",
        )
    }

    if (fetched.buffer.byteLength > DOWNLOAD_CHART_MAX_BYTES) {
        // Too big for one MCP response. Hand back a short-lived signed URL on
        // the Storage object instead of bytes (nothing is written).
        const signed =
            fetched.source === "firebase-storage" ? await signChartDownloadUrl(args.fileId, indexMimeHint) : null
        if (signed) {
            logger.info("[mcp] chart download signed", { fileId: args.fileId, size: fetched.buffer.byteLength })
            return {
                ok: true,
                fileId: args.fileId,
                title,
                fileName: indexFileName,
                mimeType: fetched.contentType,
                sizeBytes: fetched.buffer.byteLength,
                source: fetched.source,
                delivery: "signed_url",
                downloadUrl: signed.downloadUrl,
                expiresAt: signed.expiresAt,
            }
        }
        return richError(
            "chart_too_large",
            `Chart is ${fetched.buffer.byteLength} bytes — exceeds the ${DOWNLOAD_CHART_MAX_BYTES}-byte (${MCP_INLINE_FILE_MAX_LABEL}) inline download cap, and it has no Storage copy to sign a download link for.`,
            {
                fileId: args.fileId,
                sizeBytes: fetched.buffer.byteLength,
                maxBytes: DOWNLOAD_CHART_MAX_BYTES,
            },
            "Open the chart in the app's library, or bond it to a setlist row and call generate_gig_packet, which returns a signed download link.",
        )
    }

    logger.info("[mcp] chart downloaded", {
        fileId: args.fileId,
        size: fetched.buffer.byteLength,
        source: fetched.source,
    })

    return {
        ok: true,
        fileId: args.fileId,
        title,
        fileName: indexFileName,
        mimeType: fetched.contentType,
        delivery: "inline",
        contentBase64: fetched.buffer.toString("base64"),
        sizeBytes: fetched.buffer.byteLength,
        source: fetched.source,
    }
}

/* ─────────────────────────────────────────────────────────────────────────
 * generate_gig_packet — CF2-C
 *
 * Assemble a setlist's bonded charts into one merged PDF the band can print.
 * Without this, Daniel still has to fall back to the in-app gig-packet print
 * flow every Friday. Wraps the same `fetchFileById` path download_chart uses
 * (Storage primary, Drive fallback). Per-track type routing:
 *
 *   - application/pdf            → copyPages into the merged doc
 *   - image/jpeg | image/png     → embedded as a full letter-size page
 *   - image/heic | image/heif    → appendix entry (server normally converts
 *                                  HEIC → JPEG at upload time; a raw HEIC at
 *                                  packet time means the conversion was
 *                                  skipped, so direct embed isn't safe)
 *   - text/plain (scraped chord) → rendered as monospaced Courier pages
 *   - musicxml / musescore       → appendix entry (rendering not cheap)
 *   - other / unknown            → appendix entry with the content type
 *
 * Auth: any authenticated MCP token-holder may generate — charts are
 * intentionally public per [[feedback_chart_access_policy]]. Rate-limit on
 * the `api` tier with trusted-leader bypass (admin / band_leader).
 *
 * Response shape (cycle-1 F-012 fix): the merged PDF is written to Firebase
 * Storage at `gig-packets/{setlistId}/{ts}-{nonce}.pdf` and a short-lived
 * (10-minute) v4 signed read URL is returned. The previous inline base64
 * shape blew past the ~25KB MCP wire/token budget (228KB base64 for a real
 * Friday packet) — the calling agent literally couldn't see the bytes.
 * Mirrors `request_chart_upload_url`'s pattern in the inverse direction.
 *
 * 20 MB output cap on the merged PDF to bound Storage object size + the
 * agent's eventual download. If the merged document exceeds the cap the
 * tool errors with a hint to print sections separately or use download_chart
 * for individual files.
 *
 * The Storage blob has no automatic cleanup — bucket lifecycle policy is the
 * long-tail GC, same posture as `upload-sessions/` staged blobs. Each
 * generation produces a fresh nonce'd path, so re-runs don't clobber.
 * ───────────────────────────────────────────────────────────────────────── */

export const GIG_PACKET_MAX_BYTES = 20 * 1024 * 1024

/** Signed-URL TTL for the gig-packet download. 10 minutes matches the
 *  request_chart_upload_url upload-URL TTL — enough time for an agent to
 *  pipeline a follow-up read, short enough that a leaked URL expires fast. */
export const GIG_PACKET_SIGNED_URL_TTL_MS = 10 * 60 * 1000

const GIG_PACKET_STORAGE_PREFIX = "gig-packets"

// Exported so generate_service_sheet (service-sheet.ts) reuses the same
// bucket resolution instead of a second `FIREBASE_STORAGE_BUCKET` reader.
export function gigPacketBucket() {
    const bucketName =
        process.env.FIREBASE_STORAGE_BUCKET ||
        process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET ||
        `${process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID}.firebasestorage.app`
    return getStorage().bucket(bucketName)
}

function gigPacketStoragePath(setlistId: string): string {
    const nonce = crypto.randomUUID().slice(0, 8)
    return `${GIG_PACKET_STORAGE_PREFIX}/${setlistId}/${Date.now()}-${nonce}.pdf`
}

/** Test-only override of the output cap. Constructing a real >20 MB merged
 *  PDF in an emulator test is prohibitively slow (PDF deflate compresses
 *  most inputs by ~50%, and pdf-lib page generation is not fast), so the
 *  oversize-cap test lowers the threshold instead of inflating the input.
 *  Production code never sets this; the registered MCP tool calls the
 *  zero-arg form which uses the real cap. */
let _gigPacketMaxBytesOverride: number | null = null
export function _setGigPacketMaxBytesForTest(n: number | null): void {
    _gigPacketMaxBytesOverride = n
}

export interface GenerateGigPacketArgs {
    setlistId: string
    /**
     * Which rows the packet carries. Default `music` — this is the band's
     * paper, and twenty spoken liturgy rows between charts is noise on a
     * music stand.
     *
     * `full` and `both` both prepend the rabbi's order of service, every row
     * with its page, ahead of the charts. They are the same document here and
     * that is deliberate rather than an oversight: in a gig packet the charts
     * ARE the music section, so a third form would differ from `full` only by
     * repeating the running order twice. The response says which sections it
     * actually produced.
     */
    rows?: PrintRowMode
    /**
     * BET-5 (TF-09): build one saved contact's part instead of the band
     * packet, transposed by the contact's `transposition`. Returns a link for
     * the leader; nothing is sent.
     */
    contactId?: string
}

/** BET-5: a sub's transposed part (generate_gig_packet with `contactId`). */
export interface GenerateContactPartResult {
    ok: true
    downloadUrl: string
    expiresAt: string
    storagePath: string
    sizeBytes: number
    setlistTitle: string
    packetTitle: string
    part: ContactPartInfo
    trackCount: number
    appendedCount: number
    transposedCount: number
    omitted: Array<{ title: string; fileId?: string; reason: string }>
}

export interface MissingChartEntry {
    trackId: string
    title: string
    fileId: string
    reason: string
}

export interface GenerateGigPacketResult {
    ok: true
    /** Short-lived (10-minute) v4 signed read URL to the merged PDF in
     *  Firebase Storage. Agent should download promptly — re-call this tool
     *  to mint a fresh URL after expiry. */
    downloadUrl: string
    /** ISO timestamp at which `downloadUrl` stops working. */
    expiresAt: string
    /** Storage object path. Stable across re-calls only if the same nonce
     *  is reused — each generate_gig_packet call writes a fresh blob, so
     *  the path differs per call. Exposed for diagnostics / manual access. */
    storagePath: string
    sizeBytes: number
    pageCount: number
    /** Which rows were asked for, and the sections actually produced. */
    rows: PrintRowMode
    sections: Array<"order" | "charts">
    /** Source setlist name (e.g. "5/15 -- Shir Shabbat"). */
    setlistTitle: string
    /** PDF document title — matches the embedded PDF /Title metadata. */
    packetTitle: string
    trackCount: number
    bondedCount: number
    appendedCount: number
    missingCharts: MissingChartEntry[]
    /** Present (true) when the setlist's stage plan added a stage page. */
    stagePage?: true
}

export async function generateGigPacket(
    uid: string,
    args: GenerateGigPacketArgs & { contactId?: undefined },
    org?: OrgId,
): Promise<GenerateGigPacketResult | RichErrorEnvelope>
export async function generateGigPacket(
    uid: string,
    args: GenerateGigPacketArgs,
    org?: OrgId,
): Promise<GenerateGigPacketResult | GenerateContactPartResult | RichErrorEnvelope>
export async function generateGigPacket(
    uid: string,
    args: GenerateGigPacketArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<GenerateGigPacketResult | GenerateContactPartResult | RichErrorEnvelope> {
    if (!args.setlistId?.trim()) {
        return richError(
            "invalid_argument",
            "setlistId must be a non-empty string.",
            { field: "setlistId" },
        )
    }

    initAdmin()
    const db = getFirestore()

    const role = await readLeaderRole(db, uid, org)
    const bypass = role === "admin" || role === "band_leader"

    const limited = await checkUserRateLimit(uid, "api", { bypass })
    if (limited) {
        return richError(
            "rate_limited",
            limited.error,
            undefined,
            "Retry after the cooldown window.",
        )
    }

    const setlistDoc = await db.collection("setlists").doc(args.setlistId).get()
    if (!setlistDoc.exists) {
        return richError(
            "setlist_not_found",
            "Setlist not found",
            { setlistId: args.setlistId },
            "Confirm the setlistId with list_setlists; pass the `id` field exactly.",
        )
    }
    const setlistData = setlistDoc.data() as Record<string, unknown>
    // Another tenant's setlist reads exactly as a missing one (as get_setlist).
    if (rowOrg(setlistData.orgId) !== org) {
        return richError(
            "setlist_not_found",
            "Setlist not found",
            { setlistId: args.setlistId },
            "Confirm the setlistId with list_setlists; pass the `id` field exactly.",
        )
    }
    const setlistTitle =
        (typeof setlistData.name === "string" && setlistData.name) || args.setlistId

    if (args.contactId !== undefined) {
        return generateContactPart(db, uid, org, args.setlistId, args.contactId, setlistData, setlistTitle)
    }

    const tracks = await getTracksForSetlist(db, args.setlistId, setlistData)
    const bondedTracks = tracks.filter((t) => {
        const fid = (t as Record<string, unknown>).fileId
        return typeof fid === "string" && fid.length > 0
    })

    if (bondedTracks.length === 0) {
        return richError(
            "no_bonded_charts",
            "No bonded charts on this setlist — every track is either a non-song row (header/reading/etc) or has no chart bound.",
            { setlistId: args.setlistId, errorCode: 400 },
            "Bond charts to the song rows first (add_track_to_setlist with a fileId, or swap_chart on existing rows), then retry generate_gig_packet.",
        )
    }

    const mode: PrintRowMode = isPrintRowMode(args.rows) ? args.rows : "music"
    const sections: Array<"order" | "charts"> = mode === "music"
        ? ["charts"]
        : ["order", "charts"]

    const packetTitle = `${setlistTitle} — Gig Packet`
    const mergedPdf = await PDFDocument.create()
    mergedPdf.setTitle(packetTitle)
    // Multi-tenant phase 1: the setlist's tenant (crc and brotherslazaroff:
    // "CRC Music Books gig packet"; BL now has its own).
    mergedPdf.setSubject(orgString(rowOrg(setlistData.orgId), "print.packetSubject"))
    // Multi-tenant phase 7: the packet's PDF labels in the setlist tenant's
    // language (the MCP response stays English). CRC/BL: English, unchanged.
    const pdfI18n = await pdfI18nForOrg(rowOrg(setlistData.orgId))

    // The order of service, ahead of the charts, when asked for. Rendered by
    // the rabbi-sheet renderer so the two documents cannot drift apart: one
    // layout, one place to fix it. A failure here costs the order pages and
    // never the packet — the band's charts are the thing that must arrive.
    if (sections.includes("order")) {
        try {
            const orderBytes = await renderServiceSheetPdf({
                setlistName: setlistTitle,
                bookTitle: typeof setlistData.book === "string"
                    ? getRegistryEntry(setlistData.book)?.title
                    : undefined,
                book: typeof setlistData.book === "string" ? setlistData.book : undefined,
                sectionLabel: pdfI18n.t("pdf.serviceSheet.sectionOrder"),
                i18n: pdfI18n,
                tracks: tracks.map((t) => {
                    const row = t as unknown as Record<string, unknown>
                    return {
                        id: t.id,
                        title: typeof row.title === "string" ? row.title : undefined,
                        type: typeof row.type === "string" ? row.type : undefined,
                        performer: typeof row.performer === "string" ? row.performer : undefined,
                        leadMusician:
                            typeof row.leadMusician === "string" ? row.leadMusician : undefined,
                        liturgyRef:
                            row.liturgyRef && typeof row.liturgyRef === "object"
                                ? (row.liturgyRef as {
                                      book: string
                                      unitId?: string
                                      folio: number
                                  })
                                : undefined,
                    }
                }),
            })
            const src = await PDFDocument.load(orderBytes)
            const pages = await mergedPdf.copyPages(src, src.getPageIndices())
            for (const pg of pages) mergedPdf.addPage(pg)
        } catch (err) {
            logger.warn("[mcp] gig packet order section failed — charts still sent", {
                setlistId: args.setlistId,
                err: err instanceof Error ? err.message : String(err),
            })
            sections.splice(sections.indexOf("order"), 1)
        }
    }

    const missingCharts: MissingChartEntry[] = []
    let appendedCount = 0

    for (const track of bondedTracks) {
        const row = track as Record<string, unknown>
        const fileId = row.fileId as string
        const rawTitle = typeof row.title === "string" && row.title ? row.title : fileId
        const trackId = String(row.id ?? "")
        const indexMimeHint =
            typeof row.mimeType === "string" ? (row.mimeType as string) : undefined

        let fetched
        try {
            fetched = await fetchFileById(fileId, indexMimeHint)
        } catch (err) {
            missingCharts.push({
                trackId,
                title: rawTitle,
                fileId,
                reason: `Fetch failed: ${err instanceof Error ? err.message : "unknown error"}`,
            })
            continue
        }

        if (!fetched || fetched.buffer.byteLength === 0) {
            missingCharts.push({
                trackId,
                title: rawTitle,
                fileId,
                reason: "Chart bytes not found in Storage or Drive (orphan library entry)",
            })
            continue
        }

        const ct = (fetched.contentType || "").toLowerCase()
        try {
            if (ct.includes("pdf")) {
                const src = await PDFDocument.load(fetched.buffer, {
                    ignoreEncryption: true,
                })
                const pages = await mergedPdf.copyPages(src, src.getPageIndices())
                pages.forEach((p) => mergedPdf.addPage(p))
                appendedCount++
            } else if (/jpeg|jpg/.test(ct)) {
                await embedImageFullPage(mergedPdf, fetched.buffer, "jpeg")
                appendedCount++
            } else if (/png/.test(ct)) {
                await embedImageFullPage(mergedPdf, fetched.buffer, "png")
                appendedCount++
            } else if (/heic|heif/.test(ct)) {
                missingCharts.push({
                    trackId,
                    title: rawTitle,
                    fileId,
                    reason:
                        "HEIC/HEIF not embedded directly. Re-upload the chart to trigger server-side JPEG conversion.",
                })
            } else if (/musicxml|musescore|vnd\.recordare/.test(ct)) {
                missingCharts.push({
                    trackId,
                    title: rawTitle,
                    fileId,
                    reason:
                        "MusicXML/MuseScore charts aren't rendered into the packet. Export to PDF and re-upload to include.",
                })
            } else if (ct.startsWith("text/")) {
                const text = fetched.buffer.toString("utf-8")
                await renderTextChartToPdf(mergedPdf, rawTitle, text, { i18n: pdfI18n })
                appendedCount++
            } else {
                missingCharts.push({
                    trackId,
                    title: rawTitle,
                    fileId,
                    reason: `Unsupported content type: ${fetched.contentType}`,
                })
            }
        } catch (err) {
            missingCharts.push({
                trackId,
                title: rawTitle,
                fileId,
                reason: `Embed failed: ${err instanceof Error ? err.message : "unknown error"}`,
            })
        }
    }

    // The stage page (sound view and input list), only when the setlist has a
    // stage plan. Like the order section, a failure costs this page and never
    // the packet.
    let stagePage = false
    try {
        const stageBytes = await stagePageForPacket(db, org, args.setlistId)
        if (stageBytes) {
            const src = await PDFDocument.load(stageBytes)
            const pages = await mergedPdf.copyPages(src, src.getPageIndices())
            for (const pg of pages) mergedPdf.addPage(pg)
            stagePage = true
        }
    } catch (err) {
        logger.warn("[mcp] gig packet stage page failed — charts still sent", {
            setlistId: args.setlistId,
            err: err instanceof Error ? err.message : String(err),
        })
    }

    if (missingCharts.length > 0) {
        await renderMissingChartsAppendix(mergedPdf, missingCharts)
    }

    const pageCount = mergedPdf.getPageCount()
    const finalBytes = await mergedPdf.save()
    const sizeBytes = finalBytes.byteLength

    const effectiveCap = _gigPacketMaxBytesOverride ?? GIG_PACKET_MAX_BYTES
    if (sizeBytes > effectiveCap) {
        return richError(
            "packet_too_large",
            `Generated packet is ${sizeBytes} bytes — exceeds the ${effectiveCap}-byte response cap.`,
            { sizeBytes, maxBytes: effectiveCap },
            "Print sections of the setlist separately, or fetch individual charts with download_chart and assemble client-side.",
        )
    }

    const stored = await storeAndSignPacket(uid, args.setlistId, setlistTitle, packetTitle, finalBytes)
    if (!stored.ok) return stored
    const { downloadUrl, path, expiresAtMs } = stored

    logger.info("[mcp] gig packet generated", {
        setlistId: args.setlistId,
        size: sizeBytes,
        pages: pageCount,
        bonded: bondedTracks.length,
        appended: appendedCount,
        missing: missingCharts.length,
        path,
    })

    return {
        ok: true,
        rows: mode,
        sections,
        downloadUrl,
        expiresAt: new Date(expiresAtMs).toISOString(),
        storagePath: path,
        sizeBytes,
        pageCount,
        setlistTitle,
        packetTitle,
        trackCount: tracks.length,
        bondedCount: bondedTracks.length,
        appendedCount,
        missingCharts,
        ...(stagePage ? { stagePage: true } : {}),
    }
}

async function generateContactPart(
    db: FirebaseFirestore.Firestore,
    uid: string,
    org: OrgId,
    setlistId: string,
    contactId: string,
    setlistData: Record<string, unknown>,
    setlistTitle: string,
): Promise<GenerateContactPartResult | RichErrorEnvelope> {
    if (typeof contactId !== "string" || !contactId.trim()) {
        return richError("invalid_argument", "contactId must be a non-empty string.", { field: "contactId" }, "Get it from list_contacts.")
    }
    // A contact's address book entry is leader data: admin or band leader only.
    const editor = await assertEditor(db, uid, org)
    if (!editor.ok) return editor as unknown as RichErrorEnvelope
    const part = await readContactPart(db, contactId.trim(), org)
    if ("ok" in part) return part
    const built = await buildContactPartPdf(db, setlistId, setlistData, part)
    const sizeBytes = built.bytes.byteLength
    const effectiveCap = _gigPacketMaxBytesOverride ?? GIG_PACKET_MAX_BYTES
    if (sizeBytes > effectiveCap) {
        return richError(
            "packet_too_large",
            `Generated part is ${sizeBytes} bytes — exceeds the ${effectiveCap}-byte response cap.`,
            { sizeBytes, maxBytes: effectiveCap },
            "Fetch individual charts with download_chart instead.",
        )
    }
    const packetTitle = `${setlistTitle} — ${part.name} (${part.transposition})`
    const stored = await storeAndSignPacket(uid, setlistId, setlistTitle, packetTitle, built.bytes)
    if (!stored.ok) return stored
    return {
        ok: true,
        downloadUrl: stored.downloadUrl,
        expiresAt: new Date(stored.expiresAtMs).toISOString(),
        storagePath: stored.path,
        sizeBytes,
        setlistTitle,
        packetTitle,
        part: built.part,
        trackCount: built.trackCount,
        appendedCount: built.appendedCount,
        transposedCount: built.transposedCount,
        omitted: built.omitted,
    }
}

/**
 * Write a packet to Storage and mint its 10-minute signed read URL. Shared by
 * the band packet and a sub's part (BET-5).
 */
async function storeAndSignPacket(
    uid: string,
    setlistId: string,
    setlistTitle: string,
    packetTitle: string,
    bytes: Uint8Array,
): Promise<{ ok: true; downloadUrl: string; path: string; expiresAtMs: number } | RichErrorEnvelope> {
    // Write to Firebase Storage + mint a 10-min v4 signed read URL. Mirrors
    // request_chart_upload_url (inverse direction) — see decisions.md
    // 2026-05-17T19:15Z F-012.
    const bucket = gigPacketBucket()
    const path = gigPacketStoragePath(setlistId)
    const file = bucket.file(path)
    const buffer = Buffer.from(bytes)
    const expiresAtMs = Date.now() + GIG_PACKET_SIGNED_URL_TTL_MS

    try {
        await file.save(buffer, {
            contentType: "application/pdf",
            metadata: {
                contentType: "application/pdf",
                metadata: {
                    setlistId: setlistId,
                    setlistTitle,
                    generatedBy: uid,
                    generatedAt: new Date().toISOString(),
                    packetTitle,
                },
            },
        })
    } catch (err) {
        logger.warn("[mcp] generate_gig_packet storage write failed", {
            setlistId: setlistId,
            path,
            err: err instanceof Error ? err.message : String(err),
        })
        return richError(
            "storage_upload_failed",
            `Could not write gig packet to Storage: ${err instanceof Error ? err.message : err}`,
            { storagePath: path, errorCode: 502 },
            "Retry generate_gig_packet. If the failure persists the Storage bucket may be misconfigured — surface the storagePath to an admin.",
        )
    }

    let downloadUrl: string
    try {
        const [url] = await file.getSignedUrl({
            action: "read",
            version: "v4",
            expires: expiresAtMs,
        })
        downloadUrl = url
    } catch (err) {
        logger.warn("[mcp] generate_gig_packet signing failed", {
            setlistId: setlistId,
            path,
            err: err instanceof Error ? err.message : String(err),
        })
        return richError(
            "storage_signing_failed",
            `Could not mint signed download URL: ${err instanceof Error ? err.message : err}`,
            { storagePath: path, errorCode: 502 },
            "The packet bytes exist at storagePath; an admin can fetch them via the Firebase console or retry the tool.",
        )
    }

    return { ok: true, downloadUrl, path, expiresAtMs }
}

async function embedImageFullPage(
    pdf: PDFDocument,
    buffer: Buffer,
    kind: "jpeg" | "png",
): Promise<void> {
    const image =
        kind === "jpeg" ? await pdf.embedJpg(buffer) : await pdf.embedPng(buffer)
    const PAGE_W = 612
    const PAGE_H = 792
    const MARGIN = 18
    const page = pdf.addPage([PAGE_W, PAGE_H])
    const dims = image.scaleToFit(PAGE_W - MARGIN * 2, PAGE_H - MARGIN * 2)
    page.drawImage(image, {
        x: (PAGE_W - dims.width) / 2,
        y: (PAGE_H - dims.height) / 2,
        width: dims.width,
        height: dims.height,
    })
}

/** pdf-lib's StandardFonts only encode WinAnsi. Pre-substitute the unicode
 *  characters that show up in scraped chord charts (smart quotes / em-dashes
 *  / ellipsis), then replace anything still outside the WinAnsi range with
 *  `?` so the chart still renders instead of throwing mid-page. */
function toWinAnsi(s: string): string {
    return s
        .replace(/[‘’‚′]/g, "'")
        .replace(/[“”„″]/g, '"')
        .replace(/[–—]/g, "-")
        .replace(/…/g, "...")
        .replace(/ /g, " ")
        .replace(/[^\x00-\xff]/g, "?")
}

// The text-chart renderer now lives in the shared module
// `src/lib/pdf/text-chart-pdf.ts` (used by both this MCP path and the website
// print pipeline) — the text branch in generateGigPacket calls
// `renderTextChartToPdf`. `toWinAnsi` stays local (still used by
// `renderMissingChartsAppendix`); the shared module carries its own copy.

async function renderMissingChartsAppendix(
    pdf: PDFDocument,
    missing: MissingChartEntry[],
): Promise<void> {
    const helveticaBold = await pdf.embedFont(StandardFonts.HelveticaBold)
    const helvetica = await pdf.embedFont(StandardFonts.Helvetica)
    const helveticaOblique = await pdf.embedFont(StandardFonts.HelveticaOblique)
    const PAGE_W = 612
    const PAGE_H = 792
    const MARGIN_L = 50
    const MARGIN_T = 60
    const MARGIN_B = 50

    let page = pdf.addPage([PAGE_W, PAGE_H])
    let y = PAGE_H - MARGIN_T

    page.drawText("Missing Charts", {
        x: MARGIN_L,
        y,
        size: 18,
        font: helveticaBold,
        color: rgb(0.1, 0.1, 0.1),
    })
    y -= 26

    page.drawText(
        "These setlist rows had a bonded chart that couldn't be included in this packet:",
        {
            x: MARGIN_L,
            y,
            size: 10,
            font: helveticaOblique,
            color: rgb(0.35, 0.35, 0.35),
        },
    )
    y -= 22

    for (const m of missing) {
        if (y < MARGIN_B + 32) {
            page = pdf.addPage([PAGE_W, PAGE_H])
            y = PAGE_H - MARGIN_T
        }
        page.drawText(`• ${toWinAnsi(m.title)}`, {
            x: MARGIN_L,
            y,
            size: 11,
            font: helveticaBold,
            color: rgb(0.1, 0.1, 0.1),
        })
        y -= 14
        page.drawText(toWinAnsi(m.reason), {
            x: MARGIN_L + 12,
            y,
            size: 9,
            font: helvetica,
            color: rgb(0.35, 0.35, 0.35),
        })
        y -= 18
    }
}
