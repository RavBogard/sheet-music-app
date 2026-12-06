# Stage maps — design

Daniel, 2026-12-06. Three interview rounds; research in the `research-*.md` files beside this one.

## 1. What and why

One plan per service that says where everyone is, how the room is set, and what sound gear and
patching that implies. It exists first to help plan unusual set-ups, then to hand the same plan to
facilities (room set-up) and to Drew (sound). It is the spine for three later projects: wedge-mix
control from the map, a more honest bridge, and automatic multitrack recording tied to setlists.

**Goals**
- Rooms with saved layouts (CRC sanctuary: Bima, Shir Shabbat circles, Shabbat-morning floor);
  a service picks a layout and tweaks it; role positions are filled with that week's people.
- The input list and monitor list are DERIVED from the plan, never typed separately.
- Claude authors through MCP first; a person nudges things by dragging in the browser.
- Outputs: in-app view, no-login share link, PDF sheets (facilities view, sound view), gig packet
  page, and an email to staff on "final" (built, switched OFF until Daniel gives addresses and
  approves wording).
- Both tenants. Brothers Lazaroff use it as per-venue plans.

**Non-goals (this project)**: to-scale drawing, individual chairs, gear counts/inventory, cameras,
accessibility planning, writing anything to the console, recording.

**Anti-goals**: a plot and an input list that can disagree; anything that emails a person without
the switch being on; any change in what the band sees in Perform.

## 2. Decisions (Daniel's, as he made them)

- Schematic, roughly right. Audience at the bottom of the drawing. Claude builds a room's base
  drawing from his description.
- Saved layouts + weekly tweaks; roles filled weekly; seating as blocks with chair counts.
- Sound to full signal flow; gear by name only; console link at CRC only.
- Also on the map: ritual furniture, power, cable paths.
- The three sanctuary layouts share ONE patch (house patch); only positions and wedges change.
- Email is sent by the app when he marks a plan final, with a change notice on later re-finals.
  Off until switched on.
- Later projects (recorded here so the model leaves room): control of wedge mix N goes
  automatically to the person placed at a wedge on mix N and lapses after the service; one usual
  mix per person; the app sets strip names/colours/sends, a full scene recall is one confirmed tap
  by Drew with an extra warning (not a refusal) during a service; recording is automatic and
  everything publishes automatically.

## 3. Approaches considered (lead's call; Daniel handed over the how)

1. **Typed plan data + one pure SVG renderer** (chosen). The plan is JSON; one function turns it
   into SVG for the editor, the share page and the PDF (through the existing Chromium route).
   Easy for Claude to write, lists derive from it, no new dependency.
2. Whiteboard library (tldraw/Excalidraw). Rejected: tldraw needs a paid licence; freeform shapes
   cannot yield an input list.
3. Canvas library (Konva/Fabric). Rejected: needs a second render path for print.

Plan storage: a plan holds a **snapshot** of its layout's items, edited freely for the week.
Rejected: override deltas against a live layout (harder to reason about; a later layout edit
would silently change past services).

## 4. Data model

Flat collections, every row stamped `orgId`, rules as for `contacts` (read: members of the org;
write: band_leader and admin; server writes through the Admin SDK). Coordinates are abstract
units on a 1000-wide canvas; `y` grows toward the audience.

```ts
// stage_rooms/{id}
interface StageRoom {
  id: string; orgId: string; name: string; venue?: string; notes?: string;
  canvas: { width: 1000; height: number };
  base: BaseShape[];            // walls, bima, doors, booth, floor boxes, labels
  patch: HousePatch;            // the room's permanent sound system
  consoleLinked?: boolean;      // CRC sanctuary only; reserved for the monitors project
  updatedAt: Timestamp; updatedBy: string; rev: number;
}
interface BaseShape { id: string; kind: 'wall'|'area'|'platform'|'door'|'booth'|'floorbox'|'outlet'|'label';
  x: number; y: number; w?: number; h?: number; rot?: number; points?: [number, number][]; label?: string }

interface HousePatch {
  inputs: PatchInput[];         // one per console channel that has a permanent home
  outputs: PatchOutput[];       // wedge mixes, mains, subs, matrices, record/stream feeds
  devices: PatchDevice[];       // console, stage boxes, snakes, amps, speakers, DIs racks, Dante card
  links: PatchLink[];           // device/socket -> device/socket, the signal-flow diagram
}
interface PatchInput { id: string; channel?: number; source: string; mic?: string; di?: boolean;
  stand?: string; phantom?: boolean; device?: string; socket?: string; notes?: string }
interface PatchOutput { id: string; kind: 'wedge'|'main'|'sub'|'fill'|'matrix'|'record'|'stream'|'other';
  label: string; bus?: number; device?: string; socket?: string; notes?: string }
interface PatchDevice { id: string; kind: 'console'|'stagebox'|'snake'|'amp'|'speaker'|'processor'|'network'|'other';
  label: string; model?: string; location?: string }
interface PatchLink { id: string; from: { device: string; socket?: string }; to: { device: string; socket?: string };
  cable?: string; label?: string }

// stage_layouts/{id}
interface StageLayout {
  id: string; orgId: string; roomId: string; name: string;
  serviceTypes?: string[];      // suggests this layout for these service types
  items: StageItem[]; notes?: string;
  updatedAt: Timestamp; updatedBy: string; rev: number;
}
type StageItem =
  | { id: string; kind: 'position'; x: number; y: number; rot?: number; role: string;
      instrument?: string; inputIds?: string[]; wedgeId?: string; seated?: boolean; notes?: string }
  | { id: string; kind: 'wedge'; x: number; y: number; rot?: number; outputId: string }
  | { id: string; kind: 'seating'; x: number; y: number; rot?: number; label?: string;
      shape: 'rows'|'arc'|'ring'; rows: number; chairs: number[];   // chairs per row / per ring
      radius?: number; spanDeg?: number; rowGap?: number; aisles?: number }
  | { id: string; kind: 'furniture'; x: number; y: number; w?: number; h?: number; rot?: number;
      type: string; label: string }       // ark, reading table, lectern, candle table, riser...
  | { id: string; kind: 'gear'; x: number; y: number; rot?: number; type: string; label: string;
      inputIds?: string[] }               // amp, DI box, keyboard rig, drum kit, mic on stand
  | { id: string; kind: 'power'; x: number; y: number; label?: string }
  | { id: string; kind: 'cable'; points: [number, number][]; label?: string; crossesWalkway?: boolean }
  | { id: string; kind: 'label'; x: number; y: number; text: string };

// stage_plans/{id}   id = `plan__${setlistId}` (one plan per setlist)
interface StagePlan {
  id: string; orgId: string; setlistId: string; roomId: string;
  layoutId: string; layoutName: string; layoutRev: number;   // provenance of the snapshot
  items: StageItem[];                                         // snapshot, edited for the week
  people: Record<string /* position item id */, { name: string; contactId?: string; userId?: string }>;
  extraInputs?: PatchInput[];   // one-off inputs this week that are not in the house patch
  notes?: { general?: string; facilities?: string; sound?: string };
  status: 'draft'|'final'; revision: number;                  // bumps on each finalize
  finalAt?: Timestamp; finalBy?: string; finalDigest?: string; // digest of what was last sent
  shareId: string;              // 22+ char random token, the no-login link key
  updatedAt: Timestamp; updatedBy: string;
}
```

Nothing is added to `Setlist`: the plan id is derived from the setlist id (`plan__<setlistId>`).

Org config (`orgs/{id}` schema): feature key `stageMaps` (on for both tenants), and
`stageMaps: { emailEnabled: boolean (default false); recipients: { name, email, view: 'facilities'|'sound' }[] }`.

**Derivations** (pure functions in `src/lib/stage/derive.ts`):
- `inputList(room, plan)`: house-patch inputs referenced by a placed position or gear item, plus
  `extraInputs`, each with the person's name and role, ordered by channel. Unreferenced house
  inputs are listed as "not in use this week".
- `monitorList(room, plan)`: each placed wedge -> its output (mix/bus) -> the positions pointing
  at it -> the people there.
- `seatingSummary(plan)`: per block and total chair counts.
- `planDiff(a, b, view)`: plain-language list of what changed, filtered to what a facilities or
  sound reader cares about. Used by the change-notice email.
- `validate(room, layoutOrPlan)`: warnings, never refusals — an input used by two positions, a
  position with no input, a wedge with no output, an item outside the canvas, a role left unfilled.

## 5. Rendering

`src/lib/stage/render.ts`: `renderStageSvg(room, itemsHolder, opts)` -> SVG string. Pure, no
DOM, no React, no browser APIs, so it runs on the server, in tests and in the browser.
`opts.view`: `'full' | 'facilities' | 'sound'`.
- facilities: base, seating with counts, furniture, risers, power, positions as plain markers.
- sound: base (faint), positions with name + role + channel numbers, wedges with mix numbers,
  gear, power, cables.
Conventions (research): audience at the bottom and labelled; stage left/right labelled from the
performer's view; landscape; every sheet carries room, layout, service date, revision and
"as of" time. Text uses the embedded Alef-capable font path so Hebrew names print.
`renderSignalFlowSvg(room.patch)`: a left-to-right block diagram from devices and links.

## 6. MCP tools (`src/lib/mcp/tools/register-stage-maps.ts`, feature `stageMaps`)

Read: `list_stage_rooms`, `get_stage_room`, `list_stage_layouts`, `get_stage_layout`,
`get_stage_plan` (by `setlistId`; returns the plan, derived input/monitor/seating lists,
warnings, share URL), `preview_stage_map` (returns a PNG image content block of a room, layout
or plan in a chosen view, rendered through the existing Chromium route, so Claude and Daniel can
see it in chat).

Write (F-05: `dryRun` defaults to true and returns the full report incl. warnings; a real write
needs `dryRun:false, force:true`; all take `expectedRev` where a doc exists):
`save_stage_room`, `save_stage_layout` (create or replace), `delete_stage_layout` (refused while
a draft plan points at it unless forced), `set_stage_plan` (setlistId + layoutId; snapshots the
layout, fills `people` from the setlist's musicians and assignments by matching role/instrument,
reports unfilled roles), `edit_stage_plan` (ops: add / move / update / remove item, set person,
set note, add extra input), `finalize_stage_plan` (two-call confirm token; bumps revision; sends
the emails only when `emailEnabled` and returns exactly what would be / was sent),
`generate_stage_sheet` (PDF: facilities, sound, or both -> signed URL),
`set_stage_recipients` (admin; stores recipients, never flips `emailEnabled` — that is a second,
explicit `enable_stage_emails` admin tool behind a confirm token).

Agent guide: a short "Stage maps" section — draft, preview, read warnings back, never finalize
unasked.

## 7. Web

- `/(main)/stage/[setlistId]`: the plan. View tabs (Everything / Room set-up / Sound), the
  derived lists beside the drawing, a layout picker, and edit mode: drag positions, wedges,
  furniture and seating blocks (pointer events on the SVG, touch-friendly for iPad), tap an item
  for a small property sheet. Saves go through a server route that uses the same write functions
  as the MCP tools.
- `/stage/s/[shareId]`: public, server-rendered, read-only, same three views, print button.
  Looked up by `shareId` through the Admin SDK; no public Firestore rule on the collections.
- A "Stage map" link on the setlist page; rooms and layouts managed at `/(main)/stage`.
- PDF: HTML -> PDF through the existing Chromium renderer; page 1 drawing, page 2 lists; QR code
  back to the share link.
- Gig packet: optional stage page (sound view + input list) when the setlist has a plan.
- Email (off by default): facilities view to facilities recipients, sound view to sound
  recipients; subject carries service, date and revision; a re-final leads with `planDiff`;
  Reply-To is the person who finalized.

## 8. Build slices

- **A — model, rules, derivations, renderer, MCP tools.** Collections, rules + emulator tests
  for both tenants, `derive.ts`, `render.ts`, the tool family, feature flag, guide section.
- **B — bridge honesty fixes** (independent; `bridge/src/**` and the app's staleness checks):
  state `updatedAt` only advances when the desk actually answered; socket loss is published at
  once; the reconnect loop starts even when the desk is off at boot; a canary proves the command
  listener is alive; the ownership check honours every bus a person holds.
- **C — web, share link, PDF, gig packet page, email.** After A merges.
- **D — seed** the CRC sanctuary room, house patch and three layouts through the tools, from
  Daniel's description and the live console's channel names.

Later projects get their own design docs: monitors from the map; the bridge as a headless
service on the always-on laptop; recording.

## 9. Left to the builder

Icon drawing, exact colours within `docs/design/DESIGN.md` tokens, ring/arc geometry, the
property-sheet layout, id generation, test fixtures.
