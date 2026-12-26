import type { McpServer } from "@/lib/mcp/sdk"
import type { OrgConfig, OrgFeatures } from "@/lib/org/config-schema"
import { codeOrgConfig } from "@/lib/org/config-code"
import { featuresOf, type FeatureKey } from "@/lib/org/features-client"
import { toolCaller, type ToolAuthSource } from "@/lib/mcp/request-auth"
import type { OrgId } from "@/lib/org/types"

/**
 * Multi-tenant phase 4: which tools belong to which tenant feature. A tenant
 * with the feature switched off does not get these tools in its list (phase 6:
 * every tenant, crc and BL included), and the handler refuses them too
 * (withFeatureGates), so a cached or stale tool list still cannot reach one.
 * Tools not named here are always listed (charts, setlists, templates, roster
 * and the rest are always on).
 *
 *   mixer            — the 23 monitor and bridge tools (16 authoring, 7 ops);
 *                      CRC-only whatever the flag says (effectiveFeatures)
 *   driveInbox       — the shared-Drive chart inbox
 *   notifyBand       — the "setlist updated" message to the band
 *   schedulingEmails — none: no authoring tool exists only to send scheduling
 *                      email. assign_musician / unassign_musician notify as a
 *                      side effect of scheduling; phase 6 suppresses that email
 *                      and SMS in assignment-service.ts rather than removing
 *                      scheduling.
 *   todayFeed        — none: the feed is a cron and a public file, not a tool.
 *   perform          — none: Perform mode is the browser surface.
 *   stageMaps        — the 15 stage-map tools (rooms, layouts, plans, preview,
 *                      finalize, email settings)
 *   serviceRecordings — the 4 recorder tools (list, status, logs, requests) and the 2 archive reads
 *
 * open_chart_dropzone is not the Drive inbox (it is the batch upload pipeline)
 * and import_drive_folder takes the author's own folder link: both always on.
 */
export const FEATURE_TOOLS: Readonly<Record<keyof OrgFeatures, readonly string[]>> = {
    mixer: [
        "list_monitor_buses",
        "get_mix",
        "get_matrix",
        "set_send_level",
        "set_send_mute",
        "set_bus_fader",
        "set_matrix_fader",
        "set_matrix_mute",
        "get_command_status",
        "assign_monitor_bus",
        "unassign_monitor_bus",
        "get_bridge_health",
        "bridge_resync",
        "bridge_reconnect",
        "bridge_selftest",
        "bridge_restart",
        "bridge_clear_acks",
        "bridge_clear_pending_commands",
        "bridge_get_log",
        "get_monitor_limits",
        "set_monitor_limits",
        "list_saved_mixes",
        "recall_mix",
        "get_usual_mix",
        "get_desk_sync",
        "undo_usual_mix",
    ],
    driveInbox: ["get_chart_inbox", "sync_chart_inbox"],
    notifyBand: ["notify_band", "preview_notify_band"],
    schedulingEmails: [],
    todayFeed: [],
    perform: [],
    // Service recording slice A2a: recorder status, logs and requests.
    serviceRecordings: ["list_recorders", "get_recorder_status", "get_recorder_logs", "run_recorder_action", "list_service_recordings", "get_service_recording", "release_processed_services"],
    stageMaps: [
        "list_stage_rooms",
        "get_stage_room",
        "list_stage_layouts",
        "get_stage_layout",
        "get_stage_plan",
        "preview_stage_map",
        "save_stage_room",
        "save_stage_layout",
        "delete_stage_layout",
        "set_stage_plan",
        "edit_stage_plan",
        "finalize_stage_plan",
        "set_stage_recipients",
        "enable_stage_emails",
        "generate_stage_sheet",
    ],
}

/**
 * Tools a band does not get, whatever its features: prayer books and their
 * pages, a service's learned profile, service start times, and the rabbi's
 * service sheet. A band drafts a gig with draft_service (basedOnSetlistId) and
 * prints with generate_gig_packet; neither needs any of these.
 */
export const BAND_DROPPED_TOOLS: readonly string[] = [
    "list_books",
    "lookup_book_page",
    "get_service_profile",
    "reseed_service_profile",
    "propose_liturgy_bindings",
    "merge_always_rows_into_template",
    "propose_service_frame",
    "reconcile_service",
    "update_congregation_services",
    "generate_service_sheet",
]

/** Tools the tenant's switched-off features remove from its list. */
export function toolsForDisabledFeatures(features: OrgFeatures): Set<string> {
    const out = new Set<string>()
    for (const key of Object.keys(FEATURE_TOOLS) as Array<keyof OrgFeatures>) {
        if (features[key] === false) for (const t of FEATURE_TOOLS[key]) out.add(t)
    }
    return out
}

/**
 * Tools dropped from `orgId`'s list. Phase 6: the filter applies to every
 * tenant. With no config in hand the compiled config (crc, BL) or the schema
 * defaults decide (features-client featuresOf). A band also goes without
 * BAND_DROPPED_TOOLS.
 */
export function droppedToolsFor(orgId: OrgId, config: OrgConfig | null): Set<string> {
    const out = toolsForDisabledFeatures(featuresOf(config, orgId))
    if ((config ?? codeOrgConfig(orgId))?.vocabulary.mode === "band") for (const t of BAND_DROPPED_TOOLS) out.add(t)
    return out
}

const TOOL_FEATURE: ReadonlyMap<string, FeatureKey> = new Map(
    (Object.keys(FEATURE_TOOLS) as FeatureKey[]).flatMap((k) => FEATURE_TOOLS[k].map((t) => [t, k] as const)),
)

/** The feature a tool belongs to, or null for always-on tools. */
export function featureOfTool(name: string): FeatureKey | null {
    return TOOL_FEATURE.get(name) ?? null
}

const FEATURE_OFF_TEXT: Record<FeatureKey, string> = {
    mixer: "The monitor mixer is not available for this organization. It runs only for Central Reform Congregation's sound desk.",
    driveInbox: "The Chart Inbox is switched off for this organization. For a Google Drive folder you already have, use import_drive_folder with its link.",
    notifyBand: "Band notifications are switched off for this organization. Share the setlist link instead.",
    schedulingEmails: "Scheduling emails are switched off for this organization.",
    todayFeed: "The today feed is switched off for this organization.",
    perform: "Perform mode is switched off for this organization.",
    stageMaps: "Stage maps are switched off for this organization.",
    serviceRecordings: "Service recording is switched off for this organization.",
}

/** The refusal a gated handler returns: isError with plain text, never a JSON-RPC error. */
export function featureOffResult(key: FeatureKey, orgId: OrgId) {
    const envelope = { ok: false, error: "feature_off", feature: key, org: orgId, message: FEATURE_OFF_TEXT[key] }
    return {
        content: [{ type: "text" as const, text: JSON.stringify(envelope) }],
        isError: true as const,
    }
}

/** The caller's tenant without throwing (the tool's own uid check still runs). */
function callerOrg(extra: ToolAuthSource | undefined): OrgId {
    return toolCaller(extra).orgId
}

export type FeatureCheck = (orgId: OrgId, key: FeatureKey) => Promise<boolean>

/**
 * Wrap an `McpServer` so every feature tool's handler first checks the
 * caller's tenant has the feature (`isOn`, the server's hasFeature). A tenant
 * with it off gets featureOffResult. This is the second gate behind the list
 * filter: it holds for a client with a cached tool list, and on the ops
 * surface, which is not filtered per tenant.
 */
export function withFeatureGates(server: McpServer, isOn: FeatureCheck): McpServer {
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolWithGate(this: unknown, ...args: unknown[]) {
                const name = args[0]
                const key = typeof name === "string" ? featureOfTool(name) : null
                const last = args.length - 1
                if (key && typeof args[last] === "function") {
                    const handler = args[last] as (...a: unknown[]) => unknown
                    args[last] = async (...callArgs: unknown[]) => {
                        const orgId = callerOrg(callArgs[callArgs.length - 1] as ToolAuthSource | undefined)
                        if (!(await isOn(orgId, key))) return featureOffResult(key, orgId)
                        return handler(...callArgs)
                    }
                }
                return original.apply(target, args)
            }
        },
    }) as McpServer
}

/**
 * Wrap an `McpServer` so the named tools never register (same technique as
 * forSurface). Registration is the only thing filtered.
 */
export function withoutTools(server: McpServer, drop: ReadonlySet<string>): McpServer {
    if (drop.size === 0) return server
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolUnlessDropped(this: unknown, ...args: unknown[]) {
                const name = args[0]
                if (typeof name === "string" && drop.has(name)) return undefined
                return original.apply(target, args)
            }
        },
    }) as McpServer
}

/** What a tool returns when the caller's tenant is not the tenant whose server answered. */
export function tenantMismatchResult(served: OrgId, caller: OrgId) {
    const body = {
        ok: false,
        error: {
            code: "FORBIDDEN",
            machine_code: "tenant_mismatch",
            message: `This request was routed to ${served}'s server but its credential belongs to ${caller}. Nothing was read or changed.`,
        },
    }
    return { content: [{ type: "text" as const, text: JSON.stringify(body, null, 2) }], isError: true as const }
}

/**
 * Wrap an authoring server built for ONE tenant so every tool handler first
 * checks that the caller's tenant (read from the handler context through
 * request-auth.ts) is that tenant, and refuses otherwise.
 *
 * On SDK v2 the dispatcher reads the AuthInfo build-handler.ts passes it and
 * the tool reads ctx.http.authInfo; they are the same object (passed on
 * explicitly down to the SDK's handler.fetch), so this never fires. If they
 * ever disagree, the tool must not run against the wrong tenant's server. A verified caller with no orgId is "crc" on both
 * sides (the legacy rule), so it passes on crc's server.
 *
 * Apply it directly outside withInputValidation, so a malformed call is still
 * answered with the validation envelope first, as before.
 */
export function withTenantPin(server: McpServer, orgId: OrgId): McpServer {
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolPinned(this: unknown, ...args: unknown[]) {
                const last = args.length - 1
                if (typeof args[last] === "function") {
                    const handler = args[last] as (...a: unknown[]) => unknown
                    args = [...args]
                    args[last] = function tenantPinned(this: unknown, ...callArgs: unknown[]) {
                        const caller = toolCaller(callArgs[callArgs.length - 1] as ToolAuthSource | undefined)
                        if (caller.uid && caller.orgId !== orgId) return tenantMismatchResult(orgId, caller.orgId)
                        return handler.apply(this, callArgs)
                    }
                }
                return original.apply(target, args)
            }
        },
    }) as McpServer
}
