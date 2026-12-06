# Stage maps: research on practices, standards and tech options

Date: 2026-12-06. Web research only; no code was changed.

## How to read this file

Every claim carries one of three marks:

- **[S]** sourced: stated by a page fetched or returned in search during this research. The URL follows.
- **[K]** domain knowledge: widely held practice that I did not re-verify against a page in this session. Treat as probably right, check before it becomes a hard rule.
- **[I]** inference: my own reasoning or recommendation for this app.

Gaps in the research are listed at the end. Notably: Reddit (r/livesound) and Sweetwater's InSync articles could not be read (search returned headings only), and no Shure or Sound on Sound article on stage plots surfaced. ProSoundWeb carried most of the weight for sections 1 and 2.

---

## 1. Stage plot conventions

### Orientation and naming

- **[S]** Put the audience at the bottom of the page and label it. Use landscape orientation on standard letter paper, stage wider than tall. (ProSoundWeb, "Simple Yet Vital": https://www.prosoundweb.com/simple-yet-vital-best-practices-in-developing-input-lists-and-stage-plots/)
- **[S]** Stage left and stage right are from the performer's point of view facing the audience; "house left/right" are from the audience's. Downstage is toward the audience, upstage away. (https://www.backstage.com/magazine/article/main-theater-stage-positions-77893/ and https://en.wikipedia.org/wiki/Blocking_(stage))
- **[I]** Consequence for an audience-at-bottom drawing: stage right is on the left side of the page and stage left on the right side. (One search summary stated the reverse; it is wrong. A performer facing down the page has their left hand on the page's right.) Print both "SR" and "SL" on the plot and "AUDIENCE" at the bottom so nobody has to work it out.
- **[S]** State the left/right convention for stereo sources too (is "overhead L" stage left or audience left?). (ProSoundWeb, same article.)
- **[I]** In-the-round rooms break the stage-left/right vocabulary because there is no single audience side. Use fixed room anchors instead (ark wall, main doors, compass or "door side / window side") and print a north-arrow style marker. Keep SL/SR only for layouts with a clear front.

### What must be on it

- **[S]** Monitor wedge positions labelled by mix number; instruments and amps; risers, carpets and scenic elements with dimensions; music stands; power drop locations (voltage if touring abroad); vocal mic positions labelled with the person's name and instrument ("George - Lead Guitar"); other mic positions and stand types. (ProSoundWeb, same article.)
- **[S]** A date or version title on every document, an optional expiry date, and a named contact with email and phone. Venues routinely work from outdated copies. (ProSoundWeb, same article; ProSoundWeb "Letting It Ride": https://www.prosoundweb.com/letting-it-ride/)
- **[S]** Draw to scale if possible; if not, say "not to scale" on the plot. Use one perspective throughout (top-down), not a mix of top-down and front-view clip art. (ProSoundWeb, same article.)
- **[S]** Note wireless use, extra-long cable runs and boom versus straight stands, on the plot or the input list. (BandHelper: https://www.bandhelper.com/tutorials/building_stage_plots.html)
- **[S]** The plot and the input list must agree: three vocal mics drawn means three on the list. (Soundbrenner: https://www.soundbrenner.com/blogs/articles/make-one-page-stage-plot-input-list-before-soundcheck)

### Symbols

- **[K]** There is no formal standard for stage-plot icons. Common practice: simple top-down shapes; wedge = a wedge/trapezoid pointing at the performer with its mix number; mic = small circle or "X" with a label; DI = small labelled box; power drop = a circle or lightning mark labelled "AC"; riser = a rectangle with dimensions; people = a circle with name and role.
- **[S]** Existing plot tools group items in the same categories: microphones and stands (boom, straight, drum, overhead), DI boxes, wedge and in-ear monitors, power drops, risers, music stands. (Schematex stage-plot docs: https://schematex.js.org/docs/stageplot; StagePlot v2 guide: https://petesimple.github.io/stageplot/guide.html)
- **[I]** A small fixed symbol set with text labels beats a large icon library. It prints in black and white, is trivially expressible as structured data, and avoids the "random web images" mistake below.

### Common mistakes

- **[S]** Handwritten or napkin plots; tiny type (crews read under dim stage light, so use larger-than-normal type); cloud documents that need a login or connectivity on site (send a PDF). (ProSoundWeb, same article.)
- **[S]** Numbering mics and DIs on the plot. It drifts out of sync with the input list; leave channel numbers to the list. (ProSoundWeb, same article.)
- **[S]** Drawing drum mics and backline detail (amp models, pedalboards) on the plot. Drum mics live on the input list; backline belongs in a separate list. Keep the plot to essentials. (ProSoundWeb, same article.)
- **[S]** No date, so nobody can tell which copy is current. (ProSoundWeb, both articles.)
- **[S]** ProSoundWeb recommends keeping plot and input list as separate pages because combined pages shrink the text; other sources recommend one page for small acts (https://petesimple.github.io/stageplot/guide.html). **[I]** For this app: separate pages in one PDF, each page self-identifying (event, date, revision).

**[I] Tension to resolve in design:** the "do not number mics on the plot" advice assumes two hand-maintained documents. Here the input list is derived from placed items, so drift cannot occur. A small channel badge on the plot is then safe, and it is useful to a volunteer patching the stage. Offer it as a print toggle.

---

## 2. Input lists, patch sheets and riders

### Columns

- **[S]** Baseline: channel number, source name with mic model, then phantom power, sub-snake assignment, alternate mic, stand choice. (ProSoundWeb, "Foolproof Festival Patch": https://www.prosoundweb.com/foolproof-festival-patch/ and "Simple Yet Vital" above.)
- **[S]** Small-band minimum: channel, source, mic or DI, stand type, notes. More advanced lists add sub-snake channel, colour coding and the input's location on stage. (Soundbrenner article above; Daysheets glossary: https://www.daysheets.com/glossary/input-list)
- **[S]** A forum-typical layout: Number | Name | Mic | Stand | Sub Snake | Outboard, with outboard/insert columns now rare on digital desks. (Gearspace: https://gearspace.com/threads/channel-lists.1165644/)
- **[S]** A church example puts the snake/path in column 2, colour-codes sections by snake (drum snake blue, stage snake red, iso-room tie lines green, direct-to-rack black), and is designed so that every usual band configuration fits without re-patching. (Mike Sessler, ProSoundWeb church sound: https://www.prosoundweb.com/church-sound-the-optimized-stage-input-sheets/)
- **[I]** Recommended column set for this app, in print order: Ch | Source (instrument + person) | Mic/DI | Stand | 48V | Stage box / snake input | Sub-snake | Position on stage | Notes. Insert/outboard as an optional column, hidden by default.

### Ordering and conventions

- **[S]** Conventional order: kick on 1, through drums, bass, guitars, keys, with vocals on the highest inputs. Local crews patch this order most often. (ProSoundWeb, "Simple Yet Vital".)
- **[S]** Festival patch: the first twelve channels (one sub-snake) follow a standard drum order: kick in, kick out, snare top, snare bottom, hats, up to four toms. Inputs appear in the same order at every console. On a shared console the standard patch usually wins over an act's custom list. (ProSoundWeb, "Foolproof Festival Patch"; Mix, Steve La Cerra: https://www.mixonline.com/blog/mix-live-blog-steve-la-cerra-input-list)
- **[S]** Start stereo pairs on odd channels; do not split a pair or family across fader banks; leave spare channels; include a spare vocal mic. (ProSoundWeb, "Simple Yet Vital".)
- **[S]** Name sources descriptively with instrument, number and player ("Electric Guitar 1 - John"). Specify common mic models; if a special mic is required, say the artist brings it. (Same.)
- **[S]** Table with gridlines and alternating row shading. (Same.)
- **[S]** At festivals, labelling the stand and the stage box is usually enough; stage boxes get positional names such as "Box D, downstage left, Inst 4-6, Vox 4-6". (ProSoundWeb, "Foolproof Festival Patch".)
- **[K]** Colour conventions are per-engineer, not standardised. A common scheme on X32-family desks: drums one colour, bass another, guitars, keys, vocals, playback/FX each their own. The console offers only eight colours (see section 4), so a scheme must fit in eight.
- **[I]** For a house of worship the Sessler approach is the better fit than the festival patch: a fixed house patch where each input has a permanent home, and events mark which inputs are in use. This matches "reusable room, per-event instance" in section 6.

### Outputs and monitor mixes

- **[S]** Include a monitor mix list and mix notes with the input list; label wedges on the plot by mix number. (ProSoundWeb, "Simple Yet Vital".)
- **[S]** Riders state the number of wedges and mixes, whether a monitor desk or engineer is needed, and whether the act brings in-ears needing a feed. (ProSoundWeb, "How To Maximize The Effectiveness Of The Technical Rider": https://www.prosoundweb.com/how-to-maximize-the-effectiveness-of-the-technical-rider/2/; Ridline: https://medium.com/ridline/everything-you-need-to-think-about-when-writing-out-technical-needs-of-your-tech-rider-7e6804cb59e7)
- **[I]** Output list columns: Mix/bus number | Name | Who it serves | Speaker type (wedge, in-ear, fill) | Physical output (console XLR or stage-box output) | Amp/channel if passive | "What they want in it" notes. The app already holds bus names and per-person bus assignment, so most of this is derivable.

### Rider structure

- **[S]** A rider splits into technical and hospitality parts. The technical part's core is the stage plan and the channel (input) list, plus an equipment/backline list stating what the act brings and what the promoter supplies. (https://en.wikipedia.org/wiki/Rider_(theater); Improvised Music Company: https://www.improvisedmusic.ie/supporting-musicians/resources-opportunities/what-is-a-technical-rider-and-why-do-i-need-one; MusicNSW template: https://www.musicnsw.com/resources/tech-rider-stage-plot-template)
- **[S]** Festivals ask for a current plot and input list roughly 30 days out, and local crews "advance" the show by sending the documents back to confirm they are current. (ProSoundWeb, "Letting It Ride" and "Simple Yet Vital"; Ticket Fairy: https://www.ticketfairy.com/blog/technical-advancing-for-festivals-coordinating-with-artists-production-riders)
- **[I]** Suggested sections for the app's PDF, in order: cover block (event, date, room, revision, contacts) | room/stage plot | input list | outputs and monitor mixes | patch (stage boxes, sub-snakes) | power | notes and backline. For gigging bands the same data yields an outward-facing rider page set; for the synagogue it yields the facilities and sound sheets.

---

## 3. Signal-flow and system diagrams

### How small venues and houses of worship document systems

- **[S]** Block diagram convention: inputs on the left, outputs on the right, signal reads left to right. (General electronics drafting; Q-SYS Designer puts input pins on the left and output pins on the right: https://help.qsys.com/content/Q-SYS_Designer/Using_the_Schematic/Connections_and_Wiring_in_the_Schematic.htm; Full Compass signal-flow primer: https://www.fullcompass.com/gearcast/signal-flow-fundamentals-how-audio-and-video-move-through-an-av-system)
- **[S]** Vectorworks ConnectCAD models a schematic as devices with sockets (IN, OUT or IO, each with a signal type and connector type), joined by circuits that stay attached when devices move. Inputs sit on the left of a device and outputs on the right. Physical cable routes are a separate layer (a cable-path network through which circuits are routed). (https://app-help.vectorworks.net/2024/eng/VW2024_Guide/ConnectCAD/Connecting_sockets.htm and https://app-help.vectorworks.net/2024/eng/VW2024_Guide/ConnectCAD/Creating_circuits.htm)
- **[K]** Typical small-venue documentation is three artefacts: a one-line system block diagram (sources, stage boxes, console, processing, amps, speakers), a patch table (which stage-box input feeds which console channel; which console output feeds which amp or speaker), and a power one-line (which circuit feeds which outlet group). Speaker zones are named by coverage area (mains, front fill, delay, lobby, cry room, hearing loop).
- **[I]** Keep the logical view (signal flow) separate from the physical view (where the cable runs across the floor), as ConnectCAD does. The room plot shows cable paths and trip hazards; the block diagram shows what connects to what. Both derive from the same connection records.

### X32-family stage boxes and AES50 (facts that shape the model)

- **[S]** AES50 needs shielded Cat-5e with Ethercon ends, maximum 100 m. (X32 manual via ManualsLib: https://www.manualslib.com/manual/909783/Behringer-X32.html?page=22)
- **[S]** Stage boxes daisy-chain (box 1 port B to box 2 port A); an S32 can cascade with an S16/SD16 to use all 48 channels on one AES50 line. Each S16 is told which block of eight it represents (1-8, 9-16, ...). (Sweetwater setup guide: https://www.sweetwater.com/sweetcare/articles/behringer-x32-s16-setup/; Behringer S32 page: https://www.behringer.com/en/products/0606-ACQ)
- **[S]** Classic X32 routing assigns sources in blocks of eight: for example "AES50 A 1-8" feeds "Inputs 1-8". Outputs to the stage box are likewise assigned by block. (Same manual page; Maillot OSC document, routing section, see section 4.)
- **[S]** S16/S32 preamps are remote-controlled from the console. (Thomann/Behringer product pages: https://www.thomann.de/be/behringer_s32.htm)

### Open formats and standards

| Candidate | What it is | Fit here |
|---|---|---|
| GDTF (DIN SPEC 15800) and MVR (DIN SPEC 15801) | **[S]** Open device-description and scene-exchange formats; MVR is a zip with `GeneralSceneDescription.xml` carrying physical placement and logical patch. Scope is lighting, scenery and environment. (https://github.com/mvrdevelopment/spec and https://gdtf-share.com/help/developers/mvr_1_6/) | **[I]** Not a fit for audio patch or seating. Useful only as a pattern: one file holding placement plus patch. |
| ANSI J-STD-710 (AVIXA/CTA/CEDIA) | **[S]** 84 architectural floor-plan and ceiling-plan symbols for installed audio, video and control (speakers, devices, control interfaces, cabling). (https://www.avixa.org/resources/standards/av-control-architectural-drawing-symbols; https://www.cta.tech/standards/ansi-j-std-710-cta-cedia-2039/) AVIXA calls it free; CTA's store lists a non-member price, so check access. | **[I]** The closest thing to a symbol standard for speakers and wall plates on a room plan. Borrow from it for installed items; it does not cover live-stage items (wedges, mic stands, DI boxes). |
| ConnectCAD | **[S]** Proprietary Vectorworks module; device/socket/circuit model as above. | **[I]** Not an exchange format, but the right data shape to copy. |
| AES and ESTA standards | **[K]** AES67 (audio over IP), AES70/OCA (device control) and AES50 (the X32 stage-box link) standardise transport and control, not documentation. ESTA's standards programme covers rigging, DMX/RDM and similar. I found no AES, SMPTE or ESTA schema for input lists, patch sheets or stage plots. | **[I]** No open schema exists to adopt. Define a small in-house JSON schema; offer CSV export for interchange. |
| De facto interchange | **[S]** Load-In (goforshow.io, announced October 2026) ingests riders, typed or photographed lists and spreadsheets and emits a stage plot, PDF input list, labels, CSV and native console files, including X32/M32. (Mix: https://www.mixonline.com/technology/news-products/touring-engineer-launches-load-in-software) | **[I]** CSV input lists and native console scene files are the real interchange formats. Supporting CSV export, and later X32 scene/snippet export, covers it. |

---

## 4. X32/M32 OSC: what a stage plan can read and write

Primary source: Patrick-Gilles Maillot, "Unofficial X32/M32 OSC Remote Protocol". Home: https://sites.google.com/site/patrickmaillot/x32 (latest revision dated 2021 per search). The copy I extracted text from is an older 2016 revision mirrored at https://wiki.munichmakerlab.de/images/1/17/UNOFFICIAL_X32_OSC_REMOTE_PROTOCOL_%281%29.pdf, so anything added in firmware 4.x is marked [K]. Tools repo: https://github.com/pmaillot/X32-Behringer

### Addresses (all [S] from the Maillot document unless marked)

| Purpose | Address | Values and limits |
|---|---|---|
| Transport | UDP port 10023 | Send an address with no arguments to read it. |
| Live updates | `/xremote` | Lasts about 10 seconds; must be renewed. |
| Channel name | `/ch/[01..32]/config/name` | String, 12 characters maximum. |
| Channel icon | `/ch/[01..32]/config/icon` | Integer 1..74 (icon table in the document's appendix). |
| Channel colour | `/ch/[01..32]/config/color` | 0..15: OFF, RD, GN, YE, BL, MG, CY, WH, then the same eight inverted. |
| Channel source | `/ch/[01..32]/config/source` | 0..64: OFF, In 01-32, Aux 1-6, USB L/R, FX returns, Bus 01-16. |
| Other strips | `/auxin/[01..08]`, `/fxrtn/[01..08]`, `/bus/[01..16]`, `/mtx/[01..06]`, `/main/st`, `/main/m`, `/dca/[1..8]` each with `/config/name`, `/icon`, `/color` | Same name, icon and colour rules. |
| Preamp | `/headamp/[000..127]/gain` and `/phantom` | Gain -12 to +60 dB in 0.5 steps; phantom OFF/ON. Index 000-031 local XLR, 032-079 AES50 A, 080-127 AES50 B. |
| Input routing | `/config/routing/IN/1-8` ... `/25-32`, `/AUX` | Enum selecting an 8-channel block: local AN, AES50 A, AES50 B, CARD. |
| Stage-box and card feeds | `/config/routing/AES50A/1-8` ... `/41-48`, `/AES50B/...`, `/CARD/...`, `/OUT/1-4` ... | Enum selecting source blocks. |
| Physical outputs | `/outputs/main/[01..16]/src` | OFF, Main L/R, M/C, MixBus 01-16, Matrix 1-6, direct outs, monitor. Also `/pos`, `/delay`. |
| Scene, snippet, cue recall | `/-action/goscene`, `/-action/gosnippet`, `/-action/gocue` | Integer index. |
| Library operations | `/load ,si scene N`, `/save ,siss scene N name note`, `/delete`, `/copy`, `/rename` | Console replies with a status integer. |
| Current show position | `/-show/prepos/current` | Integer. |
| Bulk read | `/node ,s <path>` | Returns a text line of all values under a node. Replies are not standard OSC. |
| User routing | `/config/userrout/in/[01..32]`, `/config/userrout/out/[01..48]` | **[K]** Added in firmware 4.0: per-channel patching instead of blocks of eight. Verify paths and enums against the current Maillot revision before use. |

### Limits and pitfalls

- **[S]** `/xremote` expires after about 10 seconds. Flooding the console with `/node` requests over a slow link is called out as a risk. (Maillot document.)
- **[S]** Headamp indices address physical preamps, not channels. Which preamp feeds channel 5 depends on routing and channel source, so phantom and gain cannot be set "for channel 5" without resolving the route first. (Maillot document: index mapping above.)
- **[S]** Remote phantom works for AES50 stage boxes but not for Dante stage boxes on the expansion card. (Behringer ideas forum: https://ideas.behringer.com/p/phantom-power-and-dante)
- **[S]** Forum users report confusion about headamp index numbering (zero-based: index 009 is local input 10). (https://behringer.world/viewtopic.php?p=2938)
- **[S]** Scene recall replaces console state subject to scene safes; scene 0 cannot have safes. (Maillot document, show/scene section.)
- **[K]** Names are 12 characters, and the scribble strip shows fewer comfortably. An input list name like "Electric Guitar 1 - John" needs a separate short label ("EGtr1 John").
- **[K]** Only eight colours plus inverted variants exist, so an app colour scheme must map into them.
- **[K]** Block-of-eight routing means a single re-patch in the app can imply moving eight inputs at once on consoles not using user routing.
- **[K]** Switching phantom remotely can pop loudspeakers and can harm some ribbon mics and unbalanced sources. Scene recall during a service overwrites live fader moves.
- **[I]** Safety line for this feature: read everything freely; write names, colours and icons only on explicit confirmation with a before/after diff; never write phantom, gain, routing or scene recall automatically from a plan. If those are ever offered, gate them behind the sound engineer and refuse while a service is live. Read-back after write, because OSC over UDP has no delivery guarantee.

### Is pushing an input list to scribble strips commonly done?

- **[S]** Yes, usually through scene or snippet files rather than live OSC. Maillot's `X32SetScene` reads a scene/snippet file and sets names, icons, colours and sources; `X32GetScene` builds one from the console; `X32_Command` can batch-send lines from a file. (https://github.com/pmaillot/X32-Behringer)
- **[S]** X32 Scene Parser (Paul Vannatto, GPL) has a "List" mode that produces an input/output list (number, I/O assignment, name) from a scene, exportable to a spreadsheet: the reverse direction. (https://sourceforge.net/projects/x32sceneparser/)
- **[S]** Load-In generates native X32/M32 console files from an input list, in its free tier. (Mix article above.)
- **[K]** Engineers also prepare names and colours offline in X32-Edit / M32-Edit, and Mixing Station edits them live.
- **[I]** The app's bridge already reads `/ch/XX/config/name` and `/bus/XX/config/name`, so two cheap, safe features follow: (a) "compare plan to console" showing where names differ, and (b) "push names and colours" as a confirmed write. An exported snippet file (names, colours, icons only) is a zero-risk alternative that the engineer loads by hand.

---

## 5. Room and seating setup communication

### What the documents look like in event venues

- **[S]** A banquet event order (BEO) states headcount (expected, guaranteed, and the number the room is set for), setup and breakdown times, equipment (mics, screens, speakers) and the room setup. Its setup section lists equipment but not placement, so a diagram is attached for anything non-standard. (Cvent: https://www.cvent.com/en/blog/events/banquet-event-order; Amadeus: https://amadeus.com/en/resources/articles/banquet-event-order-beo; Perfect Venue: https://www.perfectvenue.com/post/what-is-a-beo)
- **[S]** The diagram shows table placement and seats per table, AV placement and traffic flow. (Same sources; HoneyBook: https://www.honeybook.com/blog/what-is-a-banquet-event-order)
- **[S]** Convention-centre practice (Moscone) requires floor plans submitted to the fire marshal showing aisles and exits. (https://moscone.com/fire-marshal-floor-plan-requirements-production-av)
- **[I]** What a facilities crew needs, in priority order: (1) ready-by time and strike time; (2) counts as a pull list (chairs, tables by size, music stands, risers, lecterns, ritual furniture); (3) a diagram with counts per block rather than individual chairs; (4) fixed anchors to measure from (wall, pillar, floor box); (5) aisle widths and what must stay clear (doors, ark, exits, accessible routes); (6) power: which floor boxes or outlets, where cable crosses a walkway and needs a mat or tape; (7) who to call; (8) what changed since the last version. No search result gave a house-of-worship-specific set-up sheet standard; this list adapts BEO practice.
- **[I]** Draw seating as blocks with a count ("Ring 2: 24 chairs") exactly as the brief proposes. Crews set by count and spacing, not by copying chair icons, and blocks keep the plot legible and the data small.

### Rules of thumb for chairs (not legal advice; the local fire marshal and adopted code govern)

- **[S]** Loose-chair occupancy planning: about 7 sq ft net per person (International Building Code figure for chairs-only assembly), commonly 7.5 sq ft for early planning. (Social Tables church layouts: https://www.socialtables.com/blog/meeting-event-design/church-seating-layout/; Eventbrite seating guide: https://www.eventbrite.com/blog/event-seating-guide/)
- **[S]** Rows with aisles at both ends: commonly capped at 14-16 chairs; rows reaching an aisle at one end only: 7-8. (Same guides.)
- **[S]** Code basis for those numbers: minimum 12 inches clear between rows (seat edge to the back of the row in front) for rows of 14 or fewer, growing by 0.3 inch per additional seat up to 22 inches. (Alaska fire marshal summary of the model code: https://dps.alaska.gov/getmedia/64f3f2c6-e42a-4703-88d6-be0f6ba120b7/MeansOfEgress_AssemblySeatSpacing)
- **[S]** Back-to-back row spacing: 30 inches is a tight minimum; 36 inches is markedly more comfortable. Chapel guides suggest 34-36 inches. (Eventbrite guide; https://www.coohom.com/article/how-to-optimize-seating-capacity-in-small-chapel-floor-plans, a lower-authority source.)
- **[S]** Chair width allowance about 18 inches per person; chair pitch along a row about 45-50 cm; circulation around seating 90-150 cm. (Church Executive: https://churchexecutive.com/archives/science-behind-the-seat-2; Rayon: https://www.rayon.design/knowledge-base/auditorium/layouts)
- **[S]** Aisles: chapel guidance of 48-72 inches for a main aisle and 36-48 inches for side aisles (lower-authority source, same Coohom article). **[K]** Model codes commonly require 36 to 44 inches or more depending on occupant load and whether seating is on one or both sides.
- **[S]** In assembly rooms with more than 200 loose seats on a flat floor, model codes require chairs fastened together in groups of at least three (some states cap groups at seven), or fixed to the floor; seating at tables is among the exceptions. (Maine fire marshal: https://www.maine.gov/dps/fmo/inspections-plans-review/seating; Massachusetts: https://regulations.justia.com/states/massachusetts/780-cmr/chapter-10/section-1028/subsection-1028-12)
- **[S]** Accessibility: the 2010 ADA Standards table for wheelchair spaces (4-25 seats: 1; 26-50: 2; 51-150: 4; 151-300: 5; 301-500: 6) formally applies to fixed seating. A single space is at least 36 inches wide, 33 inches each when two are adjacent, and must not overlap required aisle width. A wheelchair space takes roughly the width of two chairs. (https://www.corada.com/documents/2010ADAStandards/221; Access Board comparison: https://www.access-board.gov/ada/ada-ibc-comparison/chapter-8/; Rayon above.) **[I]** With movable chairs, use the table as the target anyway, spread the spaces rather than grouping them at the back, and put a companion chair beside each.

### In-the-round and concentric seating

- **[S]** For a round focal point, either arc each seating block to follow the curve, or place several blocks around the circumference. Ceremony planners describe full or half circles with rows curving around the focal point. (Social Tables: https://www.socialtables.com/blog/meeting-event-design/church-seating-layout/ and https://www.socialtables.com/blog/meeting-event-design/wedding-layouts/)
- No search result gave ring geometry rules, so the following are **[I]** derived from the row figures above:
  - Chairs in a ring = floor((2 x pi x radius x (1 - aisle fraction)) / chair pitch), with radius measured to the chair fronts and chair pitch about 20-22 inches for stacking chairs.
  - Each ring's radius grows by the row depth (about 36 inches), so each ring gains roughly 2 x pi x 36 / 21, about 10-11 chairs, before subtracting aisles.
  - Radial aisles cut every ring; the 14-per-segment rule of thumb means outer rings need more aisles than inner ones (or wider gaps), typically four aisles on the room's axes plus more as rings grow.
  - Keep one aisle aligned to the main door and one to the ark or ritual focus so processions and Torah carrying have a clear path.
  - In the round, everyone has someone's back: plan wedge and speaker aim, and where the leader faces, as part of the plot.
- **[I]** Store a ring as parameters (centre, inner radius, ring count, row depth, chair pitch, aisle angles and widths) and compute the count. The assistant and the crew then talk in the same terms ("3 rings, 4 aisles, 72 chairs"), and a drag changes one number rather than 72 positions.

---

## 6. Data-modelling patterns

Mostly **[I]**; analogues are cited where they exist.

### Three levels: room, layout template, event instance

- **Room**: fixed geometry and installed infrastructure. Walls, doors, ark, bimah, pillars, floor boxes and outlets (with circuit names), wall plates, installed speakers, the stage boxes' usual homes, the console and its house patch. Changes rarely; versioned.
- **Layout template**: a named arrangement in a room ("Shabbat morning in the round", "Friday night band", "B'nei Mitzvah"). Holds placed items and role slots, with no people or dates.
- **Event plan**: an instance for one date. References the template at a specific version and stores overrides only (moved, added, removed or changed items), plus the people filling slots. Analogue: the app's existing setlist templates and per-service setlists; MVR's split between device types and a scene that places and patches them (**[S]** https://github.com/mvrdevelopment/spec).
- Override rule: copy-on-write per item keyed by a stable item id. A template edit flows into future events but never into a plan already marked final; show "template changed since this plan was made" rather than silently re-basing.

### Role slots filled by people

- A slot is a position with a role ("Vocal Lead", "Guitar 2", "Rabbi", "Torah reader") and a kit: the default sources it brings (vocal mic; guitar DI plus vocal mic) and its monitor mix.
- An event fills a slot with a person; the person's profile can override kit defaults (own mic, prefers boom stand, left-handed setup, usual bus). Empty slots print as "TBD" and are flagged.
- The app already assigns musicians to services and people to monitor buses; slots should reuse those records rather than hold names as text.

### Deriving the input list from placed items

- Model, following ConnectCAD's device/socket/circuit shape (**[S]** section 3): placed item -> sources (each a signal needing an input) -> connection (to a stage-box or console input) -> console channel.
- The input list is a view: one row per source, joined to its connection and channel. The plot is another view of the same rows. Drift between the two becomes impossible, which removes the most-cited mistake in section 1.
- Channel assignment follows the house patch first (each source type has a permanent home channel, the Sessler approach, **[S]** section 2), then fills spares. A manual pin always wins and is recorded as an override.
- Derived warnings: more sources than free inputs on a box; phantom needed on a source patched to a non-phantom input; two sources on one input; a wedge with no mix; a slot with no person; a cable path crossing an aisle; chair count over the room's posted capacity.
- Outputs mirror this: speaker or wedge -> amp channel (if passive) -> physical output -> bus.

### Authoring by an assistant

- Semantic placement beats coordinates: "place slot Vocal Lead at downstage centre", "ring 2 gets 24 chairs" with named anchors and a coarse grid (for example 6 inch or 10 cm snap). Coordinates remain available for drag adjustments.
- Stable human-readable ids, real-world units (not pixels), an enumerated symbol set, and server-side validation that returns the derived warnings above in the write response.
- A dry-run mode returning the full derived report, matching the app's existing MCP convention.

### Change tracking after "final"

- "Final" freezes an immutable numbered revision (Rev 1) holding the full resolved plan, not a pointer to the template.
- Edits after final go to a working draft; "re-issue" creates Rev 2 and computes a structured diff against Rev 1: items added, removed, moved (with a distance threshold so a 2 inch nudge is not news), counts changed, slot person changed, channel or patch changed.
- Tag each diff entry by audience (facilities: counts, furniture, timing, power; sound: inputs, mixes, patch) so each recipient sees only what concerns them.
- Share links point to "latest final" by default, show the revision number and date prominently, and keep older revisions reachable and clearly marked superseded. Analogue: controlled-document practice in section 8.

---

## 7. Web tech for the editor, PDF and structured authoring

### What the repo already has (checked, not web research)

`package.json` already includes Next 16, React 19, `@dnd-kit/core`, `pdf-lib`, `puppeteer-core` with `@sparticuz/chromium` (used by `src/lib/chart-render/html-to-pdf.ts` and the `/api/render/chart` route), and `resend`. So a server-side HTML-to-PDF route on Vercel and an email sender both exist today.

### Options

| Option | Rendering | Licence | Fit |
|---|---|---|---|
| Plain SVG + React (own pointer handling) | SVG in the DOM | None needed | **[I]** Best fit. The data model is the document; the same components render in the browser, in a server-rendered share page and in the PDF. Costs: write drag, snap, select and pan/zoom yourself (a few hundred lines). |
| Konva / react-konva | Canvas | MIT (**[K]**; https://github.com/konvajs/konva) | **[S]** Good shapes, drag and touch, but no connectors, layout or editor workflow built in (https://konvajs.org/docs/guides/best-canvas-library.html). **[I]** Canvas means a second rendering path for PDF and no server rendering without a canvas shim; text is not selectable or crisp in print unless exported separately. |
| React Flow / xyflow | DOM nodes + SVG edges | MIT (**[S]** https://github.com/xyflow/xyflow) | **[I]** Excellent for the signal-flow block diagram (nodes, handles, edges), poor for a to-scale room plan (rotation, arcs, rings, dimensions). Needs a browser to lay out, so PDF goes through Chromium. Consider later for the block diagram only, or generate that diagram as static SVG from the connection records with no editor at all. |
| tldraw | DOM/SVG canvas | **[S]** tldraw licence, not open source for production: since SDK 4.0 (September 2025) production needs a licence key or the editor stops rendering after five seconds; hobby keys keep a watermark; commercial use, including internal tools, needs a paid licence with pricing by quote. (https://tldraw.dev/sdk-features/license-key; https://tldraw.dev/legal/tldraw-license; https://tldraw.dev/pricing) | **[I]** Rule out: licence cost and terms, and its freeform document model is the wrong shape for derived input lists. |
| Excalidraw | Canvas, hand-drawn look | MIT (**[K]**; https://github.com/excalidraw/excalidraw) | **[I]** Freeform whiteboard; elements carry no semantics, so the input list could not be derived. The sketchy style also reads as informal for a facilities document. |
| JointJS | SVG | Open-source core under MPL 2.0; JointJS+ is commercial (**[K]**; https://github.com/clientIO/joint) | **[I]** Capable diagramming library, but heavier than needed, not React-native in style, and the best features sit in the paid tier. |
| Fabric.js | Canvas | MIT (**[K]**; https://github.com/fabricjs/fabric.js) | **[I]** Same canvas drawbacks as Konva, with a more imperative API and a free-transform model the app would have to constrain. |

### Recommendation: plain SVG + React, driven by a typed JSON plan

**[I]** Reasons:

1. **One renderer for three outputs.** A pure function from plan JSON to SVG elements runs in the editor, in a server component for the no-login share page, and inside the existing Chromium HTML-to-PDF route. Vector output, real text, exact parity between screen and print.
2. **Structured data stays primary.** The assistant writes semantic records (slots, blocks, rings, sources, connections); nothing is stored as drawing primitives. Every library above except xyflow would push the model toward shapes.
3. **The interaction set is small.** Select, drag with snap, rotate in fixed steps, edit a count. No freehand drawing, no arbitrary resize. This does not justify a canvas framework.
4. **No licence exposure and no new heavy dependency.**
5. **Printability.** SVG with CSS prints in black and white cleanly, and a `viewBox` in real units (for example 1 unit = 1 cm) makes "to scale" free.

iPad Safari notes (**[K]**, standard web platform behaviour): use Pointer Events with `setPointerCapture`; set `touch-action: none` on the drawing surface so Safari does not scroll or zoom the page mid-drag; convert pointer coordinates with `getScreenCTM().inverse()`; make hit targets at least 44 px by adding invisible larger hit shapes; do not rely on hover; provide tap-to-select then drag, with nudge buttons as an accessible alternative; implement pinch zoom by changing the `viewBox` rather than CSS scale. `@dnd-kit/core` is already installed and can handle palette-to-canvas drops, while on-canvas moves are simpler with raw pointer events.

### Server-side PDF on Vercel

- **Route A, recommended [I]:** render a print HTML page containing the SVG plot plus HTML tables (input list, outputs, patch, pull list), and print it with the existing `puppeteer-core` + `@sparticuz/chromium` path. Tables paginate properly, fonts match the app (including Hebrew, which the app's PDF code already handles), and nothing new ships. Costs: cold-start latency and function size; **[S]** the Chromium build must match the puppeteer-core version (https://www.freecodecamp.org/news/will-it-blend-or-how-to-run-google-chrome-in-aws-lambda-2c960fee8b74/), and **[S]** SVG pattern fills can rasterise in Chromium PDFs (https://gist.github.com/s417-lama/84bf66de1096c4587e8187092fb41684), so use solid fills and strokes.
- **Route B, fallback:** SVG to PDF without a browser. **[S]** Options include `svg-to-pdf` / PDFKit-based converters supporting a subset of SVG elements (https://npmjs.com/package/svg-to-pdf), `svg2pdf.js` with jsPDF (https://github.com/yWorks/svg2pdf.js), and `rsvg-convert` binaries, which need a shipped binary and font configuration (https://npmjs.org/package/rsvg-convert-aws-lambda-binary). **[I]** Faster and smaller, but text, fonts and right-to-left shaping are where these break, and the tables would need a second layout engine. Only worth it if Chromium cold starts become a problem.
- **[I]** Generate the PDF once when a revision is finalised and store it, rather than rendering per request. The share link and the email then serve a fixed file per revision, which is also the right behaviour for an immutable revision.

---

## 8. Emailing operational documents

### Change notices after a "final" send

- **[S]** Put "update" and what changed in the subject line. (https://management.org/blogs/communications/2014/12/09/documentation-update-tips/)
- **[S]** Show the revision number on the front of the document. (Same.)
- **[S]** A notice should carry the document title, a change summary, any deadline and a direct link. (Docsie: https://www.docsie.io/blog/glossary/automated-notifications/)
- **[S]** The notice is not the authoritative document; readers confirm the revision and effective date on the controlled copy. (MangoApps controlled-document brief: https://www.mangoapps.com/templates/sites/controlled-document-change-brief)
- **[S]** If a newer revision exists, an attached older copy is stale; keep an audit trail of notices sent. (ServiceNow stakeholder email docs: https://www.servicenow.com/docs/r/etYGEBUVr6RQYKLnfpRuhw/mv6hsOOdiLV_lUVVK5sdTA; WordPress document-revisions notice plugin: https://wordpress.org/plugins/email-notice-wp-document-revisions/)
- **[S]** From the live-sound side: date every document and consider an expiry; crews confirm they hold the current version. (ProSoundWeb, section 1.)

**[I]** Applied to this feature:

- Subject pattern: `[Rev 2 - CHANGED] Sanctuary setup, Sat 12 Dec, Shabbat morning` and for the first send `[FINAL] ...`. Keep the event part of the subject identical across revisions so mail clients thread them.
- First lines of the body, before anything else: what changed, as three to six plain bullets filtered for the recipient's role ("Ring 3 removed: 72 chairs, was 96", "Piano moved to the window side", "Ready-by time now 8:30"). If nothing in their area changed, say so in one line rather than staying silent.
- State "This replaces Rev 1" and the time of issue. Link to the share page (always the latest final) and attach the PDF of this exact revision with the revision in the file name. The attachment serves people on site with poor signal; the link is the source of truth.
- Mark the PDF itself: revision and date in the footer of every page, and a changed-items marker (revision cloud or highlight) on the plot for the re-issue.
- Do not send on every edit. Sending is tied to the explicit "mark final" or "re-issue" action, with a preview of recipients and the diff first. Debounce accidental double-finals.
- Late changes (inside roughly 24 hours of ready-by time) deserve a louder subject and a prompt to phone, since email may not be read in time.
- Reply-To set to the person who finalised the plan (a monitored human inbox), with their phone number in the body. Optional "Got it" link per recipient so the author can see who has acknowledged; unacknowledged recipients are the ones to call.
- Log each send (revision, recipients, time, provider message id) on the plan.

### Deliverability basics

- **[S]** Google requires SPF or DKIM for every sender and recommends SPF, DKIM and DMARC for all; bulk senders need all three. The From domain must align with the SPF or DKIM domain to pass DMARC. DKIM keys of at least 1024 bits, 2048 recommended. (https://support.google.com/a/answer/81126; FAQ: https://support.google.com/a/answer/14229414)
- **[S]** These rules are enforced for personal Gmail recipients, which is where volunteers and freelance engineers usually are. (Same.)
- **[K]** Send from a consistent address on a subdomain used for app mail; plain-text part alongside HTML; a small PDF attachment (well under 1 MB) is fine for transactional mail, while large attachments hurt; no link shorteners; handle bounces and remove dead addresses; operational notices to a handful of named staff are transactional, so a footer explaining why they received it is enough.
- **[I]** The app already sends through Resend, so domain authentication is presumably in place; confirm DMARC alignment for whatever From address these notices use.

---

## Gaps and things to verify before they become rules

1. r/livesound, Sweetwater InSync, Shure and Sound on Sound were requested as sources but none could be read in this session. Sections 1 and 2 rest mainly on ProSoundWeb, Mix and smaller guides, which agree with each other.
2. The X32 OSC table comes from a 2016 revision of the Maillot document. Firmware 4.x additions (user routing) are from memory. Check the current revision and test on the real console.
3. Fire-code figures are summaries from state and vendor pages; section numbers differ by code edition and jurisdiction. Ask the local fire marshal for the room's posted capacity and any standing layout approvals, and treat the app's numbers as warnings only.
4. No house-of-worship-specific set-up sheet convention was found; section 5's crew list adapts BEO practice.
5. No open schema for audio patch or stage plots was found. This is a negative result from a limited search, not proof that none exists.
6. Licences for Konva, Excalidraw, Fabric and JointJS are from memory of their repositories; only tldraw and xyflow were confirmed in this session.
