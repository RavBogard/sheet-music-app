import type { McpServer } from "@/lib/mcp/sdk"

/**
 * What a band's assistant reads about the tools (`vocabulary.mode === "band"`).
 *
 * The tool registrations describe a congregation's work: services, rabbis,
 * prayer books. For a band's server this file replaces that text in
 * tools/list, and leaves out the parameters and choices that only mean
 * something to a congregation. It changes only what is ADVERTISED: the schema a
 * call is checked against is the tool's own, so nothing a tool accepts changes.
 * No other tenant's server is wrapped.
 *
 * band-tool-text.test.ts fails when an entry here no longer matches a
 * registration, or when congregation wording reaches a band's list.
 */

/** A whole new description, or [text to find, replacement] edits to the registered one. */
type TextRule = string | ReadonlyArray<readonly [find: string, replacement: string]>

/** As a replacement: drop the found text and everything after it. */
const CUT_REST = "\u0000cut"

const BIND_ON_TYPE = " BINDS ON TYPE: when the setlist names a `book`"

export const BAND_TOOL_TEXT: Readonly<Record<string, TextRule>> = {
    search_setlists: [
        ["or service type", "or type"],
        ["(e.g. 'friday_night', 'shabbat_morning') filters by service type", "filters by the type stored on the set"],
        ["'which services included <song>?'", "'which shows included <song>?'"],
    ],
    get_song_history:
        "How have we done this song before? Use while building a set, before choosing a chart or key. Pass `title` (spelling variants match) or `fileId` (that chart and its instrument-part copies). Reports what was done, newest first: each show's date, chart, played key vs the chart's written key, vocal lead and notes, plus `byChart` use counts with played-key tallies. It recommends nothing. Leaves out test sets, undated sets and per-instrument copies. Tenant-scoped to your org. Returns `{ok, entries, total, byChart, truncated}`.",
    list_setlists: [
        ["upcoming or recent services/gigs", "upcoming or recent shows"],
        ["filter by service date", "filter by show date"],
        ["orders by service `eventDate`", "orders by show `eventDate`"],
        ["'next service to plan'", "'next show to plan'"],
    ],
    get_setlist: [["on a specific service", "on a specific set"]],
    export_setlists: [["carries its classified service type, rabbi slot, special flag and instrument part", "carries its type, special flag and instrument part"]],
    set_standing_choice: [
        ["the standard for that slot of the service's profile", "the band's standard for that song"],
        ["the profile comes from the setlist's service type and rabbi slot, and the choice is remembered for that profile only", "the choice is remembered across gigs"],
    ],
    list_part_presets: [
        ["this congregation's part presets", "this band's part presets"],
        ["another congregation's presets", "another organization's presets"],
    ],
    list_recordings: [
        ["this congregation's recordings", "this band's recordings"],
        ["cut from service recordings or uploaded", "cut from show recordings or uploaded"],
        ["of the service a clip", "of the show a clip"],
    ],
    draft_service:
        "Draft a set for one gig from a past one, for the author to review before anything is created. Pass `date` and `basedOnSetlistId` (the past set, from list_setlists). The draft keeps that set's order, leaves every song open with the chart it had as `recall`, and fills only the songs the band said to keep (set_standing_choice). It never picks a song's chart or key that nobody chose. Open songs are listed in `openIndexes`. The draft is kept 30 minutes; create the set with create_setlist_from_draft. Say `readback.text` aloud (exceptions first, then one line for everything else) and show `readback.exceptions` as a short list; give the full rows only when asked. Admin / band_leader. Tenant-scoped. Returns `{ok, draftId, expiresAt, profile:{key,label,book}, origin, special, rows:[{index, label, type, slotKey, fileId?, chartName?, key?, tier, phrase, promotion?, recall?, parts?}], openIndexes, truncated, vsLast, readback:{headline, exceptions:[{kind, index, text, voice?}], rest, text}}`; `book` and `vsLast` are always null for a band.",
    create_setlist_from_draft:
        "Create the set from a draft_service draft, after the author has chosen charts for the open songs. Rows keep the draft's order. Each choice names a song row by its draft `index` and may set `fileId`, `key` and `leadMusician`; `useRecall: true` takes an open row's `recall` chart (and its key unless `key` is given) for 'same as last time'. Set `standing: true` only when the author says to keep that choice for next time; it is then remembered as the band's standard and announced. Changes to filled rows without `standing` are one-offs, summed up in `oneOffNote`. An open song with no choice is created with its title and no chart. The draft is deleted. Admin / band_leader. Tenant-scoped. Returns `{ok, setlistId, trackCount, announcements, oneOffNote?, bondReviewCount}`; read `announcements` and `oneOffNote` back to the author.",
    read_back_setlist: [
        ["When the setlist stores its service type (and rabbi, where that changes the music) and the profile exists, rows are compared with their standard or usual; otherwise it lists only rows with no chart and open items. A book other than the profile's is said. ", "It lists the rows with no chart and the open items. "],
        [" `vsLast` lists, per slot, what the profile's last regular service before this one had (recall only).", ""],
    ],
    find_setlists_from_template: [["'which services came from the Randy Shabbat template?'", "'which sets came from this template?'"]],
    search_library: [
        ['so query "Shalom Rav" matches catalog entries like "Shalom_rav" and "shalom-rav (camp)"', 'so query "River Song" matches catalog entries like "River_song" and "river-song (acoustic)"'],
        [" **Known limitation (C7I1-012, deferred):** Hebrew phonetic", " **Known limitation:** phonetic"],
        [" (e.g. `Lechu Nranina` / `Lchu Neranena` / `Lekhu Neranena` for לכו נרננה)", ""],
        ["retry with 2–3 common transliteration variants (sub-stems like `Lechu` / `Lchu` / `Lekhu` typically suffice). A proper phonetic search layer (Levenshtein with Hebrew-aware weights OR Soundex-for-transliteration) is out of cycle-7 scope.", "retry with 2–3 common spellings, or part of the title."],
        ["phonetic transliteration is NOT", "spelling is NOT"],
    ],
    list_library: [
        ["('core' | 'supplemental' | 'nava' | 'uploads')", "('core' | 'uploads')"],
        ["match what Daniel sees in the browser", "match what the band sees in the browser"],
    ],
    get_congregation_context:
        "Get the band's standing context in one call so you don't have to be re-told it each session: who the band is (name, location, the core roster) and what it played recently. Use at the start of a session. Returns `congregation` (the band's own details; falls back to defaults with usingDefaults:true when absent) and `leadHistory` — the most recent sets, each with the band that played and its dates. `historyLimit` (default 10, max 50) and `orderBy` ('eventDate' default = most recent show day, or 'date' = doc write time) tune the history window. Also returns `timeZone` (the band's IANA time zone). For the vocal lead on each song of a set, call get_setlist on that setlist id — this tool stays a single cheap read.",
    search_chart_text: [["you remember David annotated Rabbi Daniel as the lead", "you remember someone noted who sings lead"]],
    create_setlist: [
        ["start a new service/gig", "start a set for a new gig"],
        ["Pass `rabbiSlot` and `special` so the service's memory learns from it correctly.", "Pass `special` for a one-of-a-kind show."],
    ],
    clone_setlist: [
        ["For one-off copies; for a weekly service use draft_service, which remembers what the band chose. ", "For exact copies; to build a new gig from a past one use draft_service, which remembers what the band chose. "],
        ["last week's one-off keys", "the source's one-off keys"],
        ["Pass `rabbiSlot` and `special` for the new service (the source's are not assumed), so the next draft_service learns from it. ", "Pass `special` for a one-of-a-kind show (the source's is not assumed). "],
        ["templateType, rabbi, serviceNotes travel", "templateType and serviceNotes travel"],
        ["occasion-specific parsha/holiday/date tokens", "occasion or date words"],
        ["double-check them for the new service", "double-check them for the new show"],
        ["for the new service day", "for the new show day"],
    ],
    list_templates: [["`templateType` (e.g. 'shabbat-morning')", "`templateType`"]],
    get_template: [
        [", estimatedMinutes, liturgyRef)", ", estimatedMinutes)"],
        [" Templates DO carry liturgyRef page numbers; `honors` is never templated (it is per-service).", ""],
        [", so an edited round-trip preserves page numbers", ""],
    ],
    create_template: [
        ["they encode the service kind, not a calendar date", "they describe a kind of show, not a calendar date"],
        ["a free-text classifier (e.g. 'shabbat-morning')", "a free-text classifier (e.g. 'acoustic')"],
        ["the pastoral note that travels", "the note that travels"],
    ],
    create_template_from_setlist: [["turn a real service that worked well", "turn a real set that worked well"]],
    clone_setlist_from_template: [
        ["plus `book` (the slug stamped on the new setlist), `unresolvedLiturgy` (rows that carry per-book liturgy pages but none for THIS book — they land page-less rather than borrowing another book's page; fill them with lookup_book_page + update_track), and `bondReviewCount`", "plus `bondReviewCount`"],
    ],
    update_setlist: [
        ["(name, date, service type, rabbi, notes, and for a band the `gig`: venue, address, times, set targets)", "(name, date, notes, and the `gig`: venue, address, times, set targets)"],
        ["(name, eventDate, rabbi, serviceType, serviceNotes)", "(name, eventDate, serviceType, serviceNotes)"],
        [" CHANGING `book` RE-RESOLVES EVERY PAGE", CUT_REST],
    ],
    add_track_to_setlist: [
        ["'reading' (Torah / scripture / D'var / responsive reading — title required), 'prayer' (silent or responsive prayer — title required), ", ""],
        [BIND_ON_TYPE, CUT_REST],
    ],
    update_track: [[BIND_ON_TYPE, CUT_REST]],
    propose_setlist_changes: [["5-30 proposals for a weekly Shabbat setlist) so the rabbi can confirm", "5-30 proposals for a whole set) so the author can confirm"]],
    recompute_setlist_track_count: [["for past services + drafts", "for past sets + drafts"]],
    notify_band: [["everyone about tonight's service", "everyone about tonight's show"]],
    edit_library_entry: [["collection (core|supplemental|nava|uploads)", "collection (core|uploads)"]],
    delete_chart: [["Deleting from 'core', 'supplemental' or 'nava' (curated catalogs)", "Deleting from 'core' (the curated catalog)"]],
    generate_gig_packet: [
        ["a real Friday packet", "a real packet"],
        [" Pass `rows:'full'` to put the rabbi's order of service in front of the charts.", " Pass `rows:'full'` to put the running order in front of the charts."],
    ],
    list_service_personnel: [
        ["the weekly-flow question", "the usual question"],
        ["(one specific service)", "(one specific show)"],
    ],
    list_musicians_on_date: [
        [" (optionally narrowed by `templateType` like 'shabbat_morning' or 'friday_night')", ""],
        ["the weekly 'who's playing tonight' check", "the 'who's playing tonight' check"],
    ],
    suggest_band:
        "Admin/band_leader only — ranks musicians for the given set. Uses the suggestion engine (recent play frequency, scheduling tier, instrument coverage gap against the REQUIRED_INSTRUMENTS core set). Already-assigned musicians (per `setlist.assignedUids`) drop out of the candidate pool but their instruments count toward coverage. Returns `{ok: true, coverageGap, suggestions: [{uid, name, email, instrumentKey, instrumentLabel, schedulingTier, score, reasons[]}]}` — top 12 ranked.",
    set_member_role: [["after Daniel has seen the dry run", "after the person asking has seen the dry run"]],
    get_stage_plan: [["for the setlist's service type", "for the kind of show"]],
}

/** Parameter descriptions, found by how the registered text starts. */
export const BAND_PARAM_TEXT: ReadonlyArray<readonly [startsWith: string, replacement: string]> = [
    ["Service template type to filter by", "Type to filter by, as stored on the set."],
    ["Optional free-text classifier (e.g. 'shabbat-morning')", "Optional free-text classifier (e.g. 'acoustic'). Omit to carry over the source set's templateType."],
    ["Song title, e.g. 'Mi Chamocha'", "Song title. Spelling variants match."],
    ["Service type key, e.g. 'shabbat_morning', 'friday_night', 'shir_shabbat'.", "Only sets stored with this type."],
    ["Include holidays, guest-artist and memorial services", "Include special shows (default true)."],
    ["A special week (holiday, guest service)", "A one-of-a-kind show (guests, a private event)."],
    ["A special week (guests, holiday, memorial, camp). Special", "A one-of-a-kind show (guests, a private event)."],
    ["A special week (guests, holiday, memorial, camp): it", "A one-of-a-kind show (guests, a private event)."],
    ["Mark this a special week", "Mark this a one-of-a-kind show (guests, a private event)."],
    ["Bands only: the past set", "The past set to build this one from (list_setlists). Its order is kept; every song is open, with the chart it had as `recall`, except songs the band said to keep."],
    ["Library collection to search", "Library collection to search (default 'all'). Same spelling as list_library. 'core' is the band's Charts collection. Results stay limited to the caller's org either way."],
    ["One collection by id, e.g. crc__nava", "One collection by id (`<owner tenant>__<collection key>`). Combine with includeShared: true for a collection another tenant shares with you."],
    ["Library section to browse", "Library section to browse. 'core' matches the in-app Charts tab (every row that is not in 'uploads', including legacy rows with no collection field). Omit to list every chart across all collections."],
    ["If true, include rows the dedupe pass", "If true, include rows the dedupe pass has marked status:'duplicate' / Drive-side status:'orphaned' that the in-app /library catalog hides. Default false — surfaced counts match what the band sees in the browser. Use only for audit/reconciliation flows."],
    ["Setlist name, e.g. 'Shabbat Morning", "Set name, e.g. 'River Room — Jun 7'"],
    ["Service/template type, e.g. 'shabbat-morning'", "The kind of show, if the band uses types"],
    ["Filter by templateType", "Filter by templateType (e.g. 'acoustic'). Free-text — whatever was set at create_template time."],
    ["Free-text service-kind classifier", "Free-text kind of show (e.g. 'acoustic'). Used as the list_templates filter key."],
    ["Pastoral / liturgical notes", "Notes that travel with this kind of show. Cloned sets copy this by default (override via clone_setlist_from_template `copyServiceNotes: false`)."],
    ["Initial track list.", "Initial track list. Each row defaults to type='song' + title='' if omitted. Chart bonds (fileId/fileName/songId) copy verbatim into cloned sets, as do performer, description and estimatedMinutes."],
    ["Full replacement of the template's track list", "Full replacement of the template's track list. Pass back the rows from get_template with your edits."],
    ["Who leads this moment", "Who leads this moment, e.g. a singer's name or 'Band'."],
    ["Body text for readings/prayers", "Text printed under the row, e.g. stage directions. Latin characters only: other scripts print as '?'."],
    ["Wall-clock start time for THIS service", "Wall-clock start time for THIS show, 24-hour `HH:mm` in the tenant's local time (e.g. '18:00' for 6pm). Read by the public today.json feed."],
    ["Row title — required for header", "Row title — required for header / transition / note rows, or to override a song's title. Latin characters only: other scripts print as '?'."],
    ["Row title. Latin characters only", "Row title. Latin characters only: other scripts print as '?'."],
    ["Row type (default 'song')", "Row type (default 'song'). 'header' = section break; 'transition' = instrumental/transition; 'note' = free-text annotation."],
    ["Default-audience preset", "Default-audience preset, only used when `recipients` is omitted. 'band' (default) = admin + band_leader + musician. 'all' = + member accounts (use sparingly)."],
    ["Which library section to file the chart under", "Which library section to file the chart under. 'uploads' is the user-uploaded section (default). 'core' is the band's main catalog — admins and band leaders may write to it. Musicians and canUpload-only callers should leave this unset or pass 'uploads'. NOTE: deleting from 'core' still requires admin (delete_chart)."],
    ["Which library section to file these charts under", "Which library section to file these charts under. 'uploads' is the user-uploaded section (default). 'core' is the curated catalog — only admins and band leaders may write to it."],
    ["Library section (default 'uploads')", "Library section (default 'uploads'). 'core' is curated — admins and band leaders only."],
    ["Which rows the packet carries", "Which rows the packet carries. Default 'music' — charts only, which is what the band wants on a stand. 'full' and 'both' prepend the running order (every row) ahead of the charts; they are the same document here. The response echoes `rows` and lists the `sections` actually produced."],
    ["Setlist id — the rabbi +", "Setlist id — already-assigned musicians are read from this set's fields."],
    ["Italic line under the title", "Italic line under the title: occasion, style — e.g. \"Encore · folk\"."],
    ["Lowercase letters, digits and hyphens, e.g. high-holidays", "Lowercase letters, digits and hyphens, e.g. summer-tour."],
    ["The name people see, e.g. High Holidays", "The name people see, e.g. Summer Tour."],
    ["Only clips cut from the service", "Only clips cut from the show on this date (YYYY-MM-DD)."],
    ["Service date, YYYY-MM-DD", "Show date, YYYY-MM-DD."],
    ["ISO date of the service", "ISO date of the show, e.g. '2026-06-07'"],
    ["New service/template type", "New kind of show"],
    ["Free-text service notes", "Free-text show notes"],
    ["Sort order. 'recent_write'", "Sort order. 'recent_write' (default) orders by the doc's write timestamp. 'recent_event' orders by show `eventDate` descending — use to find the most recent show to plan."],
    ["Order leadHistory by service day", "Order leadHistory by show day ('eventDate', default) or doc write timestamp ('date'). Only setlists carrying the chosen field are returned."],
    ["Service types this layout", "Kinds of show this layout is suggested for."],
]

/** Parameters left out of a band's list. The tools still take them; none is required. */
const HIDDEN_PARAMS: ReadonlySet<string> = new Set(["rabbi", "rabbiSlot", "book", "liturgyRef", "liturgyRefs", "honors", "fixed"])
/** Hidden on one tool only: their values are all service types. */
const HIDDEN_ON: Readonly<Record<string, ReadonlySet<string>>> = {
    draft_service: new Set(["serviceType"]),
    list_musicians_on_date: new Set(["templateType"]),
}
/** Choices left out of a band's list: row types and library sections it does not have. */
const HIDDEN_CHOICES: ReadonlySet<string> = new Set(["prayer", "reading", "nava", "supplemental"])

export function bandToolDescription(tool: string, text: string): string {
    const rule = BAND_TOOL_TEXT[tool]
    if (rule === undefined) return text
    if (typeof rule === "string") return rule
    let out = text
    for (const [find, replacement] of rule) {
        const at = out.indexOf(find)
        if (at < 0) continue
        out = replacement === CUT_REST ? out.slice(0, at) : out.slice(0, at) + replacement + out.slice(at + find.length)
    }
    return out
}

function bandParamDescription(text: string): string {
    return BAND_PARAM_TEXT.find(([start]) => text.startsWith(start))?.[1] ?? text
}

/** A band's copy of a tool's advertised JSON Schema. The input is not changed. */
export function bandInputSchema(tool: string, schema: Record<string, unknown>): Record<string, unknown> {
    const hidden = (name: string) => HIDDEN_PARAMS.has(name) || HIDDEN_ON[tool]?.has(name) === true
    const visit = (node: unknown): unknown => {
        if (Array.isArray(node)) return node.map(visit)
        if (!node || typeof node !== "object") return node
        const out: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(node)) {
            if (key === "description" && typeof value === "string") out[key] = bandParamDescription(value)
            else if (key === "enum" && Array.isArray(value)) out[key] = value.filter((v) => !HIDDEN_CHOICES.has(v as string))
            else if (key === "properties" && value && typeof value === "object") {
                const kept = Object.entries(value).filter(([name]) => !hidden(name))
                out[key] = Object.fromEntries(kept.map(([name, child]) => [name, visit(child)]))
            } else out[key] = visit(value)
        }
        return out
    }
    return visit(schema) as Record<string, unknown>
}

type SchemaOptions = { target: string }
type StandardJson = { "~standard"?: { jsonSchema?: { input: (o: SchemaOptions) => Record<string, unknown> } } }

/**
 * Wrap the RAW server of a band's surface, inside withInputValidation: the
 * schema that arrives here is already the pass-through one whose only job is
 * to describe the tool, so rewriting its JSON never touches validation.
 */
export function withBandToolText(server: McpServer): McpServer {
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolForBand(this: unknown, ...args: unknown[]) {
                const [name, config, ...rest] = args
                if (typeof name !== "string" || !config || typeof config !== "object") return original.apply(target, args)
                const next = { ...(config as Record<string, unknown>) }
                if (typeof next.description === "string") next.description = bandToolDescription(name, next.description)
                const std = (next.inputSchema as StandardJson | undefined)?.["~standard"]
                const json = std?.jsonSchema
                if (std && json) {
                    next.inputSchema = {
                        "~standard": { ...std, jsonSchema: { ...json, input: (o: SchemaOptions) => bandInputSchema(name, json.input(o)) } },
                    }
                }
                return original.apply(target, [name, next, ...rest])
            }
        },
    }) as McpServer
}
