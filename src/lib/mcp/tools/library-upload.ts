import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { checkUserRateLimit } from "@/lib/rate-limit"
import { MCP_INLINE_FILE_MAX_BYTES, MCP_INLINE_FILE_MAX_LABEL } from "@/lib/mcp/tools/inline-file-limit"
import {
    processChartUpload,
    DEDUPE_EXACT_SCAN,
    DEDUPE_FUZZY_SCAN,
    type LibraryCollection,
    type ProcessChartUploadError,
} from "@/lib/library-upload"
import { normalizeChartTitle } from "@/lib/library/normalize-chart-title"
import { scrapeChart } from "@/lib/chart-scrape"
import { DriveClient } from "@/lib/google-drive"
// batch-chart-intake Task 3: the metadata → conversion-decision → bytes-fetch
// sequence below used to be inlined here. It now lives in the intake helper so
// `import_drive_folder` and its Inngest processor share one implementation.
import {
    DRIVE_FOLDER_MIME,
    classifyDriveFailure,
    deriveDriveUploadTyping,
    fetchDriveFileForUpload,
} from "@/lib/intake/drive-folder"
import { safelyDeleteLibraryObject } from "@/lib/library/safely-delete-library-object"
import {
    forbiddenRoleEnvelope,
    richError,
    type RichErrorEnvelope,
} from "@/lib/mcp/error-envelopes"
import { logger } from "@/lib/logger"
// Uploader role-gate helpers extracted to ./uploader-roles so song-metadata.ts
// (update_song) can reuse the SAME gate without a circular import (this module
// imports applySongMetadata back from song-metadata for the save_scraped_chart
// parity path).
import {
    type UploaderRoles,
    loadUploader,
    isUploadAllowed,
    isTrustedLeader,
    uploadForbidden,
    rateLimitEnvelope,
} from "./uploader-roles"
import { applySongMetadata } from "./song-metadata"
import { rowOrg, stampOrg } from "@/lib/mcp/org-context"
import { chartTitle, tenantDisplayName, writeAccess } from "@/lib/library/visibility-server"
import { previewDigest } from "@/lib/mcp/confirm-token"
import { upcomingForeignUses } from "@/lib/library/shared-usage"
import { notOwnerError } from "@/lib/mcp/not-owner"
import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"
import {
    applyRevision,
    loadRevisionTarget,
    type RevisionReport,
    type RevisionTarget,
} from "@/lib/library/lineage"

/**
 * v11.2-03 (BUG-2): map a `processChartUpload` failure to the right HTTP
 * status instead of a blanket `upload_failed` (500). `processChartUpload`
 * already computes the correct `status` (400/409/422/500) + a `code`
 * discriminant; the lagging wrappers (upload_chart / save_scraped_chart /
 * finalize_chart_upload) were throwing both away. This consolidates the
 * dedup→409 `duplicate_detected_in_library` + status-passthrough pattern
 * that `import_chart_from_drive` already used, so all 4 upload tools share
 * one envelope contract. `extras` carries the per-tool fields (tool name,
 * ids); errorCode flows from the upload result's own status.
 */
export function uploadFailureEnvelope(
    result: Pick<ProcessChartUploadError, "code" | "status" | "error"> &
        Partial<Pick<ProcessChartUploadError, "matches" | "matchedFileId" | "matchedTitle" | "score">>,
    extras: Record<string, unknown>,
): RichErrorEnvelope {
    if (result.code === "duplicate_exact" || result.code === "duplicate_similar") {
        // Bet 2 (MCP-19): a near-name is most often a new version of the
        // same chart. Offer revisionOf first; force stays for a real sibling.
        const matches =
            result.matches && result.matches.length > 0
                ? result.matches
                : result.matchedFileId
                  ? [{ fileId: result.matchedFileId, title: result.matchedTitle ?? result.matchedFileId, score: result.score ?? 1 }]
                  : []
        const first = matches[0]?.fileId
        return richError(
            "duplicate_detected_in_library",
            // The pipeline's sentence ends on force; here the hint leads with revisionOf.
            result.error.replace(/\s*Pass force: true to override if this is a legitimate variant\.?$/, ""),
            {
                ...extras,
                matchKind: result.code === "duplicate_exact" ? "exact" : "similar",
                matches,
                errorCode: 409,
            },
            first
                ? `Pass \`revisionOf:<fileId>\` if this is a new version of one of \`matches\` (e.g. revisionOf:'${first}'): upcoming setlists move to it, past setlists keep the old one, and the old one is archived. Use force: true only for a genuinely different chart (another arrangement, key or composer).`
                : "Pass `revisionOf:<fileId>` if this is a new version of an existing chart. Use force: true only for a genuinely different chart (another arrangement, key or composer).",
        )
    }
    return richError(
        "upload_failed",
        result.error,
        { ...extras, errorCode: result.status ?? 500 },
        "Inspect the message; if dedup-related, retry with force: true.",
    )
}

/** Bet 2: the revision target when `revisionOf` is given; null when it is not. */
export async function revisionTargetFor(
    db: FirebaseFirestore.Firestore,
    revisionOf: string | undefined,
    org: OrgId,
    uid: string,
    roles: UploaderRoles,
): Promise<RevisionTarget | RichErrorEnvelope | null> {
    if (typeof revisionOf !== "string" || !revisionOf.trim()) return null
    return loadRevisionTarget(db, revisionOf, org, uid, roles)
}

/** A new version files under its predecessor's collection unless told otherwise. */
export function previousCollection(previous: RevisionTarget | null): LibraryCollection | undefined {
    const c = previous?.data.collection
    return typeof c === "string" ? (c as LibraryCollection) : undefined
}

/**
 * MCP chart-ingestion tools — three ways to add a chart to the library, all
 * shared with the corresponding HTTP routes (no parallel codepaths).
 *
 *  - upload_chart       — direct file upload (PDF / image / MusicXML / etc).
 *                          Wraps @/lib/library-upload :: processChartUpload,
 *                          same path /api/library/upload uses.
 *  - scrape_chart_from_url — wraps @/lib/chart-scrape :: scrapeChart, returns
 *                          Gemini-extracted {title, artist, content}. No
 *                          write yet — discovery only.
 *  - save_scraped_chart — packages chord-chart text as a .txt and uploads
 *                          via processChartUpload. Mirrors the in-app
 *                          ScraperModal flow exactly (which also lands in
 *                          library/upload as text/plain).
 *
 * Per-user rate limits on the writes (`upload` tier, 10/min/user) — request-
 * based limits would conflate all CRC users on Claude's egress IPs.
 *
 * Cycle-2 REG-001b/MCP-003: every error returns the canonical rich envelope.
 */

function curatedCatalogGate(
    roles: UploaderRoles,
    collection: LibraryCollection | undefined,
): RichErrorEnvelope | null {
    // Curated catalogs ('core' = main CRC liturgy, 'supplemental' = Shireinu,
    // 'nava' = the Nava Tehila corpus) are reserved for admin AND band_leader.
    // Musicians + canUpload-only users still default to 'uploads'. Curated
    // DELETE remains admin-only (handled in deleteChart) — destructive ops on
    // curated stay stricter.
    if (
        (collection === "core" ||
            collection === "supplemental" ||
            collection === "nava") &&
        !isTrustedLeader(roles)
    ) {
        return forbiddenRoleEnvelope({
            callerRole: roles.role ?? null,
            requiredRoles: ["admin", "band_leader"],
            message: `Writing to the '${collection}' catalog requires an admin or band leader account.`,
            hint: "Pick collection: 'uploads' (default) or ask an admin/band leader to add this to the curated catalog.",
            context: { collection },
        })
    }
    return null
}

// ─── upload_chart ───────────────────────────────────────────────────────────

export interface UploadChartArgs {
    title: string
    /** Base64-encoded file bytes — PDF, MusicXML, MuseScore, image, HEIC, text. */
    fileBase64: string
    /** MIME type of the file as sent. */
    mimeType: string
    /** Optional filename — used for ext detection on conversion paths. */
    fileName?: string
    collection?: LibraryCollection
    key?: string
    bpm?: number
    tags?: string[]
    /** Bypass dedup (exact + fuzzy). H-3 override for legitimate variants. */
    force?: boolean
    /**
     * Bet 2: the fileId of the chart this file is a new version of. The new
     * chart takes its lineage and partGroup; setlists dated today or later
     * move to it (keeping played keys and titles), past setlists keep the old
     * one, standing choices follow, and the old one is archived. Skips the
     * name dedupe, since a new version is meant to share the name.
     */
    revisionOf?: string
}

/** Where a file too big for upload_chart goes instead. */
export const UPLOAD_LARGE_FILE_HINT =
    "For a file in Google Drive use import_chart_from_drive (only the id crosses MCP). Otherwise use request_chart_upload_url, PUT the bytes to the signed URL, then finalize_chart_upload; where that PUT is blocked, use begin_chunked_chart_upload / append_chart_upload_chunk / commit_chunked_chart_upload. All three take files up to 25 MB."

export async function uploadChart(
    uid: string,
    args: UploadChartArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<
    | { ok: true; fileId: string; title: string; collection: LibraryCollection; revision?: RevisionReport }
    | RichErrorEnvelope
> {
    initAdmin()
    const db = getFirestore()

    const roles = await loadUploader(db, uid, org)
    if (!isUploadAllowed(roles)) return uploadForbidden(roles)

    const curatedDenial = curatedCatalogGate(roles, args.collection)
    if (curatedDenial) return curatedDenial

    const limited = await checkUserRateLimit(uid, "upload", {
        bypass: isTrustedLeader(roles),
    })
    if (limited) return rateLimitEnvelope(limited.error)

    const previous = await revisionTargetFor(db, args.revisionOf, org, uid, roles)
    if (previous && "error" in previous) return previous

    // G-8: Buffer.from(s, "base64") never throws — it just silently produces
    // a short/empty buffer for non-base64 input — so we need to format-check
    // before decoding. Standard RFC 4648 alphabet only (no url-safe `-_`,
    // which Buffer accepts but most MCP callers won't be sending).
    const stripped = args.fileBase64.replace(/\s/g, "")
    if (stripped.length === 0)
        return richError(
            "empty_file",
            "Decoded file is empty.",
            { field: "fileBase64" },
        )
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(stripped))
        return richError(
            "invalid_base64",
            "fileBase64 must be standard base64 (RFC 4648). Got non-base64 characters.",
            { field: "fileBase64" },
        )
    if (stripped.length % 4 !== 0)
        return richError(
            "invalid_base64",
            "fileBase64 length must be a multiple of 4 (padded with '=').",
            { field: "fileBase64" },
        )
    const buffer = Buffer.from(stripped, "base64")
    if (buffer.byteLength === 0)
        return richError(
            "empty_file",
            "Decoded file is empty.",
            { field: "fileBase64" },
        )
    // One MCP request body cannot carry more than this (inline-file-limit.ts).
    // A larger file is refused with the paths that do work, rather than half
    // arriving or never arriving.
    if (buffer.byteLength > MCP_INLINE_FILE_MAX_BYTES)
        return richError(
            "payload_too_large",
            `This file is ${buffer.byteLength} bytes; upload_chart carries at most ${MCP_INLINE_FILE_MAX_BYTES} bytes (${MCP_INLINE_FILE_MAX_LABEL}) inline.`,
            { field: "fileBase64", sizeBytes: buffer.byteLength, maxBytes: MCP_INLINE_FILE_MAX_BYTES },
            UPLOAD_LARGE_FILE_HINT,
        )

    const fileName =
        args.fileName?.trim() ||
        deriveFileName(args.title, args.mimeType)

    const result = await processChartUpload({
        orgId: org,
        buffer,
        originalFileName: fileName,
        mimeType: args.mimeType,
        title: args.title,
        collection: args.collection ?? previousCollection(previous),
        key: args.key,
        bpm: args.bpm,
        // F-016 — also mirror key/bpm onto `songs/{id}.defaults` (not just
        // `library_index`) so get_song / search_library / bonded-track
        // resolution see them WITHOUT an update_song rewrite. PCU's
        // songDefaults branch runs applySongMetadata post-batch (dual-write);
        // top-level key/bpm above still seed library_index inline as before.
        // [[project_catalog_dual_read_surfaces]]
        songDefaults:
            args.key !== undefined || args.bpm !== undefined
                ? { key: args.key, bpm: args.bpm }
                : undefined,
        tags: args.tags,
        uploaderUid: uid,
        uploaderEmail: roles.email,
        force: args.force || !!previous,
    })

    if (!result.ok)
        return uploadFailureEnvelope(result, { tool: "upload_chart" })
    // v11-02-03: tag the new chart with the caller's org so the v11-02-02 read
    // tools isolate it. Confined to the MCP wrapper (processChartUpload stays
    // default-crc for the HTTP route + Drive-sync cron).
    await stampOrg(db, result.fileId, org)
    const revision = previous
        ? await applyRevision(uid, org, previous, result.fileId, { tool: "upload_chart" })
        : undefined
    // The chart is filed; a refused link is said, with its new fileId, and nothing else moved.
    if (revision && "error" in revision) return revision
    return {
        ok: true,
        fileId: result.fileId,
        title: result.title,
        collection: result.collection,
        ...(revision ? { revision } : {}),
    }
}

// ─── import_chart_from_drive ────────────────────────────────────────────────

export interface ImportChartFromDriveArgs {
    /** Google Drive file id (the segment after /file/d/ in a Drive URL). */
    driveFileId: string
    /** Optional display title override. Drive file name (sans extension) used otherwise. */
    title?: string
    collection?: LibraryCollection
    key?: string
    bpm?: number
    tags?: string[]
    /** Bypass dedup (exact + fuzzy). H-3 override for legitimate variants. */
    force?: boolean
    /**
     * Bet 2: the fileId of the chart this file is a new version of. The new
     * chart takes its lineage and partGroup; setlists dated today or later
     * move to it (keeping played keys and titles), past setlists keep the old
     * one, standing choices follow, and the old one is archived. Skips the
     * name dedupe, since a new version is meant to share the name.
     */
    revisionOf?: string
    /**
     * Cycle-5 C5C-008 — F-05 dryRun. When true, run all gates + Drive
     * metadata fetch + dedup probe but DO NOT download bytes or write to
     * Storage/Firestore. Returns the predicted shape so callers (supervisor
     * agents, Claude Desktop preview) can inspect a planned import before
     * committing. Pairs with the dryRun support on bulk_update_tracks /
     * notify_band / reconcile_library. Per
     * [[feedback_dryrun_is_observability]], dryRun is observability and
     * does NOT require force.
     */
    dryRun?: boolean
}

export interface ImportChartFromDriveDryRunResult {
    ok: true
    wouldCommit: false
    dryRun: true
    driveFileId: string
    /** Bet 2: the chart this import would supersede, when revisionOf was given. */
    revisionOf?: string
    driveName: string
    /** Title after the same `normalizeChartTitle` pass processChartUpload
     *  would apply (trim + collapse whitespace + NBSP). */
    predictedTitle: string
    /** Effective mimeType the index row would carry. */
    predictedMimeType: string
    predictedCollection: LibraryCollection
    /**
     * library-relative Storage path SHAPE. The actual `upload-<uuid>`
     * suffix is computed at commit time, so we surface the prefix +
     * predicted extension only.
     */
    targetStoragePath: string
    /** Highest similarity score (0..1) against an active library row, or
     *  null when no candidate matched the prefix index. */
    dedupScore: number | null
    /** Best-matching active library row, or null when no candidate hit. */
    dedupMatchedRow:
        | { fileId: string; name: string; matchKind: "exact" | "similar" }
        | null
    /** Whether the AI enrichment subscriber would run on the committed row. */
    aiEnrichmentPlan: { wouldRun: boolean; reason: string }
}

/**
 * Pull a chart's bytes from Google Drive server-side, then run them through
 * the same `processChartUpload` pipeline as `upload_chart`. Closes the
 * 2026-05-15 cowork-reported `upload_chart` hang on base64 payloads — the
 * MCP request itself stays tiny (one Drive id, no base64), and the bytes
 * never round-trip through claude.ai → MCP transport → JSON envelope.
 *
 * Auth, curated-catalog gate, and rate-limit semantics mirror `upload_chart`
 * exactly. Google Docs / Sheets / Slides native types are rejected with a
 * clear "export to PDF first" message — those need .export(), not .get(),
 * and the conversion target is ambiguous (full doc? one slide? PDF? .docx?).
 */
/**
 * Cycle-5 C5C-009 — Map a raw Drive API error onto a canonical rich-error
 * envelope distinguishing 404 (file not found), 403 (permission denied),
 * and other failures. Used by both the metadata probe and the byte fetch.
 *
 * Drive errors thrown by `googleapis` typically carry a numeric `.code` or
 * `.status`; some shapes only surface the failure mode in `.message`. Match
 * both so we don't regress on transport variants.
 */
function mapDriveError(
    err: unknown,
    driveFileId: string,
    op: "metadata" | "download",
): RichErrorEnvelope {
    // Classification (404 / 403 / other) lives in the intake helper so this
    // tool and the batch processor can never drift on what counts as
    // "not found"; the prose below stays this tool's own contract.
    const { code, message } = classifyDriveFailure(err)
    return driveErrorEnvelope(code, message, driveFileId, op)
}

/**
 * The prose half of `mapDriveError`, reachable with an already-classified
 * code — `fetchDriveFileForUpload` classifies internally and hands back a
 * code + message rather than the raw error, so the byte-fetch stage maps
 * through here to produce byte-identical envelopes.
 */
function driveErrorEnvelope(
    code: "drive_not_found" | "drive_forbidden" | "drive_error",
    message: string,
    driveFileId: string,
    op: "metadata" | "download",
): RichErrorEnvelope {
    if (code === "drive_not_found") {
        return richError(
            "drive_file_not_found",
            `Drive file ${driveFileId} not found.`,
            { driveFileId, errorCode: 404 },
            "Verify the Drive id and that the file hasn't been deleted, moved out of a shared folder, or never existed.",
        )
    }
    if (code === "drive_forbidden") {
        return richError(
            "drive_permission_denied",
            `Drive denied access to file ${driveFileId} for the service account.`,
            { driveFileId, errorCode: 403 },
            "Share the file or its containing folder with the service account (viewer access).",
        )
    }
    if (op === "metadata") {
        return richError(
            "drive_metadata_failed",
            `Could not read Drive file ${driveFileId} metadata: ${message}`,
            { driveFileId, errorCode: 502 },
            "Verify the file id and that the service account has at least viewer access.",
        )
    }
    return richError(
        "drive_download_failed",
        `Could not download Drive file ${driveFileId}: ${message}`,
        { driveFileId, errorCode: 502 },
        "Verify the file id and that the service account has at least viewer access.",
    )
}

/**
 * Levenshtein distance for the dryRun fuzzy-dedup probe. Mirrors the
 * implementation in `library-upload.ts` (the actual write-path source of
 * truth). Kept inline here to avoid widening the public surface of that
 * module; if a third caller needs it, factor out together.
 */
function levenshtein(a: string, b: string): number {
    if (a === b) return 0
    if (a.length === 0) return b.length
    if (b.length === 0) return a.length
    const m = a.length
    const n = b.length
    const dp = new Array<number>(n + 1)
    for (let j = 0; j <= n; j++) dp[j] = j
    for (let i = 1; i <= m; i++) {
        let prev = i - 1
        dp[0] = i
        for (let j = 1; j <= n; j++) {
            const tmp = dp[j]
            dp[j] =
                a[i - 1] === b[j - 1]
                    ? prev
                    : Math.min(prev, dp[j - 1], dp[j]) + 1
            prev = tmp
        }
    }
    return dp[n]
}

interface DedupProbeResult {
    score: number | null
    matchedRow:
        | { fileId: string; name: string; matchKind: "exact" | "similar" }
        | null
}

async function probeDedup(
    db: FirebaseFirestore.Firestore,
    title: string,
    org: OrgId,
): Promise<DedupProbeResult> {
    const nameLower = title.toLowerCase()
    const normalizedName = nameLower.replace(/[^a-z0-9]/g, "")

    const exactSnap = await db
        .collection("library_index")
        .where("nameLower", "==", nameLower)
        .limit(DEDUPE_EXACT_SCAN)
        .get()
    // Bet 2: the caller's org only, like processChartUpload's own check.
    const exactHit = exactSnap.docs.filter((d) => rowOrg((d.data() as Record<string, unknown>).orgId) === org).slice(0, 5).find(
        (d) =>
            (d.data() as Record<string, unknown>).status === "active" &&
            rowOrg((d.data() as Record<string, unknown>).orgId) === org,
    )
    if (exactHit) {
        const data = exactHit.data() as Record<string, unknown>
        return {
            score: 1,
            matchedRow: {
                fileId: exactHit.id,
                name: typeof data.name === "string" ? data.name : exactHit.id,
                matchKind: "exact",
            },
        }
    }

    const prefix = normalizedName.slice(0, 6)
    if (prefix.length < 3) return { score: null, matchedRow: null }

    const prefixEnd =
        prefix.slice(0, -1) +
        String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)
    const similarSnap = await db
        .collection("library_index")
        .where("normalizedName", ">=", prefix)
        .where("normalizedName", "<", prefixEnd)
        .select("name", "normalizedName", "status", "orgId")
        .limit(DEDUPE_FUZZY_SCAN)
        .get()

    let bestScore = 0
    let bestRow: DedupProbeResult["matchedRow"] = null
    // The org filter runs before the 20-row window is cut.
    for (const doc of similarSnap.docs.filter((d) => rowOrg((d.data() as Record<string, unknown>).orgId) === org).slice(0, 20)) {
        const data = doc.data() as Record<string, unknown>
        if (data.status !== "active") continue
        if (rowOrg(data.orgId) !== org) continue
        const existingName = typeof data.name === "string" ? data.name : doc.id
        const normalizedExisting =
            (typeof data.normalizedName === "string"
                ? data.normalizedName
                : existingName.toLowerCase().replace(/[^a-z0-9]/g, "")) ?? ""
        const distance = levenshtein(normalizedName, normalizedExisting)
        const maxLength = Math.max(
            normalizedName.length,
            normalizedExisting.length,
        )
        if (maxLength === 0) continue
        const similarity = 1 - distance / maxLength
        if (similarity > bestScore) {
            bestScore = similarity
            bestRow = {
                fileId: doc.id,
                name: existingName,
                matchKind: similarity > 0.85 ? "similar" : "exact",
            }
        }
    }
    if (!bestRow) return { score: null, matchedRow: null }
    // Demote a `<= 0.85` best match to "no actionable hit" but still
    // surface the score so callers can see the dedup probe's verdict.
    if (bestScore <= 0.85) {
        return { score: bestScore, matchedRow: null }
    }
    return {
        score: bestScore,
        matchedRow: bestRow ? { ...bestRow, matchKind: "similar" } : null,
    }
}

function predictedExtensionFor(mimeType: string, fallbackName: string): string {
    const mt = mimeType.toLowerCase()
    if (mt.includes("pdf")) return ".pdf"
    if (mt === "image/png") return ".png"
    if (mt === "image/jpeg") return ".jpg"
    if (mt === "image/heic") return ".heic"
    if (mt === "image/heif") return ".heif"
    if (mt.includes("musescore")) return ".mscz"
    if (mt.includes("musicxml")) return ".musicxml"
    if (mt.includes("xml")) return ".xml"
    if (mt.startsWith("text/")) return ".txt"
    const fileExt = fallbackName.match(/\.([a-z0-9]+)$/i)?.[1]
    return fileExt ? `.${fileExt.toLowerCase()}` : ""
}

export async function importChartFromDrive(
    uid: string,
    args: ImportChartFromDriveArgs,
    org: OrgId = DEFAULT_ORG_ID,
    /**
     * Internal (sync_chart_inbox revisions): stamp the Drive file id on the
     * new row, so the inbox importer sees the file as already imported.
     */
    opts: { driveProvenance?: boolean } = {},
): Promise<
    | { ok: true; fileId: string; title: string; collection: LibraryCollection; revision?: RevisionReport }
    | ImportChartFromDriveDryRunResult
    | RichErrorEnvelope
> {
    if (!args.driveFileId?.trim())
        return richError(
            "invalid_argument",
            "driveFileId must be a non-empty string.",
            { field: "driveFileId" },
        )

    initAdmin()
    const db = getFirestore()

    const roles = await loadUploader(db, uid, org)
    if (!isUploadAllowed(roles)) return uploadForbidden(roles)

    const curatedDenial = curatedCatalogGate(roles, args.collection)
    if (curatedDenial) return curatedDenial

    const limited = await checkUserRateLimit(uid, "upload", {
        bypass: isTrustedLeader(roles),
    })
    if (limited) return rateLimitEnvelope(limited.error)

    const previous = await revisionTargetFor(db, args.revisionOf, org, uid, roles)
    if (previous && "error" in previous) return previous

    const driveFileId = args.driveFileId.trim()
    const drive = new DriveClient()

    let metadata: { name?: string | null; mimeType?: string | null } | undefined
    try {
        metadata = (await drive.getFileMetadata(driveFileId)) as {
            name?: string | null
            mimeType?: string | null
        }
    } catch (err) {
        logger.warn(
            `[import_chart_from_drive] metadata fetch failed for ${driveFileId}: ${err instanceof Error ? err.message : "Unknown error"}`,
        )
        return mapDriveError(err, driveFileId, "metadata")
    }

    // Shared typing decision (mime + filename + conversion kind) — identical
    // for the dryRun branch, the real import below, and batch intake.
    const typing = deriveDriveUploadTyping(driveFileId, metadata)
    const driveMime = typing.driveMime
    // Cycle-5 C5C-015 — folder vs Docs branch. The pre-fix error told users
    // to "export to PDF" even when they passed a folder id, which is
    // nonsensical (folders aren't documents). Distinguish folders explicitly.
    if (driveMime === DRIVE_FOLDER_MIME) {
        return richError(
            "drive_invalid_target",
            `Drive id ${driveFileId} points to a folder, not a chart file.`,
            { driveFileId, mimeType: driveMime, errorCode: 400 },
            "Open the folder in Drive, pick a chart PDF (or other supported file) inside, and pass that file's id (the segment after /file/d/ in the URL).",
        )
    }
    // v11.3-02-01 (BUG-cowork-chart-upload-2026-06-10): classify whether this
    // source is server-side convertible to PDF. 'export' = native Google doc
    // (files.export); 'copy' = uploaded Office file (.docx etc, convert-on-
    // copy); null = not convertible. Folders are already handled above.
    const conversion = typing.conversion
    // A native Google type we CAN'T export to PDF (Forms, Sites, Maps, …):
    // keep the explicit export-first refusal. Convertible native docs fall
    // through to the conversion path below instead.
    if (conversion === null && driveMime.startsWith("application/vnd.google-apps.")) {
        return richError(
            "unsupported_drive_native_type",
            `Drive file ${driveFileId} is a native Google ${driveMime.replace(
                "application/vnd.google-apps.",
                "",
            )} type that can't be converted to a chart — export it to PDF in Drive first, then import the exported file.`,
            { driveFileId, mimeType: driveMime, errorCode: 400 },
            "In Drive: File → Download → PDF; then import_chart_from_drive on the exported file.",
        )
    }

    const driveName = typing.driveName
    const title = normalizeChartTitle(
        args.title?.trim() || driveName.replace(/\.[^/.]+$/, ""),
    )
    // Effective mime + filename for the upload pipeline — see
    // `deriveDriveUploadTyping` for the (unchanged) convertible /
    // octet-stream-MusicXML / trust-Drive branches.
    const mimeType = typing.mimeType
    const originalFileName = typing.originalFileName
    const predictedCollection: LibraryCollection = args.collection ?? "uploads"

    // ─── C5C-008 dryRun branch: probe, don't write ──────────────────────────
    if (args.dryRun === true) {
        const dedup = await probeDedup(db, title, org)
        const ext = predictedExtensionFor(mimeType, originalFileName)
        const targetStoragePath = `library/upload-<new-uuid>${ext}`
        const wouldRunAi = !!process.env.GEMINI_API_KEY
        return {
            ok: true,
            wouldCommit: false,
            dryRun: true,
            driveFileId,
            driveName,
            predictedTitle: title,
            predictedMimeType: mimeType,
            predictedCollection,
            targetStoragePath,
            dedupScore: previous ? null : dedup.score,
            dedupMatchedRow: previous ? null : dedup.matchedRow,
            ...(previous ? { revisionOf: previous.id } : {}),
            aiEnrichmentPlan: {
                wouldRun: wouldRunAi,
                reason: wouldRunAi
                    ? "GEMINI_API_KEY is configured; the post-import subscriber will run."
                    : "GEMINI_API_KEY is not set; the post-import subscriber will skip enrichment (status stays 'pending').",
            },
        }
    }

    // v11.3-02-01: convertible sources are converted server-side to PDF
    // (files.export for native Google docs; convert-on-copy for uploaded
    // Office files); everything else is downloaded raw. The bytes never
    // round-trip through the agent — Drive egress runs on the server.
    // `metadata` is passed through so the helper doesn't re-read it.
    const fetched = await fetchDriveFileForUpload(drive, driveFileId, { metadata })
    if (!fetched.ok) {
        if (fetched.code === "empty_file")
            return richError(
                "empty_file",
                `Drive file ${driveFileId} is empty.`,
                { driveFileId, errorCode: 400 },
            )
        if (fetched.code === "unsupported_type")
            // Unreachable in practice — the folder / non-convertible-native
            // refusals above run first and carry richer guidance. Kept so the
            // union is exhaustive.
            return richError(
                "drive_invalid_target",
                fetched.message,
                { driveFileId, mimeType: driveMime, errorCode: 400 },
            )
        logger.warn(
            `[import_chart_from_drive] bytes fetch failed for ${driveFileId}: ${fetched.message}`,
        )
        return driveErrorEnvelope(
            fetched.code,
            fetched.message,
            driveFileId,
            "download",
        )
    }
    const buffer = fetched.buffer

    const result = await processChartUpload({
        orgId: org,
        buffer,
        originalFileName,
        mimeType,
        title,
        collection: args.collection ?? previousCollection(previous),
        key: args.key,
        bpm: args.bpm,
        // F-016 — mirror key/bpm onto `songs/{id}.defaults` too (see upload_chart).
        songDefaults:
            args.key !== undefined || args.bpm !== undefined
                ? { key: args.key, bpm: args.bpm }
                : undefined,
        tags: args.tags,
        uploaderUid: uid,
        uploaderEmail: roles.email,
        force: args.force || !!previous,
        ...(opts.driveProvenance ? { driveMetadata: { driveFileId } } : {}),
    })

    if (!result.ok) {
        // Cycle-5 C5C-009 — surface dedup-class failures as 409
        // `duplicate_detected_in_library` (force:true escape hatch) vs a real
        // upload failure. v11.2-03 (BUG-2): now via the shared helper so all 4
        // upload tools carry one contract.
        return uploadFailureEnvelope(result, {
            tool: "import_chart_from_drive",
            driveFileId,
        })
    }
    // v11-02-03: tag the new chart with the caller's org (MCP-confined; the
    // dryRun branch above writes nothing, so no stamp there).
    await stampOrg(db, result.fileId, org)
    const revision = previous
        ? await applyRevision(uid, org, previous, result.fileId, { tool: "import_chart_from_drive" })
        : undefined
    // The chart is filed; a refused link is said, with its new fileId, and nothing else moved.
    if (revision && "error" in revision) return revision
    return {
        ok: true,
        fileId: result.fileId,
        title: result.title,
        collection: result.collection,
        ...(revision ? { revision } : {}),
    }
}

// ─── delete_chart ───────────────────────────────────────────────────────────

export interface DeleteChartArgs {
    fileId: string
}

/**
 * Delete a chart from the library. Closes the asymmetric "anyone can upload
 * but no MCP path to delete" gap the 2026-05-15 stress test surfaced.
 *
 * Auth model:
 *  - admin OR chart uploader may delete (mirrors delete_setlist's stricter gate).
 *  - core/supplemental deletes require admin even if the caller uploaded it.
 *  - Refuses if ANY setlist track still references this fileId — caller must
 *    clear the bonds via remove_track first. Auto-unbinding would silently
 *    break the perform view for any published setlist using the chart.
 *
 * Storage cleanup is best-effort: the library_index doc is the source of
 * truth, so an orphan blob is harmless and shouldn't fail the operation.
 */
export interface DeleteChartPreview {
    fileId: string
    title: string
    collection: string | null
    uploadedBy: string | null
    mimeType: string | null
    /** Live setlist rows that bond it. Always 0 here: any live bond refuses the delete (chart_in_use). */
    liveSetlistRows: 0
    /** Rows whose setlist is gone; they do not hold the chart and are left as they are. */
    danglingTracksIgnored: number
    effect: string
    /** Pinned into the confirmation token; the confirmed delete refuses if the chart differs. */
    digest: string
}

/** The fields the delete_chart preview shows, plus status and tenant. */
function chartDigest(fileId: string, row: Record<string, unknown>): string {
    return previewDigest({
        fileId,
        orgId: row.orgId ?? null,
        title: chartTitle(row, fileId),
        collection: row.collection ?? null,
        uploadedBy: row.uploadedBy ?? null,
        mimeType: row.mimeType ?? null,
        status: row.status ?? null,
    })
}

export interface DeleteChartOptions {
    /**
     * The confirmation preview: every check the delete makes (role, tenant,
     * existence, curated catalog, other tenants' upcoming uses, live bonds,
     * the rate limit), then stop before anything is deleted.
     */
    preview?: boolean
    /** The confirmed delete: the digest the preview pinned; any difference refuses. */
    expectDigest?: string
}

export async function deleteChart(
    uid: string,
    args: DeleteChartArgs,
    org: OrgId = DEFAULT_ORG_ID,
    opts: DeleteChartOptions = {},
): Promise<{ ok: true; deletedTracks: number } | DeleteChartPreview | RichErrorEnvelope> {
    if (!args.fileId?.trim())
        return richError(
            "invalid_argument",
            "fileId must be a non-empty string.",
            { field: "fileId" },
        )

    initAdmin()
    const db = getFirestore()

    const roles = await loadUploader(db, uid, org)
    if (!isUploadAllowed(roles)) return uploadForbidden(roles)

    // A confirmation preview does not cost a rate-limit unit; the delete does.
    const limited = opts.preview
        ? null
        : await checkUserRateLimit(uid, "upload", {
              bypass: isTrustedLeader(roles),
          })
    if (limited) return rateLimitEnvelope(limited.error)

    /**
     * E5 (`R-0904-live-cw-3`) — the hint used to send the caller back to the
     * tool that misled them.
     *
     * It read "Verify the fileId via list_library / search_library." But
     * `search_library` reads `songs` and this tool requires a `library_index`
     * row, and those two collections disagree about 257 rows [measured
     * 2026-09-03]. So for a `songs`-only row the hint named the very tool
     * that had just shown the caller the row — a loop `R-0903-live-cw-6`
     * spent a whole sitting inside.
     *
     * ONE message and ONE hint, built here and used by BOTH branches below,
     * so they cannot drift apart. That is not tidiness: the cross-tenant
     * branch must stay byte-indistinguishable from a genuine absence, or a
     * caller learns another org's chart exists (`v11-02-03`). Distinguishing
     * "no index row" from "no such chart" is done in the WORDS, which are
     * true of both states, never by giving the two branches different text.
     */
    const notFoundMessage = `Chart '${args.fileId}' was not found in library_index.`
    const notFoundHint =
        "This means no `library_index` row — which is not the same as no such chart. " +
        "`search_library` reads `songs` and can show a row this tool cannot delete; " +
        "`list_library` reads `library_index` and is the collection that decides here. " +
        "If the chart is visible in search but absent here, it is a `songs`-only row: " +
        "report it, do not retry."

    const indexRef = db.collection("library_index").doc(args.fileId)
    const indexSnap = await indexRef.get()
    if (!indexSnap.exists)
        return richError(
            "chart_not_found",
            notFoundMessage,
            { fileId: args.fileId },
            notFoundHint,
        )
    const indexData = indexSnap.data() as Record<string, unknown>

    // v11-02-03: cross-tenant write wall — deny deleting another org's chart.
    // Return chart_not_found (not forbidden) BEFORE the uploader/curated checks
    // so a cross-tenant caller never learns the chart exists or who uploaded it.
    // Phase 5: a chart another tenant SHARES with the caller is visible, so it
    // gets the clear not_owner refusal instead; anything else stays not-found.
    const access = await writeAccess(indexData, org, args.fileId, db)
    if (access.kind === "not_owner") return notOwnerError(access, args.fileId)
    if (access.kind !== "owned") {
        // Byte-identical to the absence branch above, by construction — see
        // the note on `notFoundHint`. Do not specialise this message.
        return richError(
            "chart_not_found",
            notFoundMessage,
            { fileId: args.fileId },
            notFoundHint,
        )
    }

    if (roles.role !== "admin" && indexData.uploadedBy !== uid) {
        return forbiddenRoleEnvelope({
            callerRole: roles.role ?? null,
            requiredRoles: ["admin"],
            message:
                "Only the chart's uploader or an admin may delete a chart.",
            hint: "Ask the uploader or an admin to delete the chart.",
            context: {
                fileId: args.fileId,
                uploadedBy:
                    typeof indexData.uploadedBy === "string"
                        ? indexData.uploadedBy
                        : null,
            },
        })
    }

    const collection = indexData.collection as string | undefined
    if (
        (collection === "core" || collection === "supplemental") &&
        roles.role !== "admin"
    ) {
        return forbiddenRoleEnvelope({
            callerRole: roles.role ?? null,
            requiredRoles: ["admin"],
            message: `Deleting from the '${collection}' catalog requires an admin account.`,
            hint: "Ask an admin to delete this curated-catalog chart.",
            context: { fileId: args.fileId, collection },
        })
    }

    // Phase 5: a chart another tenant's UPCOMING setlist uses is never deleted,
    // whatever the caller's role — archiving keeps those setlists working.
    // Past setlists of other tenants do not block (their rows were played).
    const foreignUses = await upcomingForeignUses(db, args.fileId, org)
    if (foreignUses.length > 0) {
        const title = chartTitle(indexData, args.fileId)
        const setlistIds = [...new Set(foreignUses.map((u) => u.setlistId))]
        const names = new Map<string, string>()
        for (const o of new Set(foreignUses.map((u) => u.orgId))) {
            names.set(o, await tenantDisplayName(o, db))
        }
        const seen = new Set<string>()
        const described: string[] = []
        for (const u of foreignUses) {
            if (seen.has(u.setlistId)) continue
            seen.add(u.setlistId)
            described.push(
                `${names.get(u.orgId) ?? u.orgId}: ${u.name ?? u.setlistId}${u.day ? ` on ${u.day}` : ""}`,
            )
        }
        const n = setlistIds.length
        return richError(
            "delete_refused_shared_in_use",
            `${title} is in ${n} upcoming setlist${n === 1 ? "" : "s"} of other tenants (${described.join("; ")}). Archive it instead (mark_chart_status toStatus archived): the setlists keep working.`,
            {
                fileId: args.fileId,
                uses: foreignUses.map((u) => ({
                    setlistId: u.setlistId,
                    orgId: u.orgId,
                    tenantName: names.get(u.orgId) ?? u.orgId,
                    name: u.name,
                    day: u.day,
                    trackId: u.trackId,
                })),
            },
            "Call mark_chart_status with toStatus \"archived\" to retire it from your library without breaking the other tenants' setlists.",
        )
    }

    let danglingTracksIgnored = 0
    // chart_in_use guard — count ONLY tracks whose parent setlist still EXISTS.
    // Dangling tracks (parent `setlists/{setlistId}` deleted, or no setlistId)
    // are data-loss orphans that `remove_track` can't clear (it 404s on the
    // dead parent), so they must NOT falsely block deleting a true orphan
    // chart. A chart is "in use" iff a LIVE setlist references it. (BUG-1 /
    // C7I4-002 — pre-cascade orphan tracks were over-blocking real deletes.)
    const tracksSnap = await db
        .collection("tracks")
        .where("fileId", "==", args.fileId)
        .limit(50)
        .get()
    if (!tracksSnap.empty) {
        const matched = tracksSnap.docs.map((d) => {
            const sid = d.data().setlistId
            return { id: d.id, setlistId: typeof sid === "string" ? sid : null }
        })
        const distinctSetlistIds = [
            ...new Set(
                matched
                    .map((t) => t.setlistId)
                    .filter((s): s is string => !!s),
            ),
        ]
        const liveSetlistIds = new Set<string>()
        if (distinctSetlistIds.length > 0) {
            const parentSnaps = await db.getAll(
                ...distinctSetlistIds.map((id) =>
                    db.collection("setlists").doc(id),
                ),
            )
            for (const snap of parentSnaps) {
                // Phase 5: only the owner tenant's setlists bond here. Other
                // tenants' upcoming uses were refused above; their PAST
                // setlists do not hold the chart (counted as ignored below).
                if (snap.exists && rowOrg(snap.data()?.orgId) === org) {
                    liveSetlistIds.add(snap.id)
                }
            }
        }
        const liveTracks = matched.filter(
            (t) => t.setlistId !== null && liveSetlistIds.has(t.setlistId),
        )
        danglingTracksIgnored = matched.length - liveTracks.length
        if (liveTracks.length > 0) {
            return richError(
                "chart_in_use",
                `Cannot delete: this chart is bonded to ${liveTracks.length} live setlist track(s).`,
                {
                    fileId: args.fileId,
                    boundTracks: liveTracks.length,
                    liveSetlistIds: [...liveSetlistIds],
                    danglingTracksIgnored,
                    // C10I2-005: a live bond is a state Conflict, not a server
                    // fault — 409, not the 500 the unmapped machine_code would
                    // otherwise default to. Mirrors the duplicate-on-import 409
                    // above + matches REST semantics for the caller.
                    errorCode: 409,
                },
                "Remove the tracks first via remove_track, then retry delete_chart.",
            )
        }
        // All matched tracks are dangling (dead/absent parent setlist) — this
        // is a true orphan chart; safe to delete. The dangling track docs are
        // left intact for the separate orphan-sweep (coder-1) — not purged here.
        if (danglingTracksIgnored > 0 && !opts.preview) {
            logger.info(
                `[delete_chart] ${args.fileId}: ignoring ${danglingTracksIgnored} dangling track(s) ` +
                    `with no live parent setlist; proceeding with delete.`,
            )
        }
    }

    if (opts.preview) {
        return {
            fileId: args.fileId,
            title: chartTitle(indexData, args.fileId),
            collection: typeof collection === "string" ? collection : null,
            uploadedBy: typeof indexData.uploadedBy === "string" ? indexData.uploadedBy : null,
            mimeType: typeof indexData.mimeType === "string" ? indexData.mimeType : null,
            liveSetlistRows: 0,
            danglingTracksIgnored,
            effect:
                "Deletes the chart from the library (its catalog entry and its stored files). No live setlist uses it. It cannot be undone.",
            digest: chartDigest(args.fileId, indexData),
        }
    }
    if (opts.expectDigest !== undefined && chartDigest(args.fileId, indexData) !== opts.expectDigest) {
        return richError(
            "changed_since_preview",
            `Chart '${args.fileId}' has changed since the preview. Nothing was deleted.`,
            { fileId: args.fileId },
            "Call delete_chart again without confirmToken for a fresh preview, show it to the person, and confirm again.",
        )
    }

    const songRef = db.collection("songs").doc(args.fileId)
    const batch = db.batch()
    batch.delete(indexRef)
    batch.delete(songRef)
    await batch.commit()

    // Bump the library cache-invalidation signal so any open library views
    // refetch — same channel processChartUpload writes to on success. Best-
    // effort; never fail the delete on this.
    try {
        await db.collection("library_signals").doc("latest").set({
            at: new Date().toISOString(),
            op: "delete",
        })
    } catch (sigErr) {
        logger.warn(
            `[delete_chart] library_signals write failed (non-fatal): ` +
                (sigErr instanceof Error ? sigErr.message : sigErr),
        )
    }

    // Storage cleanup. The library_index row + songs row are already gone
    // above; bytes are best-effort cleanup. Split by subtree:
    //
    //  - `library/{fileId}.*` (the canonical chart-byte location) routes
    //    through `safelyDeleteLibraryObject` so the bond-aware-delete-guard
    //    contract applies even from this trusted call site. The upstream
    //    `chart_in_use` guard (L702-752) has already proven no live bond,
    //    so `force` defaults to false — the helper's bond check is defense
    //    in depth for any TOCTOU window or future caller that lacks the
    //    upstream guard. Deletes all three library/* variants for the fileId.
    //
    //  - `originals/*` (HEIC/MuseScore conversion sources) live in a
    //    DIFFERENT Storage subtree and stay on the inline path — the
    //    bond-aware helper intentionally only guards library/*.
    try {
        await safelyDeleteLibraryObject(args.fileId, {
            reason: "mcp-delete-chart",
            callerUid: uid,
        })
    } catch (err) {
        logger.warn(
            `[delete_chart] safelyDeleteLibraryObject failed (non-fatal): ${
                err instanceof Error ? err.message : err
            }`,
        )
    }

    // The chart's source (MusicXML beside the PDF) goes with the chart.
    if (indexData.chartSource) {
        const { deleteChartSourceObject } = await import("@/lib/library/chart-source")
        await deleteChartSourceObject(args.fileId)
    }

    // `originalStorageUrl` lives under `originals/` not `library/` and is
    // out of scope for the bond-aware helper. Keep the inline best-effort
    // cleanup so HEIC/MuseScore conversion sources don't leak as bytes
    // orphans after delete_chart.
    const originalsPath =
        typeof indexData.originalStorageUrl === "string"
            ? indexData.originalStorageUrl
            : null
    if (originalsPath) {
        try {
            const { getStorage } = await import("firebase-admin/storage")
            const bucket = getStorage().bucket()
            await bucket
                .file(originalsPath)
                .delete()
                .catch((err) => {
                    logger.warn(
                        `[delete_chart] originals cleanup failed for ${originalsPath}: ${
                            err instanceof Error ? err.message : err
                        }`,
                    )
                })
        } catch (err) {
            logger.warn(
                `[delete_chart] storage module unavailable: ${
                    err instanceof Error ? err.message : err
                }`,
            )
        }
    }

    return { ok: true, deletedTracks: 0 }
}

function deriveFileName(title: string, mimeType: string): string {
    const safe = title.trim().replace(/[^a-z0-9]+/gi, "_").toLowerCase() || "chart"
    const ext = mimeType.includes("pdf")
        ? ".pdf"
        : mimeType === "image/png"
            ? ".png"
            : mimeType === "image/jpeg"
                ? ".jpg"
                : mimeType === "image/heic"
                    ? ".heic"
                    : mimeType === "image/heif"
                        ? ".heif"
                        : mimeType.includes("musescore")
                            ? ".mscz"
                            : mimeType.includes("musicxml")
                                ? ".musicxml"
                                : mimeType.includes("xml")
                                    ? ".xml"
                                    : ".txt"
    return `${safe}${ext}`
}

// ─── scrape_chart_from_url ──────────────────────────────────────────────────

export interface ScrapeChartFromUrlArgs {
    url?: string
    rawText?: string
}

export async function scrapeChartFromUrl(
    uid: string,
    args: ScrapeChartFromUrlArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<
    | { ok: true; title: string; artist: string; content: string }
    | RichErrorEnvelope
> {
    if (!args.url && !args.rawText)
        return richError(
            "invalid_argument",
            "Either url or rawText is required.",
            { fields: ["url", "rawText"] },
        )

    initAdmin()
    const db = getFirestore()
    const roles = await loadUploader(db, uid, org)
    if (!isUploadAllowed(roles)) return uploadForbidden(roles)

    // Scrape uses Gemini, so meter it under the 'ai' bucket to bound spend.
    const limited = await checkUserRateLimit(uid, "ai", {
        bypass: isTrustedLeader(roles),
    })
    if (limited) return rateLimitEnvelope(limited.error)

    const result = await scrapeChart(args)
    if (!result.ok)
        return richError(
            "scrape_failed",
            result.error,
            { tool: "scrape_chart_from_url" },
            "Try again, paste the chart text via rawText, or use upload_chart with a downloaded copy.",
        )
    return {
        ok: true,
        title: result.title,
        artist: result.artist,
        content: result.content,
    }
}

// ─── save_scraped_chart ─────────────────────────────────────────────────────

export interface SaveScrapedChartArgs {
    title: string
    /** Chord chart text content (monospace-aligned). */
    content: string
    /** Optional artist — prepended to the saved file as a second line, matching
     *  the in-app ScraperModal format. */
    artist?: string
    collection?: LibraryCollection
    /** Bypass dedup (exact + fuzzy). H-3 override for legitimate variants. */
    force?: boolean
    // Cowork #3 — optional catalog metadata, parity with upload_chart so authors
    // don't need the base64 detour just to set a key/bpm/lead on a scraped chart.
    /** Musical key, e.g. 'Em' or 'G'. */
    key?: string
    /** Tempo in BPM (positive). */
    bpm?: number
    /** Vocal lead for the chart. */
    leadMusician?: string
    /**
     * Bet 2: the fileId of the chart this file is a new version of. The new
     * chart takes its lineage and partGroup; setlists dated today or later
     * move to it (keeping played keys and titles), past setlists keep the old
     * one, standing choices follow, and the old one is archived. Skips the
     * name dedupe, since a new version is meant to share the name.
     */
    revisionOf?: string
}

export async function saveScrapedChart(
    uid: string,
    args: SaveScrapedChartArgs,
    org: OrgId = DEFAULT_ORG_ID,
): Promise<
    | { ok: true; fileId: string; title: string; collection: LibraryCollection; revision?: RevisionReport }
    | RichErrorEnvelope
> {
    if (!args.title?.trim())
        return richError("invalid_argument", "title is required.", {
            field: "title",
        })
    if (!args.content?.trim())
        return richError("invalid_argument", "content is required.", {
            field: "content",
        })

    initAdmin()
    const db = getFirestore()
    const roles = await loadUploader(db, uid, org)
    if (!isUploadAllowed(roles)) return uploadForbidden(roles)

    const curatedDenial = curatedCatalogGate(roles, args.collection)
    if (curatedDenial) return curatedDenial

    const limited = await checkUserRateLimit(uid, "upload", {
        bypass: isTrustedLeader(roles),
    })
    if (limited) return rateLimitEnvelope(limited.error)

    const previous = await revisionTargetFor(db, args.revisionOf, org, uid, roles)
    if (previous && "error" in previous) return previous

    // Match the ScraperModal payload shape: title + artist + blank line + content.
    const textContent = `${args.title}\n${args.artist ?? ""}\n\n${args.content}`
    const buffer = Buffer.from(textContent, "utf-8")
    const fileName =
        args.title.trim().replace(/[^a-z0-9]+/gi, "_").toLowerCase() + ".txt"

    const result = await processChartUpload({
        orgId: org,
        buffer,
        originalFileName: fileName,
        mimeType: "text/plain",
        title: args.title,
        collection: args.collection ?? previousCollection(previous),
        // Cowork #3 — key/bpm flow through the upload pipeline (→ library_index),
        // same as upload_chart. leadMusician + the songs.defaults coherence are
        // handled by the applySongMetadata post-step below.
        key: args.key,
        bpm: args.bpm,
        uploaderUid: uid,
        uploaderEmail: roles.email,
        force: args.force || !!previous,
    })

    if (!result.ok)
        return uploadFailureEnvelope(result, { tool: "save_scraped_chart" })

    // v11-02-03: tag the new chart with the caller's org BEFORE the metadata
    // mirror below, so the applySongMetadata call (passed the same org) matches.
    await stampOrg(db, result.fileId, org)

    // Cowork #3 — mirror key/bpm/leadMusician onto BOTH catalog surfaces so a
    // scraped chart's metadata "sticks" everywhere: songs/{id}.defaults (read by
    // get_song / search_library / bond resolution) AND library_index (read by
    // list_library / the in-app catalog). processChartUpload only wrote
    // library_index.{key,bpm}; this fills the songs.defaults gap + leadMusician.
    // Best-effort: the chart is fully saved by here — a metadata-mirror failure
    // must NOT fail the save (the author can re-set via update_song).
    if (
        args.key !== undefined ||
        args.bpm !== undefined ||
        args.leadMusician !== undefined
    ) {
        try {
            await applySongMetadata(db, result.fileId, {
                key: args.key,
                bpm: args.bpm,
                leadMusician: args.leadMusician,
            }, { org })
        } catch (err) {
            logger.warn(
                `[save_scraped_chart] metadata mirror failed for ${result.fileId} (non-fatal): ${
                    err instanceof Error ? err.message : String(err)
                }`,
            )
        }
    }

    const revision = previous
        ? await applyRevision(uid, org, previous, result.fileId, { tool: "save_scraped_chart" })
        : undefined
    // The chart is filed; a refused link is said, with its new fileId, and nothing else moved.
    if (revision && "error" in revision) return revision
    return {
        ok: true,
        fileId: result.fileId,
        title: result.title,
        collection: result.collection,
        ...(revision ? { revision } : {}),
    }
}
