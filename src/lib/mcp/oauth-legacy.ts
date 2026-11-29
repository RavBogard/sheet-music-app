/**
 * OAuth access tokens minted before access tokens expired: what they look like
 * and when they stop working. Pure (no imports), so tokens.ts and
 * oauth-tokens.ts can both use it without importing each other.
 */

/** The kind on every OAuth access row minted since access tokens expire. */
export const OAUTH_ACCESS_KIND = "oauth"

/** The label every OAuth token minted before this change carries. */
export const LEGACY_OAUTH_LABEL_PREFIX = "Claude OAuth — "

/**
 * OAuth access tokens minted before access tokens expired have no expiry.
 * They are honoured until this instant (2026-12-31T00:00:00Z, about 30 days
 * after the change shipped) so that no connection breaks on deploy, and are
 * refused from then on; the client then reconnects and receives an expiring
 * token with a refresh token. Only that legacy kind is affected (see
 * isLegacyOAuthToken). Remove this constant and the legacy branch after the
 * cutoff has passed.
 */
export const LEGACY_OAUTH_TOKEN_CUTOFF_MS = Date.UTC(2026, 11, 31, 0, 0, 0)

/**
 * An OAuth access token minted before this change: a kind-less `crl_live_` row
 * carrying the label the old token endpoint always wrote, no parent and no TTL.
 * POST /api/mcp/tokens refuses labels starting "Claude OAuth" (any case, any
 * separator), so a hand-minted token cannot take this shape from now on.
 */
export function isLegacyOAuthToken(data: Record<string, unknown>, raw: string | null): boolean {
    return (
        (data.kind === undefined || data.kind === null || data.kind === "") &&
        (raw === null || raw.startsWith("crl_live_")) &&
        typeof data.label === "string" &&
        data.label.startsWith(LEGACY_OAUTH_LABEL_PREFIX) &&
        !data.parentTokenId &&
        data.ttlExpiresAt === undefined
    )
}

/** A label a hand-minted token may not take: "Claude OAuth…", any case, any separator. */
export function isReservedOAuthLabel(label: string): boolean {
    return /^\s*claude[^a-z0-9]*oauth/i.test(label)
}
