import type { McpServer } from "@/lib/mcp/sdk"
import type { ToolAnnotations } from "@/lib/mcp/sdk"
import { logger } from "@/lib/logger"
import { peekOrgConfig } from "@/lib/org/config-cache"
import { codeOrgConfig } from "@/lib/org/config-code"
import { orgString } from "@/lib/org/strings"
import type { OrgId } from "@/lib/org/types"

/**
 * MCP tool annotations for every tool on the three surfaces (authoring, ops,
 * platform), in one table. Claude reads them to decide when to ask the person
 * before running a tool, so each row was classified by reading the handler,
 * not the name:
 *
 *   readOnlyHint    true only when the tool writes nothing anywhere: no stored
 *                   data, no audit or activity row, no notification, nothing
 *                   sent to Drive, Vercel, the mixer or a person. It agrees
 *                   with READ_TOOLS in tool-access.ts (the list a read-only
 *                   "View as" token may call); tool-annotations.test.ts holds
 *                   the two together. A per-user rate-limit counter is not
 *                   counted as a write.
 *   destructiveHint deletes and revokes; overwrites that lose data (a whole
 *                   list or map replaced, rows removed, charts hidden in bulk,
 *                   a profile re-seeded over); anything that emails, texts or
 *                   pushes to people; live mixer and bridge writes. A routine
 *                   field edit on one row (key, title, a recording's status)
 *                   is not destructive: it is what an author does all week.
 *   idempotentHint  set only where a repeat with the same arguments changes
 *                   nothing more (documented as idempotent, or an absolute
 *                   set). A repeated apply that adds another audit row still
 *                   counts as idempotent.
 *   openWorldHint   the tool reaches outside the app's own Firebase: Google
 *                   Drive (imports, and the Drive fallback for legacy chart
 *                   bytes), a public web page or Gemini, Hebcal, the stream
 *                   overlays service, the Vercel API, email/SMS/push, or the
 *                   X32 mixer through the bridge.
 *
 * TITLES ARE TENANT-NEUTRAL. "{setlist}" and "{setlists}" are the tenant's own
 * word (orgString "setlist": "setlist" for CRC, "set" for Brothers Lazaroff),
 * and "{service}" is "service" or, for a band, "show" (the same split as the
 * generated agent guide). The ops and platform servers are not dispatched by
 * tenant and use the base words.
 *
 * A tool that registers without a row here still registers (a missing row must
 * never take a tool off the menu in production); the test fails instead.
 */

export interface ToolHints {
    title: string
    readOnlyHint: boolean
    destructiveHint?: boolean
    idempotentHint?: boolean
    openWorldHint: boolean
}

/** A tool that writes nothing. `openWorld` when it reads outside the app (Drive fallback). */
function read(title: string, openWorld = false): ToolHints {
    return { title, readOnlyHint: true, openWorldHint: openWorld }
}

/** A tool that writes. Flags: D destructive, I idempotent, O open world. */
function write(title: string, flags = ""): ToolHints {
    const hints: ToolHints = {
        title,
        readOnlyHint: false,
        destructiveHint: flags.includes("D"),
        openWorldHint: flags.includes("O"),
    }
    if (flags.includes("I")) hints.idempotentHint = true
    return hints
}

export const TOOL_ANNOTATIONS: Readonly<Record<string, ToolHints>> = {
    // ── Setlists, rows, templates, profiles ─────────────────────────────────
    list_setlists: read("List {setlists}"),
    get_setlist: read("Get a {setlist}"),
    search_setlists: read("Search {setlists}"),
    export_setlists: read("Export every {setlist}"),
    find_setlists_referencing_chart: read("Find {setlists} that use a chart"),
    find_setlists_from_template: read("Find {setlists} made from a template"),
    read_back_setlist: read("Read a {setlist} back"),
    wait_for_setlist_change: read("Wait for a {setlist} change"),
    get_song_history: read("Show a song's history"),
    list_books: read("List liturgy books"),
    lookup_book_page: read("Look up a printed page"),
    list_templates: read("List templates"),
    get_template: read("Get a template"),
    get_service_profile: read("Show a {service} profile"),
    review_flagged_bonds: read("Review flagged rows"),
    review_chart_bonds: read("Find rows with the wrong chart"),
    preview_notify_band: read("Preview a band notification", true),

    create_setlist: write("Create a {setlist}"),
    clone_setlist: write("Copy a {setlist}"),
    clone_setlist_from_template: write("Create a {setlist} from a template"),
    create_template_from_setlist: write("Make a template from a {setlist}"),
    update_setlist: write("Change {setlist} details"),
    // Cascades to every row; irreversible.
    delete_setlist: write("Delete a {setlist}", "DI"),
    add_track_to_setlist: write("Add a row"),
    bulk_add_tracks: write("Add many rows"),
    reorder_setlist: write("Reorder rows", "I"),
    remove_track: write("Remove a row", "DI"),
    update_track: write("Change a row"),
    swap_chart: write("Swap a row's chart"),
    bulk_update_tracks: write("Change many rows"),
    recompute_setlist_track_count: write("Repair a row count", "I"),
    propose_setlist_changes: write("Stage {setlist} changes"),
    // Applies staged removals as well as adds; a replay returns the first result.
    commit_staged_changes: write("Commit staged changes", "DI"),
    create_template: write("Create a template"),
    // `tracks` replaces the whole row list.
    update_template: write("Change a template", "DI"),
    delete_template: write("Delete a template", "DI"),
    merge_always_rows_into_template: write("Merge standing rows into a template"),
    propose_liturgy_bindings: write("Propose printed pages for rows"),
    propose_service_frame: write("Offer optional {service} moments"),
    // Reads the stream overlays' cue log; a real run creates a new setlist.
    reconcile_service: write("Compare the plan with what happened", "O"),
    // HEAD-checks bytes in Storage and the Drive fallback; markOrphaned writes.
    verify_setlist_charts: write("Check every chart on a {setlist}", "IO"),
    // Writes a merged PDF to Storage; legacy charts come through the Drive fallback.
    generate_gig_packet: write("Make a printable chart packet", "O"),
    generate_service_sheet: write("Make the printed {service} sheet"),
    flag_bond: write("Flag a row for review", "I"),
    set_standing_choice: write("Keep a row's choice as standard", "I"),
    clear_standing_choice: write("Undo a standing choice"),
    set_part_preset: write("Set which chart parts open first", "I"),
    // Caches the learned profile.
    draft_service: write("Draft a {service}"),
    create_setlist_from_draft: write("Create a {setlist} from a draft"),
    reseed_service_profile: write("Re-learn a {service} profile"),
    add_open_item: write("Add an open item"),
    resolve_open_item: write("Resolve an open item", "I"),
    // `services` is a full replacement map.
    update_congregation_services: write("Set {service} start times and stream", "DI"),
    // Sends in-app, push, email and SMS to the band (or everyone).
    notify_band: write("Notify the band", "DO"),

    // ── Recordings ──────────────────────────────────────────────────────────
    list_recordings: read("List recordings"),
    update_recording: write("Change a recording", "I"),
    apply_recording_tempos: write("Fill tempos from recordings", "I"),

    // ── Library: browse and search ──────────────────────────────────────────
    search_library: read("Search the library"),
    get_song: read("Get a song"),
    list_library: read("Browse the library"),
    search_chart_text: read("Search inside charts"),
    // Storage first, then the Drive fallback for legacy charts.
    get_chart_status: read("Check a chart's health", true),
    download_chart: read("Download a chart", true),
    list_part_presets: read("List part presets"),

    // ── Library: chart intake ───────────────────────────────────────────────
    upload_chart: write("Upload a chart"),
    import_chart_from_drive: write("Import a chart from Drive", "O"),
    request_chart_upload_url: write("Get a chart upload link"),
    finalize_chart_upload: write("Finish a chart upload"),
    begin_chunked_chart_upload: write("Start a chunked chart upload"),
    // Re-sending the same chunk index overwrites it.
    append_chart_upload_chunk: write("Send a chart upload chunk", "I"),
    commit_chunked_chart_upload: write("Finish a chunked chart upload"),
    // Fetches the page and calls Gemini (AI spend); stores nothing.
    scrape_chart_from_url: write("Read a chord chart from a web page", "O"),
    save_scraped_chart: write("Save a scraped chord chart"),
    create_chart: write("Create a chart from what you wrote"),
    open_chart_dropzone: write("Open the chart drop zone"),
    request_batch_upload_urls: write("Get upload links for a batch"),
    append_batch_item_chunk: write("Send a batch upload chunk", "I"),
    commit_upload_batch: write("Seal an upload batch", "I"),
    get_upload_batch: read("Check an upload batch"),
    // 'skip' discards the parked upload.
    resolve_upload_item: write("Decide on a parked upload", "D"),
    list_parked_uploads: read("List parked uploads"),
    import_drive_folder: write("Import a Drive folder", "O"),
    get_chart_inbox: read("Get the chart inbox"),
    sync_chart_inbox: write("Import from the chart inbox", "IO"),
    get_chart_source: read("Read a chart's source"),
    set_chart_source: write("Put a source beside a chart", "I"),
    remove_chart_source: write("Remove a chart's source", "DI"),

    // ── Library: edits and hygiene ──────────────────────────────────────────
    update_song: write("Fix a chart's key, tempo or length", "I"),
    // Irreversible, with Storage cleanup.
    delete_chart: write("Delete a chart", "DI"),
    edit_library_entry: write("Edit a library entry", "I"),
    edit_enrichment: write("Edit a library entry from review", "I"),
    // Hides every losing row of each name group (undo_dedupe_group reverses it).
    dedupe_library: write("Mark duplicate library rows", "DI"),
    undo_dedupe_group: write("Undo a duplicate marking", "I"),
    mark_chart_status: write("Set a chart's status", "I"),
    archive_nonchart_artifacts: write("Archive non-chart library rows", "I"),
    // Downloads every chart's bytes, Drive fallback included.
    backfill_content_hash: write("Back-fill chart content hashes", "IO"),
    backfill_heal_metadata: write("Recompute a healed chart's metadata", "O"),
    backfill_track_mimetype: write("Back-fill row file types", "I"),
    backfill_library_setting_parts: write("Back-fill settings and parts", "I"),
    backfill_chart_lineage: write("Back-fill chart versions", "I"),
    backfill_library_keys: write("Back-fill chart keys", "I"),
    backfill_library_index: write("Tidy library rows", "I"),
    backfill_setlist_test_flag: write("Back-fill test flags", "I"),
    // Asks Hebcal for the week.
    backfill_week_keys: write("Back-fill week keys", "IO"),
    // `replace: true` re-seeds existing profiles over their running order.
    seed_service_profiles: write("Seed {service} profiles", "D"),
    // Marks rows orphaned and mirrors bytes from Drive.
    reconcile_library: write("Reconcile library bytes", "DO"),
    salvage_chart_bytes: write("Restore a chart's bytes", "O"),
    __test_delete_storage_object: write("Delete a test chart's stored file", "DI"),

    // ── Library: bond review and AI enrichment ──────────────────────────────
    get_correction_stats: read("Get correction statistics"),
    get_ai_config: read("Get AI enrichment settings"),
    set_ai_auto_apply: write("Switch AI auto-apply", "I"),
    set_ai_threshold: write("Set the AI confidence threshold", "I"),
    list_review_queue: read("List the library review queue"),
    get_enrichment_suggestion: read("Get an AI suggestion"),
    accept_enrichment: write("Accept an AI suggestion", "I"),
    reject_enrichment: write("Reject an AI suggestion", "I"),
    retry_enrichment: write("Retry a failed import or enrichment"),
    dismiss_failure: write("Dismiss a failure", "I"),

    // ── Congregation, contacts, people ──────────────────────────────────────
    get_congregation_context: read("Get standing context"),
    list_contacts: read("List contacts"),
    find_contact: read("Find a contact"),
    create_contact: write("Save a contact", "I"),
    delete_contact: write("Delete a contact", "DI"),

    // ── Stage maps ──────────────────────────────────────────────────────────
    list_stage_rooms: read("List stage rooms"),
    get_stage_room: read("Get a stage room"),
    list_stage_layouts: read("List stage layouts"),
    get_stage_layout: read("Get a stage layout"),
    get_stage_plan: read("Get a {setlist}'s stage plan"),
    preview_stage_map: read("Preview a stage map"),
    generate_stage_sheet: write("Make a printable stage sheet", "O"),
    save_stage_room: write("Save a stage room", "I"),
    save_stage_layout: write("Save a stage layout", "I"),
    delete_stage_layout: write("Delete a stage layout", "DI"),
    set_stage_plan: write("Make a {setlist}'s stage plan"),
    edit_stage_plan: write("Edit a stage plan"),
    // Bumps the revision; with emails on, reaches people.
    finalize_stage_plan: write("Finalize a stage plan", "O"),
    set_stage_recipients: write("Set stage email recipients", "I"),
    enable_stage_emails: write("Switch stage emails on or off", "I"),

    // ── Service recorders ───────────────────────────────────────────────────
    list_recorders: read("List recorders"),
    get_recorder_status: read("Get a recorder's status"),
    get_recorder_logs: read("Read a recorder's logs"),
    list_service_recordings: read("List released service recordings"),
    get_service_recording: read("Get a released service recording"),
    // A reboot or restart can interrupt a recording (refused near one without override).
    run_recorder_action: write("Ask a recorder to do something", "D"),
    // Publishes through the release rule; a repeat finds nothing left in state processed.
    release_processed_services: write("Release processed service recordings", "I"),
    list_musicians: read("List musicians"),
    find_user: read("Find a person"),
    get_musician_profile: read("Get a musician's profile"),
    list_musicians_on_date: read("List who plays on a date"),
    list_service_personnel: read("List who plays and leads"),
    list_pending_assignments: read("List unanswered invitations"),
    suggest_musicians: read("Suggest replacement musicians"),
    suggest_band: read("Suggest a band"),
    // A real run emails, texts and pushes to the musician.
    assign_musician: write("Assign a musician", "DO"),
    unassign_musician: write("Cancel a musician's assignment", "DO"),
    // In-app note to the assigner only; no email, text or push.
    respond_to_assignment: write("Answer an assignment"),
    list_access_requests: read("List access requests"),
    set_member_role: write("Set a person's role", "I"),
    create_collection: write("Create a chart collection"),
    // Platform and tenant-admin variants share the name: both replace the share list.
    set_collection_sharing: write("Set who can see a collection", "I"),

    // ── Monitor mixer (live X32 through the bridge) ─────────────────────────
    list_monitor_buses: read("List monitor buses"),
    get_mix: read("Get a monitor mix"),
    get_matrix: read("Get matrix outputs"),
    get_command_status: read("Check a mixer command"),
    get_bridge_health: read("Check the mixer bridge"),
    bridge_get_log: read("Read the mixer bridge log"),
    get_monitor_limits: read("Get wedge limits"),
    list_saved_mixes: read("List saved wedge mixes"),
    get_usual_mix: read("Get a usual wedge mix"),
    get_desk_sync: read("Check the desk plan on the console"),
    set_send_level: write("Set a monitor send level", "DIO"),
    set_send_mute: write("Mute or unmute a monitor send", "DIO"),
    set_bus_fader: write("Set a wedge's overall level", "DIO"),
    set_matrix_fader: write("Set a matrix output level", "DIO"),
    set_matrix_mute: write("Mute or unmute a matrix output", "DIO"),
    // The bridge clamps every move to these.
    set_monitor_limits: write("Change wedge limits", "DIO"),
    recall_mix: write("Recall a saved wedge mix", "DIO"),
    // Your own usual mix only; the next service's load uses it.
    undo_usual_mix: write("Undo your usual mix to last week's"),
    // Who controls a bus; no level moves.
    assign_monitor_bus: write("Assign someone to a monitor bus", "I"),
    unassign_monitor_bus: write("Remove someone from a monitor bus", "I"),
    bridge_resync: write("Resync the mixer bridge", "O"),
    bridge_reconnect: write("Reconnect the mixer bridge", "DO"),
    bridge_selftest: write("Run a mixer bridge self-test", "O"),
    bridge_restart: write("Restart the mixer bridge", "DO"),
    bridge_clear_acks: write("Clear mixer acknowledgements", "I"),
    // Queued commands never reach the desk.
    bridge_clear_pending_commands: write("Drop queued mixer commands", "DI"),

    // ── Observability ───────────────────────────────────────────────────────
    dump_collection_size: read("Measure a collection"),
    get_web_vitals_summary: read("Summarize web vitals"),
    get_ai_spend_summary: read("Summarize AI spend"),

    // ── Credentials and test accounts ───────────────────────────────────────
    mint_admin_bearer: write("Make a short-lived admin token"),
    list_minted_bearers: read("List minted admin tokens"),
    revoke_minted_bearer: write("Revoke a minted admin token", "DI"),
    mint_setlist_reader_bearer: write("Make a long-lived read credential"),
    list_setlist_reader_bearers: read("List read credentials"),
    // Stops whatever outside import uses it; it has no other end.
    revoke_setlist_reader_bearer: write("Revoke a read credential", "DI"),
    create_test_account: write("Create a test account"),
    list_test_accounts: read("List test accounts"),
    revoke_test_account: write("Delete a test account", "DI"),
    sweep_orphan_test_data: write("Sweep orphaned test data", "DI"),
    cleanup_all_test_data: write("Delete all test accounts", "DI"),

    // ── Platform server ─────────────────────────────────────────────────────
    list_tenants: read("List tenants"),
    get_tenant: read("Get a tenant"),
    list_tenant_members: read("List a tenant's people"),
    list_collections: read("List chart collections"),
    list_platform_activity: read("Show platform activity"),
    // Attaches its address on Vercel.
    create_tenant: write("Create a tenant", "O"),
    // `patch` merges, but lists replace whole.
    update_tenant: write("Change a tenant's config", "DI"),
    set_tenant_features: write("Switch tenant features", "I"),
    add_tenant_domain: write("Add a custom domain", "O"),
    // Verifies on Vercel and may make www the main address.
    check_tenant_domain: write("Check a custom domain", "IO"),
    remove_tenant_domain: write("Remove a custom domain", "DIO"),
    set_tenant_member_role: write("Set a person's role in a tenant", "I"),
    remove_tenant_member: write("Remove a person from a tenant", "DI"),
    // Returns a link to send; sends nothing itself.
    invite_tenant_admin: write("Invite someone to a tenant"),
    assign_collection: write("Assign a collection to a tenant", "I"),
    mint_tenant_view_bearer: write("Make a read-only view token"),
}

// ── Tenant words in titles ──────────────────────────────────────────────────

export interface TitleWords {
    setlist: string
    service: string
}

export const BASE_TITLE_WORDS: TitleWords = { setlist: "setlist", service: "service" }

/** The tenant's word for a setlist and for the event it is for. Never throws. */
export function titleWordsFor(orgId: OrgId | null | undefined): TitleWords {
    if (!orgId) return BASE_TITLE_WORDS
    try {
        const cfg = peekOrgConfig(orgId) ?? codeOrgConfig(orgId)
        const setlist = orgString(orgId, "setlist").trim() || BASE_TITLE_WORDS.setlist
        return { setlist, service: cfg?.vocabulary.mode === "band" ? "show" : "service" }
    } catch {
        return BASE_TITLE_WORDS
    }
}

export function renderTitle(template: string, words: TitleWords): string {
    const out = template
        .replace(/\{setlists\}/g, `${words.setlist}s`)
        .replace(/\{setlist\}/g, words.setlist)
        .replace(/\{service\}/g, words.service)
    // A title opening on a token still starts with a capital.
    return out.charAt(0).toUpperCase() + out.slice(1)
}

/** The wire annotations for one tool, or undefined when it has no row. */
export function annotationsFor(name: string, words: TitleWords = BASE_TITLE_WORDS): ToolAnnotations | undefined {
    const hints = TOOL_ANNOTATIONS[name]
    if (!hints) return undefined
    return { ...hints, title: renderTitle(hints.title, words) }
}

/**
 * Wrap an `McpServer` so every registerTool carries its annotations (and a
 * top-level `title` when the registration gave none). A registration's own
 * title wins for both, so the six tools that already named themselves keep
 * the name they had. Same Proxy technique as forSurface; nothing but the
 * config object is touched.
 */
export function withAnnotations(server: McpServer, words: TitleWords = BASE_TITLE_WORDS): McpServer {
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolAnnotated(this: unknown, ...args: unknown[]) {
                const name = args[0]
                const config = args[1]
                if (typeof name === "string" && config && typeof config === "object") {
                    const ann = annotationsFor(name, words)
                    if (ann) {
                        const c = config as { title?: unknown; annotations?: ToolAnnotations }
                        const title = typeof c.title === "string" && c.title ? c.title : ann.title
                        args = [...args]
                        args[1] = { ...c, title, annotations: { ...ann, title, ...(c.annotations ?? {}) } }
                    } else {
                        logger.warn("[mcp] tool registered with no annotations row", { tool: name })
                    }
                }
                return original.apply(target, args)
            }
        },
    }) as McpServer
}
