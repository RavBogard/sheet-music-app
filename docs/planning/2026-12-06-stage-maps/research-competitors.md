# Stage maps: competitor and adjacent-product research

Researched 2026-12-06 by web search and reading vendor pages, help docs, app-store listings and trade articles.

## How to read this

- **Sourced** statements carry a link. Most product facts come from the vendor's own marketing page, so they are claims, not verified behaviour. Nothing here was tested hands-on.
- **Inference** is marked `[inference]`. Those are my reading of the evidence, not something a source says.
- **Not found** means I looked and the page did not say. It does not mean the product lacks the feature.
- Prices are as listed on the day. Several vendor pages contradict themselves on price; those are flagged.

### Limits of this research

- **Reddit could not be read.** The fetch tool is blocked from reddit.com, two mirrors failed, and search engines returned no r/livesound, r/WeAreTheMusicMakers or r/churchtech threads despite five differently worded attempts. The one thread surfaced (title roughly "My band rolls into a gig with this, how much do you hate us?") came back only as a two-line search snippet. The "what engineers want" section therefore rests on ProSoundWeb articles and reader letters, a SoundGirls list, app-store reviews and vendor guides. A person with a browser should spot-check r/livesound before this is treated as settled.
- **Not found at all:** "Stage Portal", "Boom" / boomstageplot (the domain does not resolve), "Patchwork", "Connection Mapper", "Patchify", and any Rational Acoustics-adjacent documentation tool. I found no evidence these exist as stage-plot or patch products under those names.
- **Not confirmed:** WorshipTools, Elvanto and Proclaim showed no stage-layout feature in any result; Shoflo/Lasso and Gigwell showed no drawing tool. Absence in search results is weak evidence.
- Planning Center help pages for room setups returned 404 on direct fetch; those details come from search summaries of the same pages plus a Planning Center blog post.

---

## 1. Headline findings

1. **The category moved a lot in 2026.** The old reference tool, StagePlotPro for Mac, is discontinued. A wave of browser tools now does what used to be the differentiator: place a mic on the plot and the input list row appears, with stage box patch, monitor mixes and a no-login share link. Linking plot to input list is now table stakes, not a gap.
2. **AI authoring already exists in one competitor.** StageBuilder Pro advertises an "AI Builder" that places gear from a plain-language description, and says Pro and Elite include "AI agent access through MCP and an API". I could not find documentation of what the MCP tools do. Everyone else's "AI" is narrower: TecRider generates icons only, Stageplot Pro generates a starting console mix, Cvent has an AI 3D room designer.
3. **Console file export is the new frontier for band tools.** load·in, Stageplot Pro, StageBuilder Pro and StageOn all write native console files (X32/M32, WING, Yamaha, DiGiCo, A&H, Avid) from the input list. This app already controls the console live through its monitor bridge, which none of them do `[inference]`.
4. **Nobody joins the band side to the room side.** Stage-plot tools stop at the edge of the stage. Event-diagram tools (Cvent, Prismm, Planning Pod, Tripleseat) model audience seating and hand off to venue staff, but know nothing about channels. Planning Center has both halves in different products (Services stage layout, Calendar room setups) and does not connect them. No product found draws musicians, movable congregation seating, ritual furniture and signal flow on one map.
5. **Roles filled weekly by real people is nearly unserved.** Planning Center places named scheduled people on a background image, with no input list. StageOn's top tier and the unreleased open-source Stagehand import the scheduled team from Planning Center. The gigging-band tools are per-band and name-or-role by free text. The church guidance says clearly to label by role and keep the input per position fixed week to week.
6. **Facilities handoff by email is absent from every stage-plot tool.** They share by link or PDF and leave delivery to the user. The room tools hand off through the event record, a printed report, or a BEO. None sends a role-specific message to a custodian and a sound engineer from the same layout.
7. **Engineers' top complaint is stale and self-contradicting paperwork,** not ugly drawings. Date, version, one source of truth for plot and list, monitor mix numbers, power drops, cable paths and who-provides-what come up again and again.

---

## 2. Stage plot and input list tools

### 2.1 Newer browser tools with a linked data model

**StageBuilder Pro** — https://stagebuilderpro.com/
- Three views: 3D, overhead, and a grayscale "Tech" view for printing. 243+ items. Templates and preset stage sizes.
- Placing a drum kit, keyboard or modeler adds its channels to the input list with mic or DI, stand and stage position filled in. Rows are editable and reorderable.
- Export: one PDF rider (overhead plan, tech view, input list, notes); CSV; console scene files for X32/M32 and WING; an Allen & Heath channel-name CSV it calls a prototype. Pro adds output list and bill of materials.
- Sharing: read-only link on every account; Elite adds live collaboration, invitees join free.
- **AI:** "AI Builder places gear from a plain-language description, including risers and wedges". Its own comparison post gives the example prompt "2 line arrays each side, 4 subs ground stacked center, FOH console 60ft out" (https://stagebuilderpro.com/blog/best-stage-plot-apps). The home page says Pro and Elite include AI agent access through MCP and an API. No public docs found for either.
- Price: Free; Pro $10/mo; Elite $20/mo; Lifetime $400; Teams $15 per seat per month, 3-seat minimum.
- Church angle: a blog guide only (see section 3.4), no church-specific feature found.

**Stageplot Pro (web successor to the name)** — https://stageplotpro.app/
- Says the original StagePlotPro desktop software is discontinued; this is an unaffiliated web revival per a competitor's post (https://stagebuilderpro.com/blog/best-stage-plot-apps).
- 2D builder with 336 icons, optional scaled 3D view.
- Input list builds itself as mics and DIs are placed: channel number, mic type, stand, phantom.
- **Cable paths** can be switched on to route inputs to stage boxes, monitor sends and power, and printed as a cable plan page.
- **Monitor mixes** built per wedge or IEM, source by source; sends carry into the console file.
- Console export: X32/M32 `.scn`, WING `.snap`, iLive show file, Yamaha CL/QL and dLive/Avantis channel-name CSV. The WING export patches a stage box or local inputs and sets gain and 48V.
- AI: an AI-generated X32/M32 show file described as a starting mix.
- Sharing: no-login link showing plot and input list. PDF with plot, technical sheet (inputs, outputs, monitor mixes, contacts).
- Price: free during early access; planned Show Pass $12 per 30 days, Pro $79/yr, "V2 in December 2026".

**load·in (Go For Show)** — https://www.goforshow.io/ and https://www.mixonline.com/technology/news-products/touring-engineer-launches-load-in-software
- Built by a touring engineer, announced October 2026.
- Starts from a rider, a typed list, or a **photo of a list**, and ends with the desk's own file. The page does not say whether import uses AI.
- Five tabs (Show, List, Strip, Stage, File); a change in one shows in all. Adding an input to the plot adds it to the list.
- Native files for X32/M32, WING, X-Air, Yamaha CL/QL, DM3, RIVAGE (names only), DiGiCo SD, Avid S6L, A&H SQ and dLive. Each export previews what it writes and what it leaves alone. Stated safety rule: preamp gain never changes on export; phantom changes only when the user switches it.
- Sharing: read-only crew link, no account for viewers; **exported PDFs carry a QR code that opens the show**. Printable channel labels.
- Offline after first load.
- Price: Free (3 plots, watermarked PDF); Own $59 once; Suite $9.99/mo or $99/yr.

**StageOn** — https://stageon.app
- Auto-routing: channels assign themselves as gear is placed. Drum kit presets name and order drum channels.
- **Visibility filters** (five categories) so each crew member sees only their layer.
- Ensemble templates (symphony, jazz, big band, wind band).
- "Sync" tier pushes the channel map and patch order to supported consoles. Stage box handling not mentioned.
- "Team" tier: editor and viewer roles, change history with restore, and a **Planning Center integration where team member names fill in automatically**. I found no independent confirmation of that integration.
- Sharing: view-only live link, no login. Export PDF, XLSX, CSV.
- Price: Free; Pro about $7 to $9.99/mo; Sync about $29/mo; Team about $52/mo. The page shows different prices in different sections.

**PatchBay Pro** — https://www.patchbaypro.com/
- Patch list first: input and output channels with mic model, 48V, stage position, colour category.
- Stage plot linked to the patch list: "moving a mic on the plot updates its channel".
- Console and stage box configuration: pick a console, add stage boxes, see total I/O.
- Share link that can be toggled on and off; three-page PDF (patch list, plot, details).
- Price: Free (3 shows, 24 channels); Pro $99/yr. No monitor mix, RF or AI features mentioned.

**Stage Plan** — https://stage-plan.com/
- Input and monitor lists are linked both ways to the plot: removing an item from the stage removes its list row, and the reverse.
- Input rows hold mic type, phantom, boom stand, effects. Power with voltage. Band and orchestra templates.
- Free to create and share without an account; paid adds saving, PDF, the lists and collaboration. Third-party listing gives $1 to $10/mo (https://alternativeto.net/software/stage-plan/about/).

**Stagediver** — https://stagediver.app/
- Real-scale 3D canvas. Placing equipment creates matching input, output and backline entries that update with the setup.
- Rider assembled from blocks (plot, lists, text, images).
- Public link "always opens the latest version"; PDF. Free during beta.

**StagePlot Creator (HiveMind)** — https://app.thehivemind.live via https://alternativeto.net/software/stageplot-creator--hivemind/about
- 200+ icons including IEM systems, PA speakers, stage boxes, lighting.
- **Cable routing for audio snakes and power runs.** Automatic input list and backline list. Monitor mix planning. Layers with grouping and locking.
- Share by link, no login. Export PDF, PNG, SVG; backline as CSV or Excel. About $4/mo.

**miked.live** — https://miked.live
- Form-driven rather than canvas-driven: pick each member's instrument and rig, and it assigns standard mics and DIs. Stage designer places members, monitors and power drops.
- PDF packet. Free, no account.

**H2R Gear** — https://h2rgear.com/posts/20260922-how-to-make-an-input-list/
- The closest thing found to a true signal-flow model among the band tools: gear has inputs and outputs, and the user **connects each source to its input with a cable**. A Patches view then lists every connection as cable, output, input, and updates when a connection changes. CSV export. Patches is paid; price not on the page.

**TecRider** — https://tecrider.com
- Canvas with 500+ icons, a separate numbered input list table, setlist table, PDF, share link. The page does not say plot icons link to channels.
- AI is icon generation only; the vendor's own FAQ says the user arranges the canvas (https://tecrider.com/stage-plot-ai).
- Price: $0.99 for two days, $15/yr, $19 lifetime, with ads on free. A competitor calls the interface dated (https://stagebuilderpro.com/blog/best-stage-plot-apps).

**Others seen but only lightly checked:** Ridermaker (channel list with custom columns, technician contacts, background image import), StageMap (monitor mix planner), STAGEPLOTTR, Riderhouse, LiveTechPack (iOS, iCloud sync), a Taskade "Stage Plot Maker" kit, Gigwell's free form-based Technical Rider Builder with no drawing (https://freetools.gigwell.com/tools/technical-rider-builder). Roundups: https://wifitalents.com/best/stage-plot-software/ (scoring method unclear, treat as weak) and https://soundgirls.org/list-of-apps-and-software-for-designing-stage-plots/.

### 2.2 Older and mobile tools

**StagePlotPro (Mac/Windows desktop, Chip Wallace)** — legacy. $39.99, last changelog found is 2011 (https://mac.softpedia.com/progChangelog/StagePlotPro-Changelog-63574.html). Kept layout, input list and monitor mixes on one page as a JPEG. Reported as no longer maintained, with some users saying they paid for licences never delivered (https://stagebuilderpro.com/blog/best-stage-plot-apps). Still what most festival bands used as of 2022 according to Mark Frink (https://www.prosoundweb.com/yours-mine-or-ours/). ProSoundWeb criticises the combined plot-plus-list page its output encouraged (https://www.prosoundweb.com/simple-yet-vital-best-practices-in-developing-input-lists-and-stage-plots/).

**StagePlot Guru (iPad)** — https://apps.apple.com/us/app/stageplot-guru/id843432883
- 250+ props; equipment, input and notes lists on the readout; PDF, AirDrop, email; cloud backup. One-time Pro upgrade about $4.99.
- 2.5 of 5 from 121 ratings. Complaints: bugs and crashes, fuzzy PDFs (later fixed), copied plots breaking, "Not free, must purchase", mics, monitors and DIs not sortable together.

**Stage Plot Maker (iOS, Arlo Leach, same developer as BandHelper)** — https://apps.apple.com/us/app/stage-plot-maker/id903691661
- Deliberate design choice: **symbols for inputs (mics, DIs), not pictures of instruments.** Numbered input and output lists. Identical items grouped with a count, for example "Music Stand (4)". Performer names and photos.
- $3.99. 1.9 of 5 from 8 ratings. A reviewer asked "WHERE ARE THE INSTRUMENTS?", which shows the inputs-not-instruments idea confuses musicians.

**BandHelper** — https://www.bandhelper.com/tutorials/building_stage_plots.html and https://www.bandhelper.com/main/features.html
- Stage Plots module, Pro accounts only. Several plots for different show types; common elements copied between them (copy and paste of item groups, not shared references).
- Items "generally represent inputs" rather than instruments. Can "include a numbered input list" and a photo of each member. Email as PDF or print.
- No documented link between plot items and list rows, no monitor mix model, no share link found.
- This is the nearest functional neighbour to this app (setlists plus stage plot in one band tool) `[inference]`.

### 2.3 Touring and advancing suites

- **Master Tour (Eventric):** advance forms with custom fields and reusable templates; "Master Tour Venue" standardises venue tech packs with 200+ fields and attachments (https://news.pollstar.com/2023/08/29/master-tour-launches-standardized-tech-packs-for-venues). No plot builder found; plots travel as attachments `[inference]`.
- **Shoflo / Lasso:** run-of-show and cue sheets, lists for contacts and assets. No stage plot feature found.
- **Gigwell:** booking platform; only the free form-based rider builder above.

---

## 3. Worship production tools

### 3.1 Planning Center Services: stage layouts
Sources: https://help.planningcenter.com/en/139419-create-stage-layouts.html, https://www.planningcenter.com/blog/2021/01/the-new-stage-layout-editor

- A stage layout is a **file on a plan**: Files, Add, Stage Layout, pick a template.
- Templates: built-in simple shapes, or a custom template made by uploading a photo or drawing of the room. Templates can be shared across service types.
- **People tab:** only teams scheduled on that plan can be added. Selecting a name drops a label that can be dragged, coloured, and shown as full name, short name or initials. Named people, not role placeholders.
- **Objects tab:** instrument and gear icons with colour, size, rotation, flip.
- Saved as a downloadable PDF in the plan's Files. Only administrators create layouts. Deleted layouts cannot be recovered.
- Not found in the docs: input list, channels, monitor mixes, text notes on the layout, any copy-forward from last week. `[inference]` Each week appears to be a fresh file from a template, so the gear arrangement is redone or re-templated rather than inherited.
- Price: sources disagree; team-size tiers from free (5 people) upward (https://www.g2.com/products/planning-center-services/pricing).

### 3.2 Planning Center Calendar: room setups and facilities
Sources: https://www.planningcenter.com/blog/2026/05/5-ways-to-manage-your-facilities-with-planning-center-calendar and search summaries of the Calendar help pages

- Each room has named **setups**, each with an image and a description. Setups can be shared across rooms or be room-specific.
- "Suggested resources" record what a setup normally needs. Questions on a room or resource collect details at request time.
- The requester picks a setup from a dropdown when booking the room. Approval groups approve; requesters are emailed the result.
- Facilities staff get the setup three ways: a link to the event, a printed report, or the app.
- The diagram is a static uploaded image. No chair-count model, no editor, and no connection to the Services stage layout was found.
- Price by number of rooms, free tier upward (https://www.g2.com/products/planning-center-calendar/pricing).

### 3.3 Other church planners
- **WorshipTools Planning, Elvanto, Proclaim:** no stage layout feature surfaced. WorshipTools attachments are chord-chart PDFs (https://worshiptools.com/en-us/docs/71-ch-attachments). Unconfirmed either way.
- **ProPresenter "Stage Editor"** is confidence-monitor screen layout, not a stage plot. Easy to confuse in search.

### 3.4 Church practice (how setup is actually communicated)
- Church stage plot guide (vendor blog, https://stagebuilderpro.com/blog/worship-stage-plot): "Label positions by role, not by name"; plot the full team and mark which positions may be empty; **each position keeps the same input channel whoever plays it** so the desk recalls the same scene; build Christmas or Easter as a separate plot derived from the weekly one; keep printed copies at the stage and the desk and send the team a link midweek; match floor tape marks to the plot; show camera sight lines and the confidence monitor.
- Mike Sessler's input sheet at Coast Hills (https://www.prosoundweb.com/church-sound-the-optimized-stage-input-sheets/): one standing layout that "would accommodate nearly every possible weekend band configuration without re-patching anything"; a column for which snake each input uses, colour coded (drum snake blue, stage snake red, hardwired iso-room lines green, direct patches black).
- Church workflow order: stage plot first with the service director, then input list led by the sound person, then cue sheet (https://www.prosoundweb.com/church-sound-the-biggest-key-to-mixing-like-a-pro/2/). The stated problem: techs do not know who is playing until the last minute, and musicians do not know where to stand (https://www.prosoundweb.com/church-sound-simple-stage-planning-in-four-easy-steps/).
- Facilities requests in congregations are mostly forms with an uploaded or hand-marked diagram and a lead-time rule, for example "at least 3 business days BEFORE the requested event setup" (https://form.jotform.com/242376343301146) and a blank set-up diagram to download and upload (https://irp.cdn-website.com/2c9d3132/files/uploaded/Room+Request+Procedure.pdf).

### 3.5 Stagehand (open source, church-specific)
Source: https://github.com/townyb-ctrl/Stagehand

- Single-file browser app for church production teams. 216 commits, no stars, not yet publicly launched.
- Workflow: import who is scheduled from Planning Center (or paste names); place gear on the stage shape; inputs auto-patch to the nearest stage box in band order; outputs feed mains and monitors; powered gear goes on the least-loaded circuit with load checks.
- Paperwork: stage plot, input list, outputs, cable pull list, power sheet, team sheet, load-in sheet, "spot cards", plot as PNG for a group chat, text summary.
- Saved weeks, a calendar of upcoming Sundays, venues and reusable setups, owned gear and cables.
- No AI, no hosted sharing, no audience seating. Licence not stated.
- This is the closest conceptual match to the planned feature found anywhere `[inference]`. Worth a hands-on look before design is fixed.

---

## 4. Event room and seating layout tools

| Product | Seating model | Templates | Handoff to venue staff | Price |
|---|---|---|---|---|
| **Cvent Event Diagramming** (formerly Social Tables) | To-scale from CAD/PDF; 700+ objects; setup template menu (classroom, staggered); sections and filters for thousands of seats; guest-level seating | Save layouts, templates, favourites; clone past events | Link with view-only or edit access, no account needed; comments; diagram status flag; PDF with optional equipment list and room notes | Free (3 events); Pro $1,500/yr; Premium $3,500/yr |
| **Prismm** (formerly AllSeated, now Cvent) | 2D and 3D; tables and chairs; guest lists; timelines attached to the plan for vendors | Predefined layouts | Team collaboration; reports on layout and seating | About $35/mo cited, dated |
| **Planning Pod** | Tables with chair configs; **straight or curved chair rows; grid builder that places whole grids of tables or chair rows with exact counts and spacing** | Reusable setup templates; venue libraries of room templates; favourite elements | **Setup notes on the layout, included in PDFs and synced to BEOs**; per-user view or edit logins; client link; equipment list export | $19 to $49/mo cited; 20% off for non-profits |
| **Tripleseat Floorplans** (formerly Merri) | Table assignments, room configuration; three detail tiers from greyscale diagram to photo-real | Not stated | **Floor plan tied to the event record**; staff open the approved plan from the event; client 2D and 3D sharing | Add-on to Tripleseat packages |

Sources: https://www.cvent.com/en/event-marketing-management/event-diagramming-and-seating, https://www.cvent.com/en/supplier-venue/event-diagramming-software/prismm-pricing, https://prismm.com/solutions/floor-planning-software-venues-planners-vendors, https://planningpod.com/event-floor-plan-software.cfm, https://tripleseat.com/products/floorplans/, https://floorplans.tripleseat.com/.

What carries over:
- **Named setups per room** chosen from a list is the universal pattern (Planning Center, Cvent templates, Planning Pod venue libraries).
- **The layout hangs off the event,** and staff reach it from the event, not from a separate tool (Tripleseat, Planning Center Calendar).
- **Setup notes travel with the diagram** into the printed sheet (Planning Pod, Cvent PDF add-ons).
- An **equipment count list derived from the diagram** is standard (Planning Pod export, Cvent equipment list).

What does not fit:
- All are to-scale and chair-accurate, aimed at banquets and guest seating. None models a seating block as "an arc, about 40 chairs" `[inference]`; the nearest is Planning Pod's curved row with a count.
- All are priced for venues and planners, far above a band tool.
- No ritual-furniture vocabulary, no audio. A reviewer says Prismm did not allow sharing and editing floor plans among colleagues (https://www.capterra.com/p/173852/AllSeated/), which conflicts with the vendor's claim.
- Independent complaints for Cvent and Tripleseat were not found in this pass.

---

## 5. Audio system documentation and patch tools

**AudioPatch** — https://audiopatch.net/
- Patch sheets, input lists, looms and system routing in the browser. No stage plot.
- Model: input list (channel, source, mic, stand); **FOH / monitor / broadcast splits**; **subsnakes A to Z as physical drop boxes with automatic position assignment**; looms with usage tracking; tielines.
- **Festival mode: a master patch holds house tielines; each band has its own overrides without changing the house patch.** This house-plus-override shape is the same shape as a room template plus a weekly service `[inference]`.
- Smart import of pasted PDF or Excel input lists, flagging duplicate channels and phantom conflicts.
- Device database of 1,114+ consoles, stage boxes, RF units with port-level Dante, MADI, AES50 and analog I/O and connection validation.
- "Crew Link" read-only mobile view. Multi-engineer live editing.
- Price: Free (2 projects, 1 export); Tech 4 euros/mo; Company 19 euros/mo.

**Flowstage** — https://flowstage.app/features/patch-list-generator/ — a visual system-plan canvas that generates patch lists and pull lists for prep, truck pack and load-in. Detail thin on the page.

**Patcher** — https://www.patcher.fr/ — "Stage plots, patch lists and console show files for live sound". Landing page only.

**Vectorworks ConnectCAD** — https://www.vectorworks.net/connectcad/capabilities — full signal-flow schematics with colour-coded signal types, devices with sockets, circuits, cable length estimation, cable reports and riser diagrams, rack layouts. About $150 to $180/mo on third-party listings. Integrator-grade; overkill here.

**Stardraw Design 7** — https://stardraw.com/sd7/features/overview — modular block schematics, rack layouts, plan view; large manufacturer symbol library; from $550 first year. **D-Tools System Integrator** — https://www.d-tools.com/system-integrator — proposal-to-install platform for integration firms with signal-flow drawings; enterprise pricing. Both are for permanent-install documentation by integrators, not weekly use.

**Spreadsheet conventions (the real incumbent).** Most working engineers use a spreadsheet or Word (https://www.prosoundweb.com/yours-mine-or-ours/, https://hub.yamaha.com/proaudio/livesound/seven-ways-to-ensure-a-smooth-sound-check). The conventions:
- Columns: channel, source name, mic or DI ("or similar"), stand type, 48V, stage box or sub-snake input, stage position, notes (https://h2rgear.com/posts/20260922-how-to-make-an-input-list/, https://www.prosoundweb.com/letting-it-ride/). Patch sheets add cable colour (https://theatreartlife.com/?p=69609). Riders add "provided by" band or house.
- Order: kick on 1, drums, bass, guitars, keys, vocals last. Stereo pairs start on odd channels. Leave spares. Keep like sources within one fader bank (https://www.prosoundweb.com/simple-yet-vital-best-practices-in-developing-input-lists-and-stage-plots/).
- Stage positions as DSL, DSC, DSR, USL, USC, USR.
- Monitor outputs listed under the inputs: mix number, recipient, wedge or in-ear, mono or stereo.
- Festival patch: identical 12-channel sub-snakes in each corner of the stage, each carrying a fixed group, so every source is on the same channel at every changeover (https://www.prosoundweb.com/foolproof-festival-patch/).
- An input list "maps every source to its snake channel and console channel" and the plot "is a guide for patching the stage" (https://soulsound.co.uk/blog_post/input-lists-and-stage-plots/).

**Text-format precedent: Schematex** — https://schematex.js.org/docs/stageplot
- A plain-text DSL that renders an SVG stage plot plus derived input and monitor schedules. Items have a kind, an id and x,y on a measured deck; mics carry `channel N source "…" model "…" stand … phantom …`; monitors are numbered mixes; `signal a -> b -> c` declares signal paths. Functions `deriveStageInputList` and `deriveStageOutputList` return the same rows the drawing uses. The site has a "Using Schematex with AI" page I could not load.
- Useful as proof that a small declarative vocabulary can carry plot, channels, mixes and signal paths together, which is the shape an AI-authored API needs `[inference]`.

---

## 6. AI-generated stage plots, 2024 to 2026

| Product | What the AI does | Source |
|---|---|---|
| StageBuilder Pro | Places gear from a plain-language description; claims agent access via MCP and API | https://stagebuilderpro.com/ |
| Stageplot Pro (web) | Generates a starting X32/M32 show file | https://stageplotpro.app/ |
| load·in | Builds from a rider or a photo of a list (AI not stated) | https://www.goforshow.io/ |
| AudioPatch | "Smart import" of pasted PDF or Excel lists (AI not stated) | https://audiopatch.net/ |
| TecRider | Generates icons only | https://tecrider.com/stage-plot-ai |
| Cvent | AI-assisted 3D event designer for rooms | https://www.cvent.com/en/event-marketing-management/event-diagramming-and-seating |
| Prompt templates | A prompt asking a chat model for a plot and input list | https://completeaitraining.com/prompts/write-stage-plot-and-input-list/ |
| Image generators | Pictures of stages, useless to a crew | easy-peasy.ai results |

- No MCP server for stage plots turned up in registries; the nearest is a theatre lighting cue server (https://github.com/bbernstein/lacylights-mcp).
- `[inference]` All AI found is one-shot generation into an editor. None was found that edits an existing saved room layout conversationally, fills roles from a schedule, or drafts the handoff message.

---

## 7. Feature matrix

Y = stated by the vendor. P = partial. blank = not found. ? = claimed but unverified.

| | Plot item to input row link | Stage box / snake patch | Monitor mixes modelled | Outputs / amps / speakers | Cable or power paths | Audience seating blocks | Saved room templates | Roles filled per week | No-login link | PDF | Console file / live console | AI authoring | Facilities handoff |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| StageBuilder Pro | Y | | | P (output list) | | | P (stage presets) | | Y | Y | file | Y, MCP ? | |
| Stageplot Pro web | Y | Y | Y | P | Y | | | | Y | Y | file | P (mix only) | |
| load·in | Y | | P (mix labels) | P | | | | | Y + QR | Y | file, 10 desks | P (import) | |
| StageOn | Y | P | | | | | P (ensembles) | P (PCO names ?) | Y | Y | sync ? | | |
| PatchBay Pro | Y | Y | | P | | | P | | Y | Y | | | |
| Stage Plan | Y, two-way | | Y | | P (power) | | P | | Y | Y | | | |
| HiveMind | Y | P | Y | P | Y | | | | Y | Y | | | |
| H2R Gear | Y, by cables | Y | | P | Y | | | | | | | | |
| TecRider | | | | | | | P | | Y | Y | | icons only | |
| BandHelper | P | | | | | | P (copy) | | | Y | | | |
| StagePlot Guru | P | | P (notes) | | | | | | | Y | | | |
| Planning Center Services | | | | | | | Y (image) | Y (named people) | P (plan view) | Y | | | |
| Planning Center Calendar | | | | | | P (image) | Y (named setups) | | P | P (report) | | | Y (link, report, app) |
| Stagehand | Y | Y | Y | Y | Y | | Y | Y (PCO import) | | Y | | | P (load-in sheet) |
| AudioPatch | n/a (no plot) | Y | P (splits) | Y | P (looms) | | Y (house patch) | | Y | Y | | P (import) | |
| Cvent / Prismm | | | | | | Y (to scale) | Y | | Y | Y | | P (3D) | Y |
| Planning Pod | | | | | | Y (rows, counts) | Y | | P | Y | | | Y (BEO) |
| Tripleseat Floorplans | | | | | | Y | ? | | Y | ? | | | Y (event record) |
| ConnectCAD / Stardraw | | Y | | Y | Y | | | | | Y | | | |

No row has every column. The two halves of the table (audio columns, room columns) are filled by different products.

---

## 8. Table stakes versus differentiators

**Table stakes in 2026** (a new entrant looks behind without these):
- Drag-and-drop top-down plot with rotate, resize, group, snap.
- Input list generated from, and kept in step with, the plot.
- Input row fields: channel, source, mic or DI, stand, 48V, position, notes.
- Monitor wedges labelled by mix number.
- One PDF that holds plot and lists, readable in greyscale.
- A read-only link that needs no account and always shows the latest version.
- Templates or duplicate-from-previous.
- Date and contact on the sheet.

**Differentiators seen in at least one product:**
- Native console files or console sync (load·in, Stageplot Pro, StageBuilder Pro, StageOn).
- Stage box and sub-snake patch with auto-assignment (PatchBay Pro, AudioPatch, Stagehand).
- Cable and power paths drawn and printed as their own page (Stageplot Pro, HiveMind).
- Per-audience visibility filters (StageOn).
- House patch with per-act overrides (AudioPatch).
- QR code on the PDF back to the live version (load·in).
- Change history with restore (StageOn Team).
- Power circuit load checks (Stagehand).
- Text-to-plot AI (StageBuilder Pro).
- Planning Center team import (StageOn Team, Stagehand).

---

## 9. Gaps none of them fill

Each is `[inference]` from the matrix and the sources above.

1. **One chain from position to console.** Pieces exist separately: plot to channel (many), channel to stage box (PatchBay Pro, AudioPatch), mix membership (Stageplot Pro, Stage Plan), console file (load·in). No product found holds position, role, mic, stage box input, console channel, monitor mix and wedge location as one linked record and lets you follow it in either direction. No product connects a plot to a **live** console; they all write a file to load. A 2019 US patent (10299059) describes a graphical monitor-mixing system that uses a stage plot to build mixes, so the idea of mixing from the map is not new, but I found no shipping stage-plot tool doing it.
2. **Output side.** Inputs are well covered. Mains, amps, speakers, matrix feeds, lobby or stream sends are an "output list" table at best. Full signal flow lives only in integrator CAD.
3. **Room plus stage on one map.** No tool draws movable audience seating as counted blocks alongside musicians, furniture and audio. Event tools are chair-accurate and to scale; band tools stop at the stage edge.
4. **Per-room layouts as the primary object.** Band tools organise by band or show. Planning Center templates are per room but are only a background image. A library of named layouts per room, each carrying its own seating, furniture and patch, was not found.
5. **Roles filled weekly.** Guidance says to plot roles and keep each role's channel fixed. Tools either use free-text labels or drop named people on a picture. Role slots that resolve to this week's people, with "position empty this week" handled, exist only in the unreleased Stagehand.
6. **Facilities handoff.** No stage-plot tool produces a setup sheet for a custodian (chair counts by block, furniture, what to leave clear, power needed where, by when) or sends it. No event tool includes the sound side. A single layout that yields two differently filtered messages, one to facilities and one to the sound engineer, was not found.
7. **AI as the main author over time.** Existing AI is first-draft generation. Conversational edits to a saved layout ("move keys house left, add a wedge on mix 4, swap to the ring seating") through an API were not found documented anywhere.
8. **Schematic by design.** The 2026 tools compete on 3D and real scale. Engineers ask that a not-to-scale plot simply say so. A deliberately schematic plot that states it is not to scale is unclaimed ground, and suits rooms where nobody has a CAD file.
9. **Liturgical vocabulary.** No tool has ark, bimah, reading table, Torah stand, lectern, candles or clergy positions. Church vocabulary (confidence monitor, camera positions) appears only in a blog guide.

---

## 10. What sound engineers say they want, and hate

Sourced from trade articles and reader letters; see the Reddit caveat at the top.

**Hate**
- **Out-of-date paperwork.** "Just how many outdated input lists and stage plots are being circulated" (Charlie Post). Riders reflect "a version of a band that's months or years old" because agents send whatever they have (https://www.prosoundweb.com/letting-it-ride/). "An outdated plot is worse than no plot" (vendor guide, https://stagebuilderpro.com/blog/stage-plot-mistakes).
- **Plot and list that disagree.** The input list names one drummer while the plot shows another, "The answer is going to dictate which mics I use" (Terence Gray, https://www.prosoundweb.com/hitting-a-chord-reader-responses-regarding-stage-plots-input-lists/). Three vocal mics drawn, two listed (https://blog.sonicbids.com/how-to-create-a-stage-plot-and-input-list-that-sound-techs-will-love).
- **Changes with no notice.** Acts "will change between the day they send in their tech and when they arrive on stage".
- **Ambiguous left and right.** Mixed stage-left and house-left labels; plots drawn from the drummer's seat.
- **Mixed drawing perspectives** (top-down and front-view icons together) cause setup errors.
- **Vague labels.** "Which guitar? You have three guitarists."
- **Missing monitor information.** "This is the one that makes monitor engineers lose their minds."
- **No power locations.** "'We need power' is not useful."
- **Cable paths found too late.** People "won't realize the error until sound check is set to begin in five minutes" (Charlie Post).
- **Not saying who brings what.**
- **Clutter and decoration.** StagePlotPro's 3D pictures are called "excessively detailed" (https://soundgirls.org/list-of-apps-and-software-for-designing-stage-plots/). Backline detail and drum mics do not belong on the plot.
- **Illegible prints.** Plots get printed in greyscale and shrunk.
- **No date or version.**

**Want**
- A current sheet, with date or expiry and a named contact with phone and email. Confirmed about 30 days out and again a week out.
- Audience at the bottom, landscape, one perspective, and a stated convention for left and right.
- Monitors labelled by mix number, wedge or in-ear, with what each person must hear.
- Each vocal position labelled with name and instrument, "George – Lead Guitar"; role names where names do not help.
- Power drops marked, voltage if touring abroad.
- **Cable routing and no-cable zones.** Charlie Post praises plots showing "how to get the sub snake, power, and monitor wedge cables downstage" and an X with "No Cables" across a gap that must stay clear.
- Input list as a ruled table with shaded alternate rows, in standard order, stereo pairs on odd channels, spare channels, a spare vocal mic.
- Columns for stand type, 48V, sub-snake and stage position.
- Common mic models with an acceptable alternative.
- Channel numbers that match the console exactly when a show file is involved.
- A note that the plot is not to scale, if it is not.
- Printed copies at the stage box, the mic box and the desk.
- Fixed channels per position week after week in a house venue, so nothing is re-patched.

**Where engineers disagree** (so the tool should allow both)
- **One page or two.** ProSoundWeb's best-practice piece says "avoid the temptation to combine input lists and stage plots together". Mark Frink says "a one-page document that combines an input list with a stage plot is essential". `[inference]` Both are satisfied when the two views come from one record and can print together or apart.
- **Numbers on the plot.** Yamaha says number mics and DIs on the plot to match the list. ProSoundWeb says do not, because the numbers drift out of step. `[inference]` The objection is to hand-maintained numbers; generated numbers remove it.
- **Whose left.** Roger Talkov argues for audience perspective for everything; other guides label stage left and right from the performer's view. `[inference]` Print the convention in the legend and use house-left / house-right wording alongside.

---

## 11. Implications for the stage-maps design

All `[inference]`.

- Meet the table stakes in section 8 first; engineers will judge the output against the 2026 tools, not against a hand sketch.
- Lead with what nobody has: per-room layouts, counted seating blocks, ritual furniture, roles filled from the week's roster, and two filtered handoffs from one map.
- Keep one record per input that carries position, role, mic, stand, stage box input, console channel and mix sends. Generate the plot labels and the list from it, so they cannot disagree.
- Adopt the house-plus-override shape (AudioPatch festival mode, the church "standing input sheet"): the room layout owns the patch; a given week only overrides who fills each role and which positions are empty.
- Put date, version, contact, a "not to scale" note, and the left/right convention on every printed page. Consider load·in's QR code back to the live link, since stale printouts are the top complaint.
- Offer layer filters by reader (facilities, sound, musicians), as StageOn does, and use them to build the two emails.
- Draw cable and power paths and no-cable zones as first-class items; engineers ask for them and few tools have them.
- Expect StageBuilder Pro to be cited as "already does AI and MCP". The answer is persistence and context: editing a saved room over time, filling roles, and knowing the live console, not one-shot placement.
- The app's existing monitor bridge makes "map to live mix" possible where competitors only export files. That is the strongest unique link, and the most worth verifying against Stagehand and Stageplot Pro hands-on.

## 12. Suggested follow-ups

- Read r/livesound and r/churchtech threads on stage plots by hand (blocked for this pass).
- Try StageBuilder Pro's AI Builder and find its MCP or API documentation.
- Run Stagehand locally; it is the nearest design neighbour.
- Create a Planning Center Services stage layout and a Calendar room setup to confirm the gaps in 3.1 and 3.2.
- Check StageOn's Planning Center integration claim.
- Look at an AudioPatch festival-mode export and a load·in PDF as reference outputs.
