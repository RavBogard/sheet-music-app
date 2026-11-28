/**
 * Which OAuth redirect URIs the authorize endpoint may approve WITHOUT asking.
 *
 * Registration is open (RFC 7591 Dynamic Client Registration), so a client and
 * its redirect_uri prove nothing about who is on the other end. The owner chose
 * no consent screen for the normal Claude connection; that experience is kept
 * only for Claude's own hosted callback. Every other redirect_uri, including
 * every loopback URI, gets a consent page and a POST before a code is minted.
 *
 * The match is EXACT on the whole URI string: no prefix, no wildcard, no host
 * match, no normalisation. A look-alike (another host, a trailing slash, an
 * added query, a dot segment, a different case) is simply not on the list and
 * falls to the consent page, which is the safe direction.
 *
 * Pure: no Firestore, no request.
 */

/** Claude's hosted OAuth callbacks (claude.ai and claude.com). */
export const DEFAULT_TRUSTED_REDIRECTS: readonly string[] = [
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
]

/**
 * Parse `MCP_OAUTH_TRUSTED_REDIRECTS` (comma-separated exact URIs). Strict: an
 * entry is kept only when it parses as a URL, is https, carries no userinfo or
 * fragment, and is already in its canonical form (so what is trusted is exactly
 * what a client must send). Anything else is ignored, never widened.
 */
export function parseTrustedRedirects(raw: string | null | undefined): string[] {
    if (!raw) return []
    const out: string[] = []
    for (const part of raw.split(",")) {
        const entry = part.trim()
        if (!entry) continue
        let u: URL
        try {
            u = new URL(entry)
        } catch {
            continue
        }
        if (u.protocol !== "https:") continue
        if (u.username || u.password || u.hash) continue
        if (!u.hostname) continue
        if (u.href !== entry) continue
        if (!out.includes(entry)) out.push(entry)
    }
    return out
}

/** The full trusted list: the defaults plus any configured extras. */
export function trustedRedirects(envValue: string | null | undefined = process.env.MCP_OAUTH_TRUSTED_REDIRECTS): string[] {
    const extra = parseTrustedRedirects(envValue)
    return [...DEFAULT_TRUSTED_REDIRECTS, ...extra.filter((e) => !DEFAULT_TRUSTED_REDIRECTS.includes(e))]
}

/** True only when `redirectUri` is, character for character, on the trusted list. */
export function isTrustedRedirect(
    redirectUri: string,
    envValue: string | null | undefined = process.env.MCP_OAUTH_TRUSTED_REDIRECTS,
): boolean {
    if (typeof redirectUri !== "string" || !redirectUri) return false
    return trustedRedirects(envValue).some((t) => t === redirectUri)
}
