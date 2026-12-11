/**
 * Service recording E: the one place a value becomes XML text. Pure.
 * Removes what XML 1.0 forbids (control characters other than tab, newline and
 * carriage return, lone surrogates, U+FFFE and U+FFFF), then escapes `& < > " '`.
 * Escaping `>` also defuses `]]>`. Every interpolated value in a feed goes through it.
 */
export function xmlText(v: unknown): string {
    const s = typeof v === "string" ? v : String(v ?? "")
    let out = ""
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        let keep: string | null = null
        if (c === 0x9 || c === 0xa || c === 0xd || (c >= 0x20 && c <= 0xd7ff) || (c >= 0xe000 && c <= 0xfffd)) keep = s[i]
        else if (c >= 0xd800 && c <= 0xdbff) {
            const n = s.charCodeAt(i + 1)
            if (n >= 0xdc00 && n <= 0xdfff) {
                keep = s[i] + s[i + 1]
                i++
            }
        }
        if (keep === null) continue
        out += keep === "&" ? "&amp;" : keep === "<" ? "&lt;" : keep === ">" ? "&gt;" : keep === '"' ? "&quot;" : keep === "'" ? "&apos;" : keep
    }
    return out
}

/** `<name attr="v">text</name>` with the text and attribute values escaped; `name` and attribute names are fixed by the caller. */
export function xmlEl(name: string, text: unknown, attrs?: Record<string, unknown>): string {
    return `<${name}${xmlAttrs(attrs)}>${xmlText(text)}</${name}>`
}

/** `<name attr="v"/>`. */
export function xmlEmpty(name: string, attrs?: Record<string, unknown>): string {
    return `<${name}${xmlAttrs(attrs)}/>`
}

function xmlAttrs(attrs?: Record<string, unknown>): string {
    return attrs ? Object.entries(attrs).map(([k, v]) => ` ${k}="${xmlText(v)}"`).join("") : ""
}
