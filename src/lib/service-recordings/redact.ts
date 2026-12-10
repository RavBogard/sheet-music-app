/**
 * Service recording: strips secrets from text a recorder sends back (log
 * lines, ack messages) before it is stored. Each shape is replaced with a
 * marker that says what was there, never any part of the secret itself.
 *
 *   - a device token: `crrec_<recorderId>.<secret>`, whole
 *   - a bearer token: `Bearer <anything>`, and the app's own `crl_…` MCP tokens
 *   - a pairing code: four dashed groups of five from the code alphabet
 *     (any case), or the twenty symbols run together in capitals
 *   - a signed URL: the whole query string of any http(s) URL, and the
 *     signing parameters (X-Goog-*, X-Amz-*, Signature, upload_id, token…)
 *     wherever they appear on their own
 *
 * Over-redacting is the safe direction: a log line loses a URL's query, which
 * a person reading it never needs.
 */

const CODE = "[A-HJ-NP-Z2-9]"

const RULES: Array<[RegExp, string]> = [
    [/crrec_[A-Za-z0-9._-]*/g, "crrec_[redacted]"],
    [/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]"],
    [/\bcrl_[A-Za-z0-9_.-]+/g, "crl_[redacted]"],
    [/(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, "$1?[redacted]"],
    [
        /\b(X-Goog-[A-Za-z-]+|X-Amz-[A-Za-z-]+|GoogleAccessId|Signature|upload_id|uploadId|Expires|access_token|token|sig|key)=[^\s&"'<>]+/gi,
        "$1=[redacted]",
    ],
    [new RegExp(`\\b${CODE}{5}-${CODE}{5}-${CODE}{5}-${CODE}{5}\\b`, "gi"), "[pairing-code redacted]"],
    [new RegExp(`\\b${CODE}{20}\\b`, "g"), "[pairing-code redacted]"],
]

export function redactSecrets(text: string): string {
    let out = text
    for (const [re, marker] of RULES) out = out.replace(re, marker)
    return out
}

/** Redacts, then cuts to at most `max` characters. */
export function redactAndCap(text: string, max: number): string {
    const r = redactSecrets(text)
    return r.length > max ? r.slice(0, max) : r
}
