/**
 * Service recording: strips secrets from text a recorder sends back (log
 * lines, ack messages) before it is stored. Each shape is replaced with a
 * marker that says what was there, never any part of the secret itself.
 *
 *   - a device token: `crrec_<recorderId>.<secret>`, whole; and the second
 *     half of one split across two lines
 *   - a bearer token, any `Authorization:` value (Basic, Digest…) and the
 *     app's own `crl_…` MCP tokens
 *   - named secrets in `key: value`, `key=value` and JSON form: any key ending
 *     in token, secret, password, private_key, client_secret, api_key/apikey
 *   - a PEM block, including a lone `-----BEGIN … KEY-----` line and the
 *     base64 body lines after it
 *   - any base64 or hex run of 40 or more characters
 *   - a pairing code: four dashed groups of five from the code alphabet, or
 *     the twenty symbols run together, in any case
 *   - a signed URL: the whole query string of any http(s) URL, and the
 *     signing parameters (X-Goog-*, X-Amz-*, Signature, upload_id, token…)
 *     wherever they appear on their own
 *
 * Over-redacting is the safe direction: a log line loses a URL's query or a
 * long identifier, which a person reading it never needs.
 */

const CODE = "[A-HJ-NP-Z2-9]"
const SECRET_KEY = String.raw`[A-Za-z0-9_.-]{0,40}(?:token|secret|password|passwd|pwd|passphrase|credentials?|private_?key|client_?secret|api_?key|apikey)`

/**
 * No line is redacted past this length: the rules are regular expressions run
 * on text a device sends, and a few are slow on a very long crafted line.
 * Stored lines are cut far shorter than this afterwards.
 */
export const REDACT_LINE_MAX = 1024
const cut = (l: string) => (l.length > REDACT_LINE_MAX ? l.slice(0, REDACT_LINE_MAX) : l)

const RULES: Array<[RegExp, string]> = [
    [/-----BEGIN [^-\r\n]*-----[\s\S]*?(?:-----END [^-\r\n]*-----|$)/g, "[pem redacted]"],
    [/crrec_[A-Za-z0-9._-]*/g, "crrec_[redacted]"],
    [/\b(Authorization["']?\s*[:=]\s*["']?)[^\r\n"']+/gi, "$1[redacted]"],
    [/\bBearer\s+[^\s"',;]+/gi, "Bearer [redacted]"],
    [/\bBasic\s+[A-Za-z0-9+/=]{4,}/gi, "Basic [redacted]"],
    [/\bcrl_[A-Za-z0-9_.-]+/g, "crl_[redacted]"],
    // JSON and quoted: "access_token": "…"  /  'password': '…'
    [new RegExp(String.raw`(["'])(${SECRET_KEY})\1(\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;}\]]+)`, "gi"), `$1$2$1$3"[redacted]"`],
    // Bare: password: hunter2  /  client_secret=abc
    [new RegExp(String.raw`\b(${SECRET_KEY})(\s*[:=]\s*)(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s,;&}\]]+)`, "gi"), "$1$2[redacted]"],
    [/(https?:\/\/[^\s?#"'<>]+)\?[^\s#"'<>]*/gi, "$1?[redacted]"],
    [
        /\b(X-Goog-[A-Za-z-]+|X-Amz-[A-Za-z-]+|GoogleAccessId|Signature|upload_id|uploadId|Expires|access_token|token|sig|key)=[^\s&"'<>]+/gi,
        "$1=[redacted]",
    ],
    [new RegExp(`\\b${CODE}{5}-${CODE}{5}-${CODE}{5}-${CODE}{5}\\b`, "gi"), "[pairing-code redacted]"],
    [new RegExp(`\\b${CODE}{20}\\b`, "gi"), "[pairing-code redacted]"],
    // Long base64 / base64url / hex runs (keys, hashes, tokens of any kind).
    [/[A-Za-z0-9+/_-]{40,}={0,2}/g, "[long-token redacted]"],
]

function redactOne(text: string): string {
    let out = text
    for (const [re, marker] of RULES) out = out.replace(re, marker)
    return out
}

const PEM_BEGIN = /-----BEGIN [^-\r\n]*-----/
const PEM_END = /-----END [^-\r\n]*-----/
const PEM_BODY = /^\s*[A-Za-z0-9+/=]+\s*$|^\s*[A-Za-z-]+:\s.*$|^\s*$/
const TOKEN_TAIL_PREV = /crrec_[A-Za-z0-9._-]*\s*$/
const TOKEN_TAIL_NEXT = /^\s*[A-Za-z0-9._-]{8,}/

/**
 * Redacts a sequence of lines where a secret can span lines: a PEM block
 * (BEGIN line, body lines, END line) is replaced line by line, and a line
 * that starts with a long token-alphabet run right after a line ending in
 * `crrec_…` loses that run (the second half of a split device token).
 */
export function redactLines(input: readonly string[]): string[] {
    const lines = input.map(cut)
    const out: string[] = []
    let inPem = false
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i]
        if (inPem) {
            if (PEM_END.test(line)) {
                inPem = false
                out.push(redactOne(line.replace(/^[\s\S]*?-----END [^-\r\n]*-----/, "[pem redacted]")))
                continue
            }
            if (PEM_BODY.test(line)) {
                out.push("[pem redacted]")
                continue
            }
            inPem = false
        }
        if (PEM_BEGIN.test(line) && !PEM_END.test(line.slice(line.search(PEM_BEGIN)))) inPem = true
        if (i > 0 && TOKEN_TAIL_PREV.test(lines[i - 1])) line = line.replace(TOKEN_TAIL_NEXT, (m) => m.replace(/[A-Za-z0-9._-]{8,}/, "[redacted]"))
        out.push(redactOne(line))
    }
    return out
}

/** Redacts one piece of text; text with line breaks is redacted line-aware. */
export function redactSecrets(text: string): string {
    if (!/[\r\n]/.test(text)) return redactOne(cut(text))
    return redactLines(text.split(/\r?\n/)).join("\n")
}

/** Redacts, then cuts to at most `max` characters. */
export function redactAndCap(text: string, max: number): string {
    const r = redactSecrets(text)
    return r.length > max ? r.slice(0, max) : r
}
