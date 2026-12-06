# Stage maps: wedge mixes and the console from the map (design)

2026-12-06. A follow-on to `DESIGN.md` in this folder (section 2, "Later projects"). Research:
`research-monitors-bridge.md`. Code read against `master` at `5eded18a`.

---

## 1. What changes (for Daniel)

**For the band.** When you mark a week's stage plan final, each person standing at a wedge gets
control of that wedge's mix on their iPad for that service. Nobody picks buses any more. When a
musician opens the mixer they land straight on their own wedge, labelled with their name and
where they stand. Each person has one "usual mix" that follows them. If Daniel stands at wedge 3
this week and wedge 5 next week, his usual balance is loaded into whichever wedge he is at,
before soundcheck, gently (it starts quiet and fades up) and never above the limits Drew set. At
the end of each service the app remembers what each person ended up with, so next week starts
from there.

**For Drew.** Before the service, when the studio PC comes on, the app writes the week's names
and colours onto the console's channel strips and wedge mixes ("Daniel Gtr", "Sarah Vox", mix 3
named "Daniel"), loads everyone's usual mix, and then reads the console back to check what
actually landed. Drew's screen shows a plain status: "On the desk, checked 9:42", or "Waiting
for the studio PC", or a short list of what did not match. Recalling a full console scene stays
in Drew's hands: one tap and a confirm. If a service is already under way he gets an extra
warning, but the app does not block him. Drew can still take a mix for himself or give one to
someone by hand for one service.

**For Daniel.** Nothing new to do. Finalizing the plan is the trigger. Claude can tell you what
the console status is, but it never recalls a scene.

**What does not change.** Once a service starts the app writes nothing to the console on its
own: no names, no colours, no mix loads. During a service musicians can still move their own
faders as they do today. If the studio PC or the console is off, the wedges sound exactly as
they were left, and the app catches up the next time both are on. Brothers Lazaroff are not
affected: they have no console link.

---

## 2. How it works today

### 2.1 Stage maps (shipped, slices A to C)

- Types: `src/types/stage.ts`. A `StagePlan` (`stage_plans/plan__<setlistId>`) holds a snapshot of
  a layout's items, `people` keyed by position item id (`StagePerson { name, contactId?, userId? }`),
  `status: 'draft'|'final'`, `revision`, and `finalSnapshot` (the content as last finalized).
- A `PositionItem` carries `wedgeId` and `inputIds`. A `WedgeItem` points at a `PatchOutput` by
  `outputId`, and a `PatchOutput` has `kind: 'wedge'` and `bus`. The house patch lives on
  `StageRoom.patch`. `StageRoom.consoleLinked` is reserved for this project.
- `monitorList(room, plan)` in `src/lib/stage/derive.ts` already gives each placed wedge, its bus,
  the positions pointing at it and the people there. `inputList` gives each input's channel and
  who uses it.
- `StagePerson.userId` is filled by `fillPeople` (`src/lib/stage/people.ts`) from the setlist's
  `musicians[].uid` and assignment `musicianUid` (`peopleForSetlist`, `src/lib/stage/store.ts`).
- Finalize: `finalizePlan` (store.ts) sets `status: 'final'`, bumps `revision` and stores
  `finalSnapshot`. It is called by `finalizeAndNotify` (`src/lib/stage/finalize.ts`), which is
  shared by the MCP tool `finalize_stage_plan` (`src/lib/mcp/tools/stage-maps.ts`) and the web
  route `src/app/api/stage/plans/[setlistId]/finalize/route.ts`.
- Any edit (`editPlan`, store.ts) puts the plan back to `status: 'draft'` but leaves
  `finalSnapshot` in place. **This design derives everything from `finalSnapshot`**, so the
  console and the wedge grants follow the last finalized plan, never a half-edited draft.

### 2.2 The mixer (shipped)

- `config/monitor` (CRC only; `bridgeOrg()` is hard-coded `'crc'` in `firestore.rules`) holds
  `busAssignments: Record<busString, BusAssignment | BusAssignment[] | null>` with
  `BusAssignment { userId, userName }` (`src/types/monitor.ts`, mirrored to
  `bridge/src/types.ts` and checked by `npm run check:types`). It also holds `ceilings`, the
  bridge heartbeat (`bridge`, including `socketAlive`, `commandCanarySentAt`,
  `commandListenerOkAt`), `bridgeLease` and `bridgeControl`.
- Assignment is by hand: `BusAssignmentPanel.tsx` (a direct client write allowed by
  `mixerPrivileged()`), or the MCP tools `assign_monitor_bus` / `unassign_monitor_bus`
  (`src/lib/mcp/tools/monitor-observability.ts`, using `computeBusAssignmentAdd/Remove` in
  `src/lib/mcp/server-monitor.ts`). Entries have no expiry and no reason. Wedge buses are fixed at
  1 to 5 (`MONITOR_BUS_MIN/MAX`, server-monitor.ts).
- Enforcement is in the bridge: `FirestoreTransport.isCommandAuthorized`
  (`bridge/src/firestore-transport.ts`) lets admins and sound engineers through and otherwise
  checks `ConfigManager.getUserBuses(uid)` (`bridge/src/config.ts`). The bug where only the first
  of several buses counted (W5) was fixed in slice B. The server's mirror is `getOwnedBuses`
  (server-monitor.ts), which also gates `/monitor` page access (`hasMonitorPageAccess`).
- Commands: one document per command in `monitor-live/commands/pending`. The rules allow
  clients only the six fader/mute types. The bridge drops any command older than 10 s, so
  **commands cannot be queued for a bridge that is off.** Acks go to `monitor-live/commands/acks`.
  The bridge sends one OSC write, then reads the value back about 75 ms later.
- Saved mixes: `monitor-live/snapshots/buses/{bus}/items/{id}` (`src/lib/monitor/saved-mixes.ts`).
  They belong to a **bus**, not a person (W7). Recall (`recallMix`, `src/lib/monitor/mixes-server.ts`)
  matches channels by scribble-strip name, clamps to ceilings (`src/lib/monitor/limits.ts`), and
  ramps in waves (`planRecall`, `recallWaves`). It refuses to recall onto a different bus.
- End-of-service snapshot: the hourly cron `src/app/api/cron/service-mix-snapshot/route.ts` builds
  `auto-<date>-<setlistId>` per owned bus from the `monitor-live/state` mirror
  (`src/lib/monitor/service-snapshot.ts`, service end = start + 2 h). The bridge's own
  `bridge/src/auto-snapshots.ts` does the same when it is still running.
- Service times: `resolveServiceStartMs` / `timedServices` (`src/lib/monitor/service-start.ts`),
  fed by `loadServiceSchedule` (today.json).
- Pre-service check: `src/app/api/cron/bridge-watch/` runs every 15 minutes and speaks only 20 to
  40 minutes before a CRC service (`service-window.ts`). The studio PC is switched on by Michael
  about 45 minutes before a service and switched **off** after it, so the bridge is normally off
  all week.
- The bridge writes no names or colours and reads no colours (it publishes `color: 0`). It has
  read functions for names (`queryChannelName`, `queryBusName` in `bridge/src/x32-client.ts`) but
  no write functions for them, and nothing for scenes.
- Tenant gate: `mixerOn(orgId)` and `MIXER_ORG_ID` (`src/lib/org/mixer.ts`).

---

## 3. Design

### 3.1 Principle: the server publishes what the desk should look like, and the bridge catches up

Because the bridge is off most of the week and commands expire after 10 s, nothing here goes
through `commands/pending`. Instead:

1. The **server** derives, from final plans, a single document saying what the desk should look
   like for the next service: the **desk plan**.
2. The **bridge**, whenever it holds the lease and the console answers, compares the desk with the
   desk plan, writes the differences, reads every value back, and publishes the result as the
   **desk sync** document.

This is idempotent, so retrying is just running it again: no queue to lose, nothing to replay
in the wrong order. A bridge that boots 45 minutes before the service converges in seconds.
Grants (who controls which mix) stay in `config/monitor.busAssignments`, because that is where the
bridge and server already enforce them.

### 3.2 Data model changes

**`BusAssignment` (src/types/monitor.ts, mirrored in bridge/src/types.ts).** Optional fields
only, so old readers keep working:

```ts
export interface BusAssignment {
    userId: string
    userName: string
    source?: "stage-map" | "manual"   // absent = manual (today's entries)
    setlistId?: string                // stage-map only
    planRevision?: number
    positionId?: string               // position item id in the plan
    startsAt?: number                 // epoch ms; grant not valid before
    expiresAt?: number                // epoch ms; grant not valid after
}
```

A shared pure helper, `activeOccupants(slot, now)`, lives in `src/lib/monitor/bus-index.ts` and is
copied into `bridge/src/config.ts`. It returns the occupants whose window covers `now` (an entry
with no window is always active). `getOwnedBuses` (server), `getUserBuses` (bridge),
`hasMonitorPageAccess` and `ownedBuses` (service-snapshot.ts) all go through it. The bridge
enforces expiry itself, so if the cleanup job misses, nobody keeps a wedge they no longer stand at.

**`StageRoom` / `PatchInput` / `StageLayout` (src/types/stage.ts).** Optional fields:

```ts
interface PatchInput { /* ... */ consoleName?: string; wedgeSafe?: boolean }  // fixed label; false = never in a usual-mix load
interface StageLayout { /* ... */ consoleScene?: { slot: number; name: string } }
interface StageRoom   { /* ... */ consoleScene?: { slot: number; name: string } }   // fallback when a layout has none
```

The three sanctuary layouts share one house patch, so one room-level scene is likely enough. A
layout field is kept for a layout that ever needs its own.

**New CRC-only documents** (rules: `allow write: if false`, server or bridge through Admin):

| Path | Writer | Holds | Read |
|---|---|---|---|
| `monitor-live/desk-plan` | server | `generation`, `setlistId`, `planRevision`, `serviceStartMs`, `freezeAtMs` (= service start), `channels: [{ch, name, color}]`, `buses: [{bus, name, color}]`, `loads: [{loadId, bus, uid, targets: [{ch, level, on}], notBefore, notAfter}]` | `mixerReader()` |
| `monitor-live/desk-sync` | bridge | `generation` reached, `at`, `phase: 'idle'\|'writing'\|'confirmed'\|'differences'\|'frozen'`, `items: [{target, want, got, status: 'ok'\|'mismatch'\|'unconfirmed'}]`, `loads: [{loadId, status: 'applied'\|'skipped-touched'\|'skipped-late'\|'failed', clamped: n}]`, `bridgeVersion` | `mixerReader()` |
| `monitor-live/usual/people/{uid}` | server | the usual mix (below) | own uid, or `mixerPrivileged()` |
| `monitor-live/scene-recalls/items/{id}` | server and bridge | who, when, slot, name, `duringService`, before/after mains reading, ack | `mixerPrivileged()` |

### 3.3 Plan final, then bus assignment

A new pure module, `src/lib/monitor/wedge-grants.ts`:

```ts
deriveWedgeGrants(room, plan /* uses plan.finalSnapshot */, window): Map<bus, BusAssignment[]>
```

- It walks `monitorList(room, finalSnapshot)`. For each wedge row whose output has `bus` in
  1 to 5, each position there whose person has a `userId` becomes one occupant with
  `source: 'stage-map'`, `setlistId`, `planRevision`, `positionId`, `startsAt`, `expiresAt`.
- Two people at one wedge share the mix (co-owners already work). One person at two wedges holds
  both (W5 is fixed).
- A person with no `userId` gets no grant. The result lists them, and the plan's sound view says
  "Sarah has not signed in yet; Drew controls mix 4".
- Window: `startsAt` = the later of finalize time and 06:00 local on the service day, and
  `expiresAt` = service start + 2 h (`SERVICE_END_OFFSET_MS`) + 1 h. Service start comes from
  `resolveServiceStartMs` using the setlist's `eventDate` (and `startsAt` when the setlist has
  one). Open question 1 covers the opening time.

A server writer, `src/lib/monitor/wedge-grants-server.ts`, has one function,
`reconcileWedgeGrants(db, now)`:

1. Only for `MIXER_ORG_ID` with `mixerOn`, and only for plans whose room has `consoleLinked: true`.
   Any other tenant or room is a no-op by construction.
2. Load the final plans (`status == 'final'` **or** with a `finalSnapshot`) for services whose
   window has not yet ended.
3. In a transaction on `config/monitor`, rebuild **only** the `source: 'stage-map'` entries from
   scratch and drop the expired ones. Manual entries are left alone, except as described next.
4. Retiring hand assignment (this follows from the owner's decision, so it is logged rather than
   asked): when a stage-map grant lands on a bus, any manual entry on that bus for a different
   person is removed. A manual entry written by Drew's override (below) always carries an
   `expiresAt` for the current service.

It is called:
- from `finalizeAndNotify` straight after `finalizePlan` succeeds (wrapped so a failure here never
  fails the finalize; it is reported in the result as `wedges: {...}`);
- by a new cron, `src/app/api/cron/wedge-sync/route.ts`, every 15 minutes (`vercel.json`). This is
  the self-heal: it opens windows on time, closes expired ones, and repairs a missed call from
  finalize.

**Drew's override.** `assign_monitor_bus` and `BusAssignmentPanel` stay for the engineer and admins
only. They now write `source: 'manual'` with `expiresAt` = the end of the current or next service.
The panel shows stage-map entries read-only, with "from the map: wedge 3".

**Musician screen.** With exactly one active grant, `/monitor` opens on that mix, headed
"Daniel · wedge 3 · mix 3". With two, `BusSwitcher` labels each one by position.

### 3.4 Usual mix: storage, recall and saving

**Shape** (`src/lib/monitor/usual-mix.ts`, pure):

```ts
interface UsualMix {
    uid: string
    meDb: number                          // the person's own inputs, absolute dB
    others: Record<SourceKey, { offsetDb: number; on: boolean }>   // relative to meDb
    updatedAt: number
    updatedFrom: { setlistId: string; bus: number }
    history: Array<Omit<UsualMix, "history" | "uid">>   // last 5, for "undo last week"
}
type SourceKey = `person:${string}` | `input:${string}`   // person = uid (else contactId); input = house PatchInput.id
```

- **Keyed by who and what, never by channel number or scribble name.** An input used by a filled
  position becomes `person:<id>`, so David's level in Daniel's wedge follows David wherever he
  stands. Inputs used only by gear or fixed mics become `input:<patchInputId>`. Because the three
  sanctuary layouts share one house patch, input ids are stable from week to week. This removes
  the name-matching fragility (W8) once the app starts renaming strips.
- "Me" means the inputs on the person's own position this week (`PositionItem.inputIds`).
- The bus master is not part of a usual mix. It stays at the wedge's house level.

**Turning it into console targets** (`resolveUsualMix(mix, room, finalSnapshot, wedgeBus, ceilings)`):
for each house input with a channel, find its key (person first, then input) and set the target
send to `meDb + offsetDb`, converted to a fader position and clamped to `ceilingFor(..., 'send', bus, ch)`.
Sources this week that the mix has never seen start **off**, and the report says "3 inputs new
this week are off in your wedge". Inputs marked `wedgeSafe: false` always start off. Sources in
the mix but absent this week are skipped and kept for next time.

**When it loads.** On every grant reconcile, the server writes one `loads[]` entry per granted
person into the desk plan, with `loadId = <setlistId>:<rev>:<bus>:<uid>`,
`notBefore = startsAt`, and `notAfter = service start`. The bridge applies a load once, and only if:
- now is inside `[notBefore, notAfter]`; and
- nobody has moved a send on that bus since `notBefore`. The bridge already tracks the last command
  per target. If someone has, the result is `skipped-touched`, because a musician who already set
  their own wedge wins.

A person with no usual mix yet gets nothing loaded (the wedge keeps what it had), and their iPad
offers "Save this as my usual mix" after soundcheck. A wedge shared by two people loads nothing
automatically, because it cannot satisfy two usual mixes.

**Load mechanics (bridge).** This follows the shape of the existing recall: read the bus fresh
from the desk, pull down every send that must drop, set mutes, then ramp the rest up over about
one second (5 steps, 150 ms apart, as `RECALL_STEPS` does). Every target is clamped again by
`bridge/src/ceilings.ts`. Then read back. If the read-back cannot be confirmed for more than a
few sends, the result is `failed` and the bridge leaves those sends where it found them. It does
not keep retrying into a wedge someone may be listening to.

**On-demand load.** After `notAfter`, or when skipped, the iPad shows "Load my usual mix". This
goes through the existing `recallMix` path (`/api/monitor/mixes/recall`) with a new
`source: 'usual'` that resolves targets as above instead of reading a bus snapshot. It runs under
the musician's own uid, so ownership and ceilings are checked again for every step. It is
available until the grant expires, including during the service, because it is the musician's
own action on their own wedge. That is no different from moving a fader.

**Saving.** The hourly `service-mix-snapshot` cron already builds the end-of-service snapshot
per bus. It is extended so that, for each bus with exactly one stage-map occupant for that
`setlistId`, it converts the snapshot to relative form (`toUsualMix`), **merges** it into that
person's usual mix (keys absent this week are kept), and pushes the previous version onto
`history`. Sends listed in `unconfirmed` (W9) are skipped, never saved as zero. Shared wedges
are not saved. Open question 2 asks whether this should be automatic.

MCP: `get_usual_mix` (own, or any for the privileged) and `undo_usual_mix` (restores
`history[0]`, with a two-call confirm through `src/lib/mcp/confirm-token.ts`).

### 3.5 Console write and read-back

**What the desk plan contains** (`src/lib/monitor/desk-plan.ts`, pure
`deriveDeskPlan(room, finalSnapshot, grants, usualMixes, ceilings)`):
- **Channel names** for inputs in use this week. The name is `PatchInput.consoleName` when set,
  otherwise the person's first name plus a short instrument word from `canonicalInstrument`
  (`people.ts`), cut to 12 characters ("Daniel Gtr"). Inputs not in use this week are left as
  they are on the desk. Open question 3 covers the naming.
- **Channel colours** and **wedge bus names and colours**. Each wedge mix gets one colour, and
  that person's channels share it. Everything else in use is white. Buses not on the map are
  left alone.
- **Usual-mix loads** (3.4).
- Never: preamps, phantom, routing, EQ, dynamics, mains, matrices (Main L/R, MP Room, Oneg,
  Library, ALS), mute groups, or bus masters.

**Bridge reconciler** (`bridge/src/desk-sync.ts`, new):
- It runs when the desk plan changes (live listener, like `ConfigManager.startWatching`), on
  every `reconnected` event, and once after start-up when the first full sync finishes. It runs
  only while this bridge holds `bridgeLease` and `socketAlive` is true.
- **Freeze:** when `now >= freezeAtMs` (service start) and the service has not ended, it writes
  nothing and publishes `phase: 'frozen'` with a read-only diff. Grants still work: they are not
  desk writes.
- For each target: read it, skip it if it already matches (with a tolerance, since the desk
  rounds floats), write it, and read it back. At most 12 in flight, the same pooling as
  `runPooled` in `x32-client.ts`. One bounded retry on mismatch, then report `mismatch` with both
  values.
- New `X32Client` methods: `setChannelName`, `setChannelColor`, `setBusName`, `setBusColor`,
  `queryChannelColor`, `queryBusColor` (`/ch/NN/config/name|color`, `/bus/NN/config/name|color`).
  The colour addresses and the 0 to 15 index range must be checked on the real desk first.
- It publishes `monitor-live/desk-sync` at each phase change and when it finishes. It also feeds
  channel colours into `monitor-live/state` (today they are always `0`).
- After a write pass the bridge re-reads names into the state mirror, so recall name-matching and
  the iPad strip labels agree with the desk.

**When the bridge or the console is off: honest status, no alerts during the service.**
- The desk plan simply waits. The app compares `desk-plan.generation` with
  `desk-sync.generation` and `desk-sync.at` with the bridge heartbeat:
  - same generation, `confirmed` → "On the desk, checked 9:42";
  - older generation, bridge not seen recently → "Waiting for the studio PC. The new plan goes
    onto the desk when it is switched on";
  - bridge up, desk not answering (`socketAlive` false) → "Studio PC is on, console not
    answering";
  - `differences` → a short list: "ch 7 shows 'Gtr 2', plan says 'Sarah Vox'";
  - `frozen` → "Service under way; the desk is left as it is" plus any differences, quietly.
- The status shows on Drew's engineer page (`EngineerConsole.tsx`), on the plan's sound view, and
  in `get_bridge_health` / a new `get_desk_sync` MCP read.
- **Pre-service check:** `bridge-watch` (`evaluate.ts`) gains a line in its existing 20 to 40
  minute window: if the desk plan is not confirmed, the existing alert to Drew and Michael says
  so. It never fires after the service start.

### 3.6 Scene recall: one confirmed tap by Drew

- Where: a "Recall scene" button on `/monitor/engineer`, shown only to `mixerPrivileged()` users,
  and only when the plan's layout (or room) has `consoleScene`. There is **no MCP tool** that
  recalls a scene. MCP gets a read only (`get_console_scene`).
- Tap → a confirm sheet naming the scene ("Recall 'Sanctuary' (slot 12)? This resets every
  channel and every wedge to the saved scene"). **During a service** (from start to start + 2 h)
  the sheet adds a warning and a second confirm. It never refuses. Open question 4 covers the
  wording.
- Server route `src/app/api/monitor/scene/recall/route.ts`: checks the role, logs to
  `monitor-live/scene-recalls`, and writes a `recall_scene` command `{slot, expectName}` through
  the Admin SDK. Clients cannot forge it: the rules' type whitelist for `commands/pending` stays
  unchanged, so only the server can create this type.
- Bridge (`firestore-transport.ts` plus `x32-client.ts`): it refuses slot 0, and refuses unless
  `/-show/showfile/scene/NNN/hasdata` is 1 and the slot's name equals `expectName`. It reads the
  mains (LR fader and mute) before and after, sends `/-action/goscene`, treats its own cache as
  invalid, and runs a full re-read. It acks with before and after readings. It then re-runs the
  desk-sync write pass **only if** the service has not started. After the start it reports what
  differs. Wedges are not re-loaded automatically after a recall; each musician gets "Load my
  usual mix".
- Before this ships, on the real desk: the index base of `goscene` (does 12 load slot 012?),
  whether `confirm_sceneload` holds an OSC recall, and what the recall does to the Dante card feed.

### 3.7 Safety limits

1. Ceilings (`config/monitor.ceilings`) clamp every send in every load. They are applied twice,
   by the server when resolving and by the bridge when writing.
2. Loads mute and pull down first, then ramp up. They never touch bus masters, mains or
   matrices.
3. `wedgeSafe: false` inputs (open lectern, ark and choir mics) never come up in a load.
4. Loads only happen before service start, only once per load id, and only if nobody has touched
   the bus.
5. Desk writes freeze at service start.
6. A scene recall is never automatic, never from Claude, never to slot 0, and never without a name
   match.
7. Grants expire in the bridge itself.
8. All of it is CRC-only and only for `consoleLinked` rooms, checked on the server
   (`MIXER_ORG_ID`, `mixerOn`) and by the rules (`bridgeOrg()`).

---

## 4. Failure cases and how each heals

| Case | What happens | How it heals |
|---|---|---|
| Plan finalized while the studio PC is off (the normal case) | Grants written at once. The desk plan waits. Status: "Waiting for the studio PC" | Bridge boots, reconciles in seconds, publishes `confirmed` |
| Finalize succeeds but the grant write fails | Finalize result says `wedges: failed` | The 15-minute `wedge-sync` cron rebuilds grants |
| Cron down, grants never removed | Old grants still in the doc | The bridge and the server ignore anything past `expiresAt` |
| Console off when the bridge starts | `socketAlive` false; status "console not answering" | Start-up retry (bridge 10.0.9, W3) connects later; `reconnected` triggers the reconcile |
| Bridge crashes halfway through a write pass | Some names written, `desk-sync` stuck at `writing` | The restart watchdog brings it back, and the reconcile is idempotent so it finishes. The app treats `writing` older than 2 minutes as "interrupted" |
| Bridge crashes halfway through a load | Some sends ramped, load not marked applied | On restart, the bus now shows recent bridge writes. The bridge does not count its own load writes as "touched", re-reads and resumes from fresh values. A load is marked `applied` only after read-back |
| Write lost on UDP | Read-back differs | One retry, then `mismatch` listed for Drew |
| Command listener stalled | Canary (W4) detects it, rebuilds the listener | Desk sync does not use the command stream; it is unaffected |
| Person has no account | No grant; plan says Drew controls that mix | They sign in once; the next reconcile picks up their `userId` |
| Plan edited after final (goes to draft) | Grants and desk plan stay on `finalSnapshot` | Next finalize updates both |
| Re-finalized after soundcheck or during the service | Grants move at once. Desk writes frozen if the service has started. Loads are past `notAfter` | Musician taps "Load my usual mix" if they want it |
| Friday and Saturday plans both final | Windows do not overlap (06:00 on each service day) | — |
| Drew renames a strip on the desk before the service | The next reconcile puts the plan's name back | Drew sets `consoleName` on the house input to make it stick |
| Drew renames during the service | Frozen: reported only | — |
| Unread sends at service end (W9) | Skipped when saving the usual mix | — |
| Two bridges running | Only the lease holder reconciles (`bridgeLease`) | Existing lease handover |
| Scene recall clears the wedges | Expected; logged | Each musician gets "Load my usual mix" |
| Console scene slot moved or renamed | Name mismatch: the recall is refused with a reason | Drew updates `consoleScene` |
| Brothers Lazaroff finalizes a plan | Nothing touches `config/monitor` | — |

---

## 5. Out of scope

- The always-on machine. A spare laptop running the bridge headless is a separate project. This
  design works with the studio PC being on only around services. With an always-on bridge, a
  final plan would land on the desk minutes after it is marked final, and the status could be
  checked the day before. Nothing here needs changing for that.
- Per-device bridge identity, the Realtime Database move, meters and the soundcheck checklist,
  no-signal alerts, auto-muting unused inputs, talkback, Dante awareness, recording.
- Writing preamps, routing, EQ, mains or matrices; writing or generating scene files; snippets.
- More than five wedge buses. If a layout needs a sixth, lifting `MONITOR_BUS_MAX` is its own
  change.
- Any musician-facing message during a service beyond what exists today.
- Claude recalling scenes, or changing someone else's usual mix.

---

## 6. Build slices

Four PRs, sized by area. A and B can run in parallel (different trees). C follows A. D follows B
and the desk tests.

**A — grants, usual mixes and the desk plan (server).**
Files: `src/types/monitor.ts` and `bridge/src/types.ts` (fields only, kept in sync with
`check:types`), `src/types/stage.ts` (`consoleName`, `wedgeSafe`, `consoleScene`),
`src/lib/stage/schema.ts`, `src/lib/monitor/bus-index.ts` (`activeOccupants`), new
`src/lib/monitor/wedge-grants.ts`, `wedge-grants-server.ts`, `usual-mix.ts`, `desk-plan.ts`,
`src/lib/mcp/server-monitor.ts` (`getOwnedBuses`, `hasMonitorPageAccess`, add/remove write
`source`/`expiresAt`), `src/lib/monitor/service-snapshot.ts` and the `service-mix-snapshot`
route (usual-mix save), `src/lib/stage/finalize.ts` (call reconcile, report `wedges`), new
`src/app/api/cron/wedge-sync/route.ts`, `vercel.json`, `firestore.rules` (new docs),
`src/lib/mcp/tools/monitor-observability.ts` (show source and expiry; manual entries get expiry),
new MCP reads `get_usual_mix`, `get_desk_sync`, plus `undo_usual_mix`, and an agent-guide note.
Tests: unit tests for `deriveWedgeGrants` (shared wedge, two wedges, no uid, non-wedge output,
bus out of range), `activeOccupants`, `toUsualMix`, merge, `resolveUsualMix` (clamp, new source
off, `wedgeSafe`, person key wins over input key), and `deriveDeskPlan` (12-character names,
colour per wedge). Emulator tests: rules for the new docs, plus a Brothers Lazaroff finalize
writes nothing to `config/monitor`. A finalize test asserts that a grant failure does not fail
the finalize.

**B — bridge desk sync and expiry.**
Files: new `bridge/src/desk-sync.ts`; `bridge/src/x32-client.ts` (name and colour set/query);
`bridge/src/config.ts` (`activeOccupants` in `getUserBuses`; watch `monitor-live/desk-plan`);
`bridge/src/firestore-transport.ts` (publish `desk-sync`; mark a bus touched by command;
publish channel colours); `bridge/src/index.ts` (run on reconnect and after the first sync).
Tests with `x32-mock-server.ts`: converges from a mismatched desk; idempotent second run writes
nothing; frozen after the start time; mismatch after retry; load ramps in order and clamps; load
skipped when the bus was touched; load resumes after restart; expired grant refused. Ships as a
bridge release through the existing updater, after the colour-address check on the desk.

**C — screens and pre-service check (web).** After A.
Files: `src/app/(main)/monitor/MonitorClient.tsx` and `BusSwitcher.tsx` (open on your wedge,
position labels, "Load my usual mix", "Save this as my usual mix"); `/api/monitor/mixes/recall`
and `recallMix` (`source: 'usual'`); `EngineerConsole.tsx` and `BusAssignmentPanel.tsx`
(read-only map entries, override with expiry, desk-sync status panel); the plan page sound view
(status line, "has not signed in" notes); `src/app/api/cron/bridge-watch/evaluate.ts` (desk-plan
line in the pre-service alert). Tests: component tests by role and test id (one deliberate
wording test for the engineer status panel), plus a unit test for the evaluate line inside and
outside the window.

**D — scene recall.** After B, and after the desk tests in 3.6.
Files: `src/types/stage.ts` (already added in A), new `src/app/api/monitor/scene/recall/route.ts`,
the engineer page button and confirm sheet, `bridge/src/firestore-transport.ts`
(`recall_scene`, server-only), `bridge/src/x32-client.ts` (`hasdata`, slot name, `goscene`,
mains read), a `get_console_scene` MCP read, and the `scene-recalls` rules. Tests: the bridge
refuses slot 0, a name mismatch and `hasdata` 0; it reads the mains before and after; it
re-syncs only before the service start. Route tests cover role checks and the extra confirm
during a service. An emulator test confirms that clients cannot create `recall_scene`.

Prerequisite (not a PR): the answer to the open item in `STATE.md` on which wedge each mix feeds
(mix 1 "David" has nobody on it, David is on mix 2, Daniel is on mix 5 "Horn"). The house
patch's wedge outputs need correct `bus` numbers before grants mean anything.

---

## 7. Open questions for Daniel

**Decided 2026-12-06:** Daniel chose the recommended answer to all four. They are settled; build
to them as written below.

1. **When does control of a wedge start?** Recommended: from 06:00 on the service day (or from
   when the plan is marked final, if that is later) until an hour after the service ends. A
   midweek rehearsal would then need Drew's one-service override.
2. **Should the usual mix update itself after each service?** Recommended: yes. It is saved
   automatically from what each person ended the service with, the app keeps the last five, and
   "undo last week" is one tap. The alternative is to save only when the musician taps "Save as
   my usual".
3. **What the console shows.** Recommended: strips named first name plus instrument ("Daniel
   Gtr", 12 characters at most); each wedge mix named after its person ("Daniel"); one colour per
   wedge, shared by that person's channels; everything else white. Drew can fix a name for good
   on the house patch.
4. **Wording of the extra warning for a scene recall during a service.** Recommended: "A service
   is under way. Recalling this scene resets every channel and every wedge, and can change what
   the room hears. Recall anyway?", with the buttons "Recall now" and "Cancel".
