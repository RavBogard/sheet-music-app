import { createHash } from "node:crypto"
import { logger } from "@/lib/logger"
import { getOrgConfig } from "@/lib/org/get-org-config"
import { listTenantMembers } from "@/lib/org/access"
import type { OrgConfig } from "@/lib/org/config-schema"
import type { OrgId } from "@/lib/org/types"
import { agentGuideModeOf, tenantInstructions } from "@/lib/mcp/agent-guide"
import { droppedToolsFor } from "@/lib/mcp/tenant-tools"
import { routeAuthOpts, routeTenant, type RouteAuthSource } from "@/lib/mcp/request-auth"

/**
 * Multi-tenant phase 4: the authoring MCP server answers each request with the
 * handler of the TOKEN's tenant (not the host's, so existing connectors keep
 * working: a CRC token at any address still acts as CRC). The handler differs
 * per tenant only in its `instructions` and in the tools its switched-off
 * features remove (phase 6: every tenant).
 */

/**
 * The second argument is how the verified bearer arrives once the route
 * verifies it itself (SDK v2's `handler.fetch(req, { authInfo })`). Today
 * mcp-handler v1's withMcpAuth calls the dispatcher with the Request alone and
 * the bearer rides on the Request; request-auth.ts reads whichever is there.
 */
export type RouteOpts = RouteAuthSource

export type RouteHandler = (req: Request, opts?: RouteOpts) => Promise<Response>

export interface TenantMcpPlan {
    orgId: OrgId
    instructions: string | undefined
    dropTools: ReadonlySet<string>
    /** Changes whenever the instructions or the dropped tools change. */
    key: string
}

// ── Authors (admins and band leaders), cached per tenant ────────────────────

export const AUTHORS_TTL_MS = 10 * 60_000
const authorsMemo = new Map<OrgId, { at: number; names: string[] }>()

/** Display names of the tenant's admins and band leaders, sorted. Never throws. */
export async function tenantAuthors(orgId: OrgId): Promise<string[]> {
    const hit = authorsMemo.get(orgId)
    if (hit && Date.now() - hit.at < AUTHORS_TTL_MS) return hit.names
    try {
        const members = await listTenantMembers(orgId, { roles: ["admin", "band_leader"] })
        const names = [
            ...new Set(
                members
                    .map((m) => m.profile?.displayName)
                    .filter((n): n is string => typeof n === "string" && n.trim().length > 0)
                    .map((n) => n.trim()),
            ),
        ].sort((a, b) => a.localeCompare(b))
        authorsMemo.set(orgId, { at: Date.now(), names })
        return names
    } catch (err) {
        logger.warn("[mcp] tenant authors lookup failed; guide omits them", { orgId, err: String(err) })
        return hit?.names ?? []
    }
}

// ── Plan ────────────────────────────────────────────────────────────────────

export async function planTenantMcp(orgId: OrgId): Promise<TenantMcpPlan> {
    let config: OrgConfig | null = null
    try {
        config = await getOrgConfig(orgId)
    } catch (err) {
        logger.warn("[mcp] tenant config read failed; generic instructions", { orgId, err: String(err) })
    }
    // Authors only feed the generated guide; the verbatim guide (CRC) never
    // pays for the members read.
    const authors = config && agentGuideModeOf(config) === "generated" ? await tenantAuthors(orgId) : []
    const instructions = tenantInstructions(orgId, config, authors)
    const dropTools = droppedToolsFor(orgId, config)
    const digest = createHash("sha1")
        .update(instructions ?? "<none>")
        .update("\0")
        .update([...dropTools].sort().join(","))
        .digest("hex")
        .slice(0, 16)
    return { orgId, instructions, dropTools, key: `${orgId}:${digest}` }
}

// ── Dispatcher with an LRU of built handlers ────────────────────────────────

export const TENANT_HANDLER_MAX = 50

/**
 * The token's tenant: from the AuthInfo passed in, else the one withMcpAuth
 * stashed on the request. NULL when there is no verified caller at all — the
 * dispatcher refuses rather than serving such a request as "crc". A verified
 * caller without an orgId is "crc" (the legacy rule; see routeTenant).
 */
export function tokenOrgOf(req: Request, opts?: RouteOpts): OrgId | null {
    return routeTenant(req, opts)
}

/**
 * What the dispatcher answers when it is reached with no verified caller. On
 * SDK v1 withMcpAuth (required) has already answered 401 before this point, so
 * this only fires if a wrapper drops the auth (on v2: a route that forgets to
 * pass `{ authInfo }`).
 */
function noCallerResponse(): Response {
    return new Response(
        JSON.stringify({ error: "invalid_token", error_description: "No authorization provided" }),
        { status: 401, headers: { "Content-Type": "application/json" } },
    )
}

export function createTenantDispatcher(
    build: (plan: TenantMcpPlan) => RouteHandler,
    opts?: { plan?: (orgId: OrgId) => Promise<TenantMcpPlan>; max?: number },
): RouteHandler & { cacheSize: () => number } {
    const plan = opts?.plan ?? planTenantMcp
    const max = opts?.max ?? TENANT_HANDLER_MAX
    const cache = new Map<string, RouteHandler>()

    const dispatch = async (req: Request, rawOpts?: RouteOpts): Promise<Response> => {
        const routeOpts = routeAuthOpts(rawOpts)
        const orgId = tokenOrgOf(req, routeOpts)
        if (orgId === null) {
            logger.error("[mcp] tenant dispatcher reached with no verified caller; refused")
            return noCallerResponse()
        }
        const p = await plan(orgId)
        let handler = cache.get(p.key)
        if (handler) {
            cache.delete(p.key)
        } else {
            handler = build(p)
        }
        cache.set(p.key, handler)
        while (cache.size > max) {
            const oldest = cache.keys().next().value
            if (oldest === undefined) break
            cache.delete(oldest)
        }
        return routeOpts ? handler(req, routeOpts) : handler(req)
    }
    return Object.assign(dispatch, { cacheSize: () => cache.size })
}
