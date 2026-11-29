/**
 * Where /login may send a person after sign-in: a path on THIS site, or the
 * fallback.
 *
 * `next.startsWith("/") && !next.startsWith("//")` is not enough: browsers read
 * a backslash as a slash in http(s) URLs, so `/\evil.example` navigates to
 * `//evil.example`, another site. Tabs and newlines are stripped by the URL
 * parser too (`/\t/evil.example`). So:
 *   - refuse any backslash and any control character outright;
 *   - require a leading "/" that is not "//";
 *   - resolve against the page's origin and require the result to stay on it;
 *   - return only the resolved path, query and hash (never a full URL).
 *
 * Pure: the caller passes window.location.origin.
 */
function hasControlChar(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i)
        // C0, DEL, C1, and the two JavaScript line terminators.
        if (c <= 0x1f || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) return true
    }
    return false
}

export function safeNextPath(next: string | null | undefined, origin: string, fallback = "/setlists"): string {
    if (typeof next !== "string" || next.length === 0 || next.length > 2048) return fallback
    if (next.includes("\\") || hasControlChar(next)) return fallback
    if (!next.startsWith("/") || next.startsWith("//")) return fallback
    let base: URL
    let resolved: URL
    try {
        base = new URL(origin)
        resolved = new URL(next, base)
    } catch {
        return fallback
    }
    if (resolved.origin !== base.origin) return fallback
    // Dot segments collapse during resolution: `/..//evil.example`,
    // `/%2e%2e//evil.example` resolve to the pathname `//evil.example`, which
    // as a returned string is protocol-relative. Refuse that, then check the
    // final string itself and that it resolves back to this origin.
    if (resolved.pathname.startsWith("//")) return fallback
    const out = resolved.pathname + resolved.search + resolved.hash
    if (!out.startsWith("/") || out.startsWith("//") || out.includes("\\") || hasControlChar(out)) return fallback
    try {
        if (new URL(out, base).origin !== base.origin) return fallback
    } catch {
        return fallback
    }
    return out
}
