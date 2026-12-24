import { z } from "zod"
import { uidFrom } from "@/lib/mcp/request-auth"
import type { McpServer } from "@/lib/mcp/sdk"

import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { orgFrom, type AuthExtra } from "@/lib/mcp/org-context"
import { forbiddenRoleEnvelope, richError, type RichErrorEnvelope } from "@/lib/mcp/error-envelopes"
import { writeAccess } from "@/lib/library/visibility-server"
import { visibleTo } from "@/lib/library/visibility"
import { notOwnerError } from "@/lib/mcp/not-owner"
import type { OrgId } from "@/lib/org/types"
import {
    loadChartSource,
    readChartSourceRecord,
    removeChartSource,
    rowTakesSource,
    saveChartSource,
    type ChartSourceRecord,
} from "@/lib/library/chart-source"
import { isErrorEnvelope } from "./result-iserror"
import { isTrustedLeader, loadUploader } from "./uploader-roles"

/**
 * Chart sources: MCP registration.
 *
 *   set_chart_source     put a MusicXML source beside a PDF chart
 *   get_chart_source     read it back
 *   remove_chart_source  take it away (the PDF is untouched)
 *
 * The PDF stays the chart. Nothing here changes what Perform opens by default,
 * what a setlist row points at, or the chart's bytes.
 */

function jsonResult(result: unknown) {
    return {
        content: [{ type: "text" as const, text: JSON.stringify(result) }],
        structuredContent: result as Record<string, unknown>,
        isError: isErrorEnvelope(result),
    }
}

const notFound = (fileId: string): RichErrorEnvelope =>
    richError("row_not_found", `No chart \`${fileId}\` in this library.`, { fileId }, "Check the fileId with search_library or list_library.")

async function ownedRow(
    uid: string,
    org: OrgId,
    fileId: string,
): Promise<{ db: FirebaseFirestore.Firestore; row: Record<string, unknown> } | RichErrorEnvelope> {
    initAdmin()
    const db = getFirestore()
    const roles = await loadUploader(db, uid, org)
    if (!isTrustedLeader(roles)) {
        return forbiddenRoleEnvelope({
            callerRole: roles.role ?? null,
            requiredRoles: ["admin", "band_leader"],
            message: "Only an admin or band leader can change a chart's source.",
            hint: "Ask an admin or band leader to do this.",
        })
    }
    const doc = await db.collection("library_index").doc(fileId).get()
    if (!doc.exists) return notFound(fileId)
    const row = doc.data() as Record<string, unknown>
    const access = await writeAccess(row, org, fileId, db)
    if (access.kind === "not_owner") return notOwnerError(access, fileId)
    if (access.kind !== "owned") return notFound(fileId)
    return { db, row }
}

export interface SetChartSourceArgs {
    fileId: string
    musicXml: string
    origin: "pdf-reading" | "original-file" | "hand"
    readings?: number
    readingDifferences?: number
    proofed?: boolean
    note?: string
}

export async function setChartSource(
    uid: string,
    args: SetChartSourceArgs,
    org: OrgId,
): Promise<{ ok: true; fileId: string; replaced: boolean; source: ChartSourceRecord } | RichErrorEnvelope> {
    const fileId = (args.fileId ?? "").trim()
    if (!fileId) return richError("file_id_required", "Pass the chart's fileId.", {}, "Find it with search_library.")
    const got = await ownedRow(uid, org, fileId)
    if (!("db" in got)) return got
    if (!rowTakesSource(got.row)) {
        return richError(
            "not_a_pdf_chart",
            "A source sits beside a PDF or image chart. This chart is not one.",
            { fileId, mimeType: got.row.mimeType ?? null },
            "A MusicXML or text chart is already its own source.",
        )
    }
    const saved = await saveChartSource(got.db, fileId, org, uid, got.row, args)
    if (!saved.ok) {
        return richError(
            saved.code === "too_large" ? "payload_too_large" : saved.code === "readings_disagree" ? "readings_disagree" : "source_not_valid",
            saved.message,
            { fileId, errors: saved.errors ?? [], stats: saved.stats ?? null },
            "Fix the listed bars against the PDF and send the source again. Nothing was stored.",
        )
    }
    return { ok: true, fileId, replaced: saved.replaced, source: saved.record }
}

export async function getChartSource(
    uid: string,
    args: { fileId: string; includeMusicXml?: boolean },
    org: OrgId,
): Promise<{ ok: true; fileId: string; hasSource: boolean; source?: ChartSourceRecord; musicXml?: string } | RichErrorEnvelope> {
    const fileId = (args.fileId ?? "").trim()
    if (!fileId) return richError("file_id_required", "Pass the chart's fileId.", {}, "Find it with search_library.")
    initAdmin()
    const db = getFirestore()
    const doc = await db.collection("library_index").doc(fileId).get()
    const row = doc.exists ? (doc.data() as Record<string, unknown>) : null
    if (!row || !visibleTo(row, org)) return notFound(fileId)
    const record = readChartSourceRecord(row)
    if (!record) return { ok: true, fileId, hasSource: false }
    if (args.includeMusicXml === false) return { ok: true, fileId, hasSource: true, source: record }
    const loaded = await loadChartSource(row)
    if (!loaded) {
        return richError("source_missing", "The chart lists a source but its file could not be read.", { fileId }, "Store the source again with set_chart_source.")
    }
    return { ok: true, fileId, hasSource: true, source: record, musicXml: loaded.musicXml }
}

export async function removeChartSourceTool(
    uid: string,
    args: { fileId: string },
    org: OrgId,
): Promise<{ ok: true; fileId: string; removed: boolean } | RichErrorEnvelope> {
    const fileId = (args.fileId ?? "").trim()
    if (!fileId) return richError("file_id_required", "Pass the chart's fileId.", {}, "Find it with search_library.")
    const got = await ownedRow(uid, org, fileId)
    if (!("db" in got)) return got
    return { ok: true, fileId, removed: await removeChartSource(got.db, fileId, got.row) }
}

export function registerChartSourceTools(server: McpServer) {
    server.registerTool(
        "set_chart_source",
        {
            description:
                "Put a MusicXML source beside a PDF (or image) chart, so the chart can be transposed, split into parts and shown in the live view. The PDF stays the chart: its bytes, its fileId and every setlist row are untouched, and Perform keeps opening the PDF unless a player switches to the live view. The source is checked before it is stored: every bar in every part must add up to its time signature (mark a deliberately short bar implicit=\"yes\"), and all parts must have the same bars. A source that fails is refused with the bars listed and nothing is stored. For a source read from the PDF, pass `readings` (how many independent readings were compared) and `readingDifferences` (must be 0). Sending a new source replaces the old one. Admins and band leaders only, on charts their own tenant owns. Uncompressed MusicXML text only, up to 2 MB.",
            inputSchema: {
                fileId: z.string().min(1).describe("The PDF chart's fileId, from search_library or list_library."),
                musicXml: z.string().min(1).describe("The whole MusicXML document (score-partwise) as text. Not .mxl, not base64."),
                origin: z
                    .enum(["pdf-reading", "original-file", "hand"])
                    .describe("Where the source came from: read from the PDF, converted from the arranger's original file, or written by hand."),
                readings: z.number().int().min(1).optional().describe("For pdf-reading: how many independent readings were compared."),
                readingDifferences: z
                    .number()
                    .int()
                    .min(0)
                    .optional()
                    .describe("For pdf-reading: notes and rests on which the readings disagreed after settling. Anything above 0 is refused."),
                proofed: z.boolean().optional().describe("True only when a person has looked the source over against the PDF."),
                note: z.string().max(500).optional().describe("Anything a later reader should know, e.g. doubtful bars that were settled by eye."),
            },
        },
        async (args, extra) => jsonResult(await setChartSource(uidFrom(extra), args, orgFrom(extra as AuthExtra))),
    )

    server.registerTool(
        "get_chart_source",
        {
            description:
                "Read the MusicXML source stored beside a chart, with its record (where it came from, parts, bars, whether a person proofed it). Returns hasSource:false when the chart has none. Pass includeMusicXml:false for the record alone.",
            inputSchema: {
                fileId: z.string().min(1).describe("The chart's fileId."),
                includeMusicXml: z.boolean().optional().describe("Default true. False returns only the record."),
            },
        },
        async (args, extra) => jsonResult(await getChartSource(uidFrom(extra), args, orgFrom(extra as AuthExtra))),
    )

    server.registerTool(
        "remove_chart_source",
        {
            description:
                "Remove the MusicXML source stored beside a chart. The PDF, the row and every setlist that uses it are untouched; the chart simply stops offering the live view. Admins and band leaders only.",
            inputSchema: { fileId: z.string().min(1).describe("The chart's fileId.") },
        },
        async (args, extra) => jsonResult(await removeChartSourceTool(uidFrom(extra), args, orgFrom(extra as AuthExtra))),
    )
}
