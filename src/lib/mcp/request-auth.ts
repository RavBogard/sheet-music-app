import { DEFAULT_ORG_ID } from "@/lib/org/registry"
import type { OrgId } from "@/lib/org/types"

/**
 * The ONLY place MCP code reads the verified caller off a request.
 *
 * Today (`@modelcontextprotocol/sdk` v1 + `mcp-handler` v1):
 *   - a tool handler is called as `(args, extra)` and the verified bearer is at
 *     `extra.authInfo`;
 *   - mcp-handler's `withMcpAuth` stashes the same AuthInfo on the Request as
 *     `req.auth`, which the authoring tenant dispatcher reads.
 *
 * After the SDK v2 move (`@modelcontextprotocol/server` 2.x):
 *   - a tool handler is called as `(args, ctx)` and the AuthInfo is at
 *     `ctx.http.authInfo`;
 *   - there is no `req.auth`; the route verifies the bearer itself and passes
 *     the AuthInfo explicitly (`handler.fetch(req, { authInfo })`).
 *
 * Every function here accepts BOTH shapes, so the swap changes no caller.
 * `tests` sweep src/lib/mcp and the three MCP routes and fail if anything else
 * reads `.authInfo` or `req.auth` (request-auth-sweep.test.ts).
 *
 * The AuthInfo `extra` record is built in exactly two places, from the
 * verified bearer: build-handler.ts `verifyToken` (authoring and ops:
 * uid, tokenId, parentTokenId, orgId, kind, allowedTools) and
 * platform/handler.ts (uid, tokenId, kind:"platform", email). Callers read
 * uid, tokenId, parentTokenId, orgId, kind, readOnly and email; nothing reads
 * the AuthInfo's `token`, `clientId` or `scopes`.
 */

/** The AuthInfo fields MCP code reads. Structural, so it fits v1's and v2's AuthInfo. */
export interface AuthInfoLike {
    extra?: Record<string, unknown>
}

/**
 * What a tool handler receives as its last argument: v1's `extra`
 * (`authInfo`) or v2's `ctx` (`http.authInfo`). Both optional, so either
 * object type-checks without a cast.
 */
export interface ToolAuthSource {
    authInfo?: AuthInfoLike
    http?: { authInfo?: AuthInfoLike }
}

/** What a route passes beside the Request once it verifies the bearer itself (SDK v2). */
export interface RouteAuthSource {
    authInfo?: AuthInfoLike
}

/** A Request as mcp-handler v1's `withMcpAuth` leaves it. */
type RequestWithAuth = Request & { auth?: AuthInfoLike }

/** The normalised caller. Every field is read from the verified bearer. */
export interface McpCaller {
    uid: string | null
    tokenId: string | null
    parentTokenId: string | null
    /** The bearer's tenant; DEFAULT_ORG_ID ("crc") when the token carries none. */
    orgId: OrgId
    kind: string | null
    /** A "View as this tenant" bearer, or one flagged readOnly. */
    readOnly: boolean
    /** As stored (an empty string stays empty); `emailFrom` maps empty to null. */
    email: string | null
}

function str(v: unknown): string | null {
    return typeof v === "string" && v ? v : null
}

/**
 * The AuthInfo a tool handler was called with, whichever SDK called it.
 * v1's `extra.authInfo` wins when both are present (only one ever is).
 */
export function toolAuthInfo(src: ToolAuthSource | null | undefined): AuthInfoLike | undefined {
    if (!src || typeof src !== "object") return undefined
    return src.authInfo ?? src.http?.authInfo
}

/**
 * The AuthInfo for a route-level request: the one passed explicitly (SDK v2,
 * where the route verifies the bearer itself), else the one mcp-handler v1's
 * `withMcpAuth` set on the Request.
 */
export function routeAuthInfo(req: Request, opts?: RouteAuthSource): AuthInfoLike | undefined {
    return opts?.authInfo ?? (req as RequestWithAuth).auth
}

/** Normalise an AuthInfo into the caller every MCP tool and gate reads. */
export function callerOf(info: AuthInfoLike | undefined): McpCaller {
    const e = info?.extra
    return {
        uid: str(e?.uid),
        tokenId: str(e?.tokenId),
        parentTokenId: str(e?.parentTokenId),
        orgId: str(e?.orgId) ?? DEFAULT_ORG_ID,
        kind: str(e?.kind),
        readOnly: !!e && (e.kind === "view_as" || e.readOnly === true),
        email: typeof e?.email === "string" ? e.email : null,
    }
}

/** The caller of a tool handler (never throws; uid is null when unauthenticated). */
export function toolCaller(src: ToolAuthSource | null | undefined): McpCaller {
    return callerOf(toolAuthInfo(src))
}

/** The caller of a route-level request (never throws). */
export function routeCaller(req: Request, opts?: RouteAuthSource): McpCaller {
    return callerOf(routeAuthInfo(req, opts))
}

/**
 * The tenant a route-level request is served as, FAIL CLOSED:
 *   - no AuthInfo at all, or one without a verified uid → null, and the caller
 *     must refuse (never "crc");
 *   - a verified caller whose AuthInfo has no orgId → DEFAULT_ORG_ID ("crc").
 *     That is the legacy rule verifyBearer (auth.ts) already applies to a token
 *     row with no `orgId`, so every AuthInfo built from a verified bearer
 *     carries an orgId; this branch only repeats the rule for a verifier that
 *     leaves the field out.
 */
export function routeTenant(req: Request, opts?: RouteAuthSource): OrgId | null {
    return tenantOf(routeAuthInfo(req, opts))
}

/** The same fail-closed tenant rule, for an AuthInfo already chosen. */
export function tenantOf(info: AuthInfoLike | undefined): OrgId | null {
    const c = callerOf(info)
    return c.uid ? c.orgId : null
}

/** Only the AuthInfo mcp-handler v1's withMcpAuth set on the Request (never a passed argument). */
export function requestAuthInfo(req: Request): AuthInfoLike | undefined {
    return (req as RequestWithAuth).auth
}

/** Only an explicitly passed `{ authInfo }` (never the Request's). */
export function explicitAuthInfo(opts: unknown): AuthInfoLike | undefined {
    return routeAuthOpts(opts)?.authInfo
}

/**
 * Keep only the auth argument of a route-level call. A Next.js route handler
 * is called with its own context (`{ params }`) as the second argument, which
 * must never be mistaken for, or forwarded as, the auth argument; anything that
 * is not `{ authInfo: <object> }` becomes undefined.
 */
export function routeAuthOpts(opts: unknown): RouteAuthSource | undefined {
    if (!opts || typeof opts !== "object") return undefined
    const info = (opts as RouteAuthSource).authInfo
    return info && typeof info === "object" ? { authInfo: info } : undefined
}

/** The message every tool throws when its context carries no verified uid. */
export const UNAUTHENTICATED = "Unauthenticated MCP request"

/** The verified uid, or throw `Unauthenticated MCP request`. */
export function uidFrom(src: ToolAuthSource | null | undefined): string {
    const { uid } = toolCaller(src)
    if (!uid) throw new Error(UNAUTHENTICATED)
    return uid
}

/** The verified caller's email, when the bearer carries one (platform bearers). */
export function emailFrom(src: ToolAuthSource | null | undefined): string | null {
    return toolCaller(src).email || null
}

export interface TokenIdentity {
    uid: string
    tokenId: string
    parentTokenId: string | null
    orgId: OrgId
}

/**
 * uid + the caller's own tokenId (+ parent and tenant), for the minting tools
 * that enforce root-only minting. Throws `Unauthenticated MCP request` when
 * either uid or tokenId is missing.
 */
export function tokenIdentityFrom(src: ToolAuthSource | null | undefined): TokenIdentity {
    const c = toolCaller(src)
    if (!c.uid || !c.tokenId) throw new Error(UNAUTHENTICATED)
    return { uid: c.uid, tokenId: c.tokenId, parentTokenId: c.parentTokenId, orgId: c.orgId }
}
