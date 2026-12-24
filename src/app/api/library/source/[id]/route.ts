import { NextResponse } from "next/server"
import { initAdmin, getFirestore } from "@/lib/firebase-admin"
import { createApiHandler } from "@/lib/api-wrapper"
import { checkRateLimit } from "@/lib/rate-limit"
import { hasBrowserFetchMetadata } from "@/lib/drive-file-auth"
import { httpError } from "@/lib/http/error-envelope"
import { verifyBearer } from "@/lib/mcp/auth"
import { logger } from "@/lib/logger"
import { chartLinkGate } from "@/lib/library/open-by-link"
import { loadChartSource } from "@/lib/library/chart-source"

/**
 * A chart's MusicXML source, by the chart's fileId. The sibling of
 * `/api/library/file/[id]`, behind the same gate: whoever may open the chart's
 * PDF may open its source, and nobody else.
 *
 * A source can be replaced in place, so the response is never CDN-cached. The
 * viewer keeps its own offline copy and revalidates with the ETag.
 */
export const dynamic = "force-dynamic"

const NO_STORE = { "Cache-Control": "no-store" }

export const GET = createApiHandler(
    async (ctx) => {
        const limited = await checkRateLimit(ctx.req, "chart")
        if (limited) return limited

        const id = ctx.params?.id
        if (!id) return httpError(400, "invalid_request", "Missing file id.", {}, undefined, NO_STORE)

        let isTrusted = !!ctx.auth || hasBrowserFetchMetadata(ctx.req)
        if (!isTrusted && ctx.req.headers.get("authorization")?.toLowerCase().startsWith("bearer ")) {
            const bearer = await verifyBearer(ctx.req)
            if ("uid" in bearer) isTrusted = true
        }
        const gate = await chartLinkGate(ctx.req, ctx.auth, id)
        if (gate.mode === "refused") {
            return httpError(
                gate.status,
                gate.status === 404 ? "file_not_found" : "unauthenticated",
                gate.reason,
                { fileId: id },
                undefined,
                NO_STORE,
            )
        }
        if (gate.mode === "member") isTrusted = true
        if (!isTrusted) {
            return httpError(401, "unauthenticated", "Sign in to open this chart's source.", { fileId: id }, undefined, NO_STORE)
        }

        try {
            if (!initAdmin()) {
                return httpError(500, "server_error", "Server not ready.", { code: "FIREBASE_NOT_INITIALIZED" }, undefined, NO_STORE)
            }
            const doc = await getFirestore().collection("library_index").doc(id).get()
            const loaded = doc.exists ? await loadChartSource(doc.data() as Record<string, unknown>) : null
            if (!loaded) {
                return httpError(404, "file_not_found", "This chart has no source.", { fileId: id }, undefined, NO_STORE)
            }
            const etag = `"${loaded.record.sha256}"`
            if (ctx.req.headers.get("if-none-match") === etag) {
                return new NextResponse(null, { status: 304, headers: { ETag: etag, "Cache-Control": "private, no-cache" } })
            }
            return new NextResponse(loaded.musicXml, {
                status: 200,
                headers: {
                    "Content-Type": "application/vnd.recordare.musicxml+xml; charset=utf-8",
                    "Cache-Control": "private, no-cache",
                    ETag: etag,
                },
            })
        } catch (error) {
            logger.error(`[ChartSource] Unexpected error for ${id}:`, error)
            return httpError(502, "upstream_unavailable", "The chart's source is temporarily unavailable.", { fileId: id }, undefined, NO_STORE)
        }
    },
    { requireAuth: false },
)
