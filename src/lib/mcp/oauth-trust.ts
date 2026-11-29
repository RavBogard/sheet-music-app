/**
 * Which OAuth redirect URIs are Claude's own hosted callback.
 *
 * LABELLING ONLY. The list no longer approves anything: /authorize approves
 * without asking only when this person has pressed Allow before for the exact
 * tenant, client_id and redirect_uri (oauth-grants.ts). An attacker can start a
 * connector in their own Claude account and send the link to someone else, so
 * Claude's callback proves nothing about who started the connection. A
 * trusted callback only changes the consent page's wording ("this request
 * comes through Claude"); every other one keeps the "not checked" wording.
 *
 * The match is EXACT on the whole URI string: no prefix, no wildcard, no host
 * match, no normalisation. A look-alike (another host, a trailing slash, an
 * added query, a dot segment, a different case) is simply not on the list and
 * gets the "not checked" wording, which is the safe direction.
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
