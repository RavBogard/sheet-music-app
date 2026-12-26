import { withMcpAuth } from "mcp-handler"
import type { AuthInfo, McpServer } from "@/lib/mcp/sdk"
import { verifyBearer } from "@/lib/mcp/auth"
import { mcpPublicOrigin } from "@/lib/mcp/public-origin"
import {
    registerReadTools,
    registerWriteTools,
    registerMonitorTools,
    registerChartUploadTools,
    registerTestTokenTools,
    registerMintAdminBearerTools,
    registerSetlistReaderBearerTools,
    registerRosterTools,
    registerObservabilityTools,
    registerBatchIntakeTools,
    registerChartInboxTools,
    registerChartSourceTools,
    registerAuthoredChartTools,
    registerCollectionAdminTools,
    registerStageMapTools,
    registerMonitorMapTools,
    registerRecorderTools,
} from "@/lib/mcp/tools"
import { withInputValidation } from "@/lib/mcp/input-validation"
import { withScopedBearer } from "@/lib/mcp/scoped-bearer-gate"
import { forSurface, type Surface } from "@/lib/mcp/surfaces"
import { withFeatureGates, withoutTools, withTenantPin } from "@/lib/mcp/tenant-tools"
import { hasFeature } from "@/lib/org/features"
import { createTenantDispatcher, type RouteHandler, type RouteOpts } from "@/lib/mcp/tenant-dispatch"
import { explicitAuthInfo } from "@/lib/mcp/request-auth"
import { createMcpTransport, withNoStore } from "@/lib/mcp/transport"
import { titleWordsFor, withAnnotations } from "@/lib/mcp/tool-annotations"
import type { OrgId } from "@/lib/org/types"
import { isBandTenant } from "@/lib/org/vocab"
import { withBandToolText } from "@/lib/mcp/band-tool-text"

/**
 * The MCP handler, built once per surface — audit item (p).
 *
 * Both servers are the SAME server with a different menu. Every registration,
 * every auth check and every response transform below was `route.ts` before
 * this file existed; the only new thing is `forSurface`, which decides which
 * tools get registered. Keeping one builder is the point: an auth fix or a
 * response-shape fix can never land on one surface and miss the other.
 *
 * Nothing here grants or removes a permission. Each tool keeps the gate it
 * already had — a tool absent from a surface is absent from that MENU, not from
 * the caller's rights.
 */

// W-01 Task 6's `.paul/AGENT-GUIDE.md` read moved to agent-guide.ts in
// multi-tenant phase 4: authoring instructions are per tenant (CRC is still
// served that file unchanged), chosen by tenant-dispatch.ts.

/**
 * What an ops client reads on connect instead of the authoring guide. The
 * authoring guide is about staging a service and confirming before committing;
 * none of that describes a backfill, and handing it to an ops agent would be
 * telling it the wrong thing confidently.
 */
const OPS_INSTRUCTIONS = `# centralreform.live — OPS surface

This is the operations server. It carries backfills, dedupe and salvage,
bond review, the AI enrichment queue, bridge housekeeping, observability
dumps, test accounts, and credential minting.

The authoring tools — setlists, tracks, templates, books, roster, library
search, chart upload, monitor mixing — are NOT here. They are on the default
server at /api/mcp. If you are building or editing a service, you are
connected to the wrong one.

Everything here is admin-gated and most of it is dryRun-default. Read the
dryRun output before you pass dryRun:false. Several of these tools are
one-shot migrations that have already run; running one again is rarely what
anybody wants.`

async function verifyToken(
    req: Request,
    bearerToken?: string,
): Promise<AuthInfo | undefined> {
    if (!bearerToken) return undefined
    const result = await verifyBearer(req)
    if (result instanceof Response) return undefined
    return {
        token: bearerToken,
        clientId: result.uid,
        scopes: [],
        // tokenId + parentTokenId are forwarded so admin-only tools
        // (mint_admin_bearer) can enforce root-only minting from the caller's
        // token identity. uid is the only field every other tool reads today;
        // orgId (v11-02-01) is forwarded so read/write tools can resolve the
        // caller's tenant via orgFrom(extra).
        extra: {
            uid: result.uid,
            tokenId: result.tokenId,
            parentTokenId: result.parentTokenId,
            orgId: result.orgId,
            // Scoped credentials (kind:"setlist_reader") carry an explicit
            // tool allow-list; null on every full-access bearer. The
            // withScopedBearer gate is the enforcement point — these extras
            // exist so tools can also read the caller's scope.
            kind: result.kind,
            allowedTools: result.allowedTools,
        },
    }
}

/**
 * Multi-tenant phase 4: one surface's MCP server with the given instructions,
 * minus `dropTools` (a tenant's switched-off features; empty for ops).
 * Phase 6: every feature tool's handler also checks the caller's tenant
 * (withFeatureGates), on both surfaces.
 * Every tool carries its MCP annotations (tool-annotations.ts), its title in
 * the tenant's words where the surface has a tenant (`orgId`; ops has none).
 * Every tool validates its own input (input-validation.ts, innermost so it
 * runs before any gate) and answers a bad call with the validation_error
 * envelope directly.
 *
 * The transport (transport.ts) is the SDK's createMcpHandler: 2026-07-28 and
 * the 2025 revisions from one endpoint, the exact address only, the AuthInfo
 * our own code verified passed explicitly.
 */
function createSurfaceHandler(
    surface: Surface,
    endpoint: string,
    instructions: string | undefined,
    dropTools: ReadonlySet<string> = new Set(),
    orgId?: OrgId,
): RouteHandler {
    const words = titleWordsFor(orgId)
    // A server built for one tenant refuses a caller of another (withTenantPin).
    const pinned = (s: McpServer) => (orgId ? withTenantPin(s, orgId) : s)
    // A band's list describes gigs, not services (band-tool-text.ts).
    const described = (s: McpServer) => (orgId && isBandTenant(orgId) ? withBandToolText(s) : s)
    const served = createMcpTransport(
        (rawServer) => {
            const server = withoutTools(
                withFeatureGates(forSurface(withAnnotations(pinned(withInputValidation(described(rawServer))), words), surface), hasFeature),
                dropTools,
            )
            registerReadTools(server)
            registerWriteTools(server)
            registerMonitorTools(server)
            registerChartUploadTools(server)
            registerTestTokenTools(server)
            registerMintAdminBearerTools(server)
            registerSetlistReaderBearerTools(server)
            registerRosterTools(server)
            registerObservabilityTools(server)
            registerBatchIntakeTools(server)
            registerChartInboxTools(server)
            registerAuthoredChartTools(server)
            registerCollectionAdminTools(server)
            registerStageMapTools(server)
            registerMonitorMapTools(server)
            registerRecorderTools(server)
            registerChartSourceTools(server)
        },
        {
            endpoint,
            logContext: { surface, ...(orgId ? { orgId } : {}) },
            serverInfo: {
                name: surface === "ops" ? "centralreform-live-ops" : "centralreform-live",
                version: "1.0.0",
            },
            ...(instructions ? { instructions } : {}),
        },
    )
    // Only the explicitly passed, verified AuthInfo; nothing else is served.
    return async (req: Request, opts?: RouteOpts): Promise<Response> => {
        const authInfo = explicitAuthInfo(opts)
        if (!authInfo) return unauthenticatedFallback()
        return served(req, { authInfo: authInfo as AuthInfo })
    }
}

/** Reached only if a wrapper above drops the verified caller; never served. */
function unauthenticatedFallback(): Response {
    return new Response(JSON.stringify({ error: "invalid_token", error_description: "No authorization provided" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
    })
}

/**
 * Build the route handler for one surface.
 *
 * `basePath` + "/mcp" is the one address the surface answers on, so the
 * authoring server is `/api` → `/api/mcp` (unchanged, because that is the URL
 * in Daniel's Claude Desktop config and it must keep working), and ops is
 * `/api/ops` → `/api/ops/mcp`. Any other path reaching the handler gets the
 * same 404 mcp-handler 1.x gave it (after auth, as before).
 *
 * The chain, outermost first:
 *   1. the exported handler drops any second argument (Next.js passes its own
 *      `{ params }` context there), so nothing a caller supplies can choose a
 *      caller or a tenant;
 *   2. `Cache-Control: no-store` on whatever comes back (transport.ts);
 *   3. the `crl_read_` gate (scoped-bearer-gate.ts), unchanged;
 *   4. the bearer verified in OUR code (verifyBearer through verifyToken),
 *      with mcp-handler's withMcpAuth answering the same 401 +
 *      WWW-Authenticate + resource_metadata as before when there is none;
 *   5. the verified AuthInfo passed explicitly as `{ authInfo }`: to the
 *      tenant dispatcher (authoring), which picks the token's tenant's server,
 *      or straight to the ops server; then to the SDK's handler.
 */
export function buildMcpHandler(surface: Surface, basePath: string) {
    const endpoint = `${basePath.replace(/\/$/, "")}/mcp`

    // mcp-handler's own 401 for this route (the challenge pinned by
    // mt-p3-mcp-challenge.golden.test.ts): withMcpAuth with a verifier that
    // finds no bearer. The dispatcher answers with it when it has no caller.
    const challenge = async (req: Request): Promise<Response> =>
        withMcpAuth(
            async () => new Response(null, { status: 500 }),
            async () => undefined,
            { required: true, resourceUrl: await mcpPublicOrigin(req) },
        )(req)

    // Multi-tenant phase 4: the authoring surface dispatches by the token's
    // tenant (the verified AuthInfo passed to it) to a cached handler with
    // that tenant's instructions and tool list. Ops keeps one handler.
    const baseHandler: RouteHandler =
        surface === "authoring"
            ? createTenantDispatcher(
                  (plan) => createSurfaceHandler(surface, endpoint, plan.instructions, plan.dropTools, plan.orgId),
                  { unauthenticated: challenge },
              )
            : createSurfaceHandler(surface, endpoint, OPS_INSTRUCTIONS)

    // Multi-tenant phase 3: the 401 challenge's `resource_metadata` names the
    // request tenant's address (mcpPublicOrigin), the same origin the
    // .well-known metadata routes use.
    //
    // withMcpAuth calls our verifier on every request and, only when it
    // returns an AuthInfo (and not otherwise), calls the inner function. The
    // AuthInfo handed on is the one OUR verifier returned for THIS request,
    // captured here; `req.auth`, which withMcpAuth also sets, is never read.
    const authedHandler = async (req: Request): Promise<Response> => {
        let verified: AuthInfo | undefined
        const verify = async (r: Request, bearer?: string): Promise<AuthInfo | undefined> => {
            verified = await verifyToken(r, bearer)
            return verified
        }
        return withMcpAuth(
            (r: Request) => (verified ? baseHandler(r, { authInfo: verified }) : challenge(r)),
            verify,
            { required: true, resourceUrl: await mcpPublicOrigin(req) },
        )(req)
    }

    // `setlist_reader` gate (read-only, long-lived `crl_read_` credentials).
    // Non-`crl_read_` bearers pass straight through.
    const scopedHandler = withScopedBearer(authedHandler)

    // The exported route handler: the Request only.
    const routed = withNoStore(scopedHandler)
    return (req: Request, _ctx?: unknown): Promise<Response> => routed(req)
}
