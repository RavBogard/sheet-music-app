/**
 * How many file bytes one MCP call can really carry inline, as base64.
 *
 * Every MCP surface is a Vercel Function (src/app/api/{mcp,ops/mcp,platform/mcp}/route.ts).
 * Vercel refuses a request body or a non-streaming response body over 4.5 MB
 * before or after our code runs (the same limit the recordings upload and the
 * public reader chart already design around: src/lib/recordings/direct-upload-server.ts,
 * src/lib/reader-music-public.ts). Nothing in next.config.ts, vercel.json or
 * the route config raises it. The MCP transport (transport.ts) sets its own
 * request body limit to this same number, so the platform's limit is the only
 * one a call meets.
 *
 * Base64 is 4/3 of the raw bytes, and the JSON-RPC envelope, the tool result's
 * JSON and any SSE framing sit around it. 3 MiB raw is 4 MiB of base64, which
 * leaves about 300 KB of the 4.5 MB for everything else; that is the house
 * margin (MAX_PUBLIC_READER_CHART_BYTES keeps the same 4 MiB). Above this, a
 * call either never reaches the function (413 from the platform) or its answer
 * is cut off, and the caller sees a dead call instead of a reason.
 */
export const VERCEL_BODY_LIMIT_BYTES = 4_500_000
export const MCP_INLINE_FILE_MAX_BYTES = 3 * 1024 * 1024

/** The ceiling in words, for descriptions and refusals ("3 MB"). */
export const MCP_INLINE_FILE_MAX_LABEL = "3 MB"
