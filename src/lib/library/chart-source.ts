/**
 * A chart's source, kept beside its PDF.
 *
 * The PDF stays the chart: it is what the row's fileId serves and what Perform
 * opens. The source is the same music as MusicXML, so the chart can also be
 * transposed, split into parts and engraved. A source is never stored unless
 * every bar in it adds up (see `checkMusicXml`).
 *
 * The row carries a small `chartSource` record; the MusicXML itself is one
 * Storage object at `library/sources/<fileId>.musicxml`.
 */

import { createHash } from "crypto"
import { FieldValue } from "firebase-admin/firestore"
import type { Firestore } from "firebase-admin/firestore"
import { checkMusicXml, type MusicXmlStats } from "@/lib/music/musicxml-check"
import {
    deleteStorageObjectAtPath,
    downloadFromStoragePath,
    getChartSourceStoragePath,
    uploadChartSourceToStorage,
} from "@/lib/firebase-storage"

export const CHART_SOURCE_MAX_BYTES = 2 * 1024 * 1024

/** How the source came to exist. */
export type ChartSourceOrigin = "pdf-reading" | "original-file" | "hand"

export interface ChartSourceRecord {
    kind: "musicxml"
    storagePath: string
    bytes: number
    sha256: string
    origin: ChartSourceOrigin
    addedAt: string
    addedBy: string
    parts: number
    partNames: string[]
    measures: number
    notes: number
    lyrics: number
    chordSymbols: number
    /** How many independent readings of the PDF were compared (pdf-reading only). */
    readings?: number
    /** Notes and rests on which those readings disagreed. Must be 0 to store. */
    readingDifferences?: number
    /** True once a person has looked the source over against the PDF. */
    proofed: boolean
    note?: string
}

export interface SaveChartSourceInput {
    musicXml: string
    origin: ChartSourceOrigin
    readings?: number
    readingDifferences?: number
    proofed?: boolean
    note?: string
}

export type SaveChartSourceResult =
    | { ok: true; record: ChartSourceRecord; replaced: boolean }
    | { ok: false; code: "too_large" | "not_valid" | "readings_disagree"; message: string; errors?: string[]; stats?: MusicXmlStats }

/** What the row must look like for a source to sit beside it. */
export function rowTakesSource(row: Record<string, unknown>): boolean {
    const mime = typeof row.mimeType === "string" ? row.mimeType : ""
    const name = typeof row.name === "string" ? row.name.toLowerCase() : ""
    return mime === "application/pdf" || mime.startsWith("image/") || name.endsWith(".pdf")
}

export function readChartSourceRecord(row: Record<string, unknown> | undefined | null): ChartSourceRecord | null {
    const s = row?.chartSource as ChartSourceRecord | undefined
    return s && s.kind === "musicxml" && typeof s.storagePath === "string" ? s : null
}

export async function saveChartSource(
    db: Firestore,
    fileId: string,
    orgId: string,
    uid: string,
    existing: Record<string, unknown>,
    input: SaveChartSourceInput,
): Promise<SaveChartSourceResult> {
    const buffer = Buffer.from(input.musicXml, "utf-8")
    if (buffer.byteLength > CHART_SOURCE_MAX_BYTES) {
        return { ok: false, code: "too_large", message: `The source is ${buffer.byteLength} bytes; the limit is ${CHART_SOURCE_MAX_BYTES}.` }
    }
    const check = checkMusicXml(input.musicXml)
    if (!check.ok) {
        return {
            ok: false,
            code: "not_valid",
            message: "The source was not stored because the music in it does not add up.",
            errors: check.errors,
            stats: check.stats,
        }
    }
    if (input.origin === "pdf-reading" && (input.readingDifferences ?? 0) > 0) {
        return {
            ok: false,
            code: "readings_disagree",
            message: `The readings of the PDF disagree in ${input.readingDifferences} place(s). Settle them against the PDF before storing a source.`,
        }
    }

    const storagePath = await uploadChartSourceToStorage(fileId, buffer, orgId)
    const record: ChartSourceRecord = {
        kind: "musicxml",
        storagePath,
        bytes: buffer.byteLength,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        origin: input.origin,
        addedAt: new Date().toISOString(),
        addedBy: uid,
        ...check.stats,
        ...(input.readings !== undefined ? { readings: input.readings } : {}),
        ...(input.readingDifferences !== undefined ? { readingDifferences: input.readingDifferences } : {}),
        proofed: input.proofed === true,
        ...(input.note ? { note: input.note.slice(0, 500) } : {}),
    }
    // `fifths` is a property of the check, not of the stored record.
    delete (record as unknown as Record<string, unknown>).fifths
    await db.collection("library_index").doc(fileId).update({ chartSource: record })
    return { ok: true, record, replaced: readChartSourceRecord(existing) !== null }
}

export async function loadChartSource(row: Record<string, unknown>): Promise<{ musicXml: string; record: ChartSourceRecord } | null> {
    const record = readChartSourceRecord(row)
    if (!record) return null
    const got = await downloadFromStoragePath(record.storagePath)
    if (!got.success) return null
    return { musicXml: got.data.buffer.toString("utf-8"), record }
}

/** Remove a chart's source: the row field first, then the Storage object. */
export async function removeChartSource(db: Firestore, fileId: string, row: Record<string, unknown>): Promise<boolean> {
    const record = readChartSourceRecord(row)
    if (!record) return false
    await db.collection("library_index").doc(fileId).update({ chartSource: FieldValue.delete() })
    await deleteStorageObjectAtPath(record.storagePath).catch(() => undefined)
    return true
}

/** For delete_chart: drop the Storage object of a row that is going away. */
export async function deleteChartSourceObject(fileId: string): Promise<void> {
    await deleteStorageObjectAtPath(getChartSourceStoragePath(fileId)).catch(() => undefined)
}
