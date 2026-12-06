# Stage maps: monitors, the bridge and the console

Date: 2026-12-06. Code reading (against `origin/master`) plus web research. No code was changed.

## How to read this file

Every claim carries one of four marks:

- **[C]** from the code on `origin/master` (file named). Read directly in this session.
- **[S]** sourced: stated by a page fetched or returned in search during this research. The URL follows. Many pages were read as search summaries, not in full; where that matters the claim says so.
- **[K]** domain knowledge not re-verified against a page in this session (mostly recollection of the Maillot X32 OSC document). Check on the real desk before it becomes a rule.
- **[I]** inference: my own reasoning or recommendation.

Companion files in this folder: `research-practices.md` section 4 already lists the X32 OSC addresses for names, colours, icons, preamps and routing; this file does not repeat that table.

Owner decisions this file designs against:

- (a) Placing a person at a spot whose wedge is on mix N gives them control of mix N for that service, expiring afterwards. Nobody assigns buses by hand.
- (b) Each person has one remembered "usual mix", loaded onto whichever wedge they are at before soundcheck.
- (c) Each layout is tied to a full console scene that the app recalls.
- (d) Recordings start and stop automatically (covered elsewhere).

---

## Summary of recommendations

1. **Assignment** [I]: keep `config/monitor.busAssignments` as the thing the bridge enforces, but stop people writing it. A server job derives it from the service's stage map and stamps each entry with `source`, `serviceId` and `expiresAt`; the bridge refuses expired entries itself. Fix the bridge's first-bus-only ownership check first (weak point W5).
2. **Usual mix** [I]: store one per person, keyed by source identity from the stage map (role or person, not channel number, not scribble name), with levels in dB relative to the person's own "me" level. Apply it muted-then-ramped, clamped to the wedge's limit, and only inside a pre-soundcheck window.
3. **Scenes** [I]: do not recall a full scene automatically. Split "the layout sets up the desk" into two tiers: an automatic, narrow, read-back-verified OSC write set (names, colours, monitor sends, bus names) that the app owns, and a full scene recall that is one confirmed tap by the engineer, refused while a service is live, with mains and preamps protected by channel and parameter safes on the desk.
4. **Bridge honesty** [I]: publish "when did the desk last answer" separately from "when did I last write to Firestore", and make every consumer gate on the former. Publish socket loss immediately, not on the next 60-second heartbeat. Add an end-to-end canary command.
5. **Where it runs** [I]: move the bridge core to a headless Node service on a small always-on box wired to the console network (a Raspberry Pi or a fanless mini PC), keep Firestore as the store of record, and keep the Electron app only as an optional second bridge behind the existing lease. Replace the downloadable service-account key with a per-device identity.

---

# Part 1. How it works today (code)

## 1.1 Data paths

**[C]** (`bridge/src/firestore-transport.ts`, `bridge/src/index.ts`, `src/lib/mcp/server-monitor.ts`, `firestore.rules`)

| Document | Writer | Holds |
|---|---|---|
| `config/monitor` | admins and the sound engineer (client, rules `mixerPrivileged`), the server, the bridge | `x32Address`, `x32Port`, `monitorBuses`, `busAssignments`, `ceilings`, `defaultChannels`, `bridge` (heartbeat), `bridgeLease`, `bridgeStandby`, `bridgeControl` |
| `monitor-live/state` | bridge only | full snapshot: 32 channel names, each monitor bus with master, mute and 32 sends, 6 matrices, `unconfirmed`, `stateSeq`, `updatedAt`, `bridgeVersion` |
| `monitor-live/commands/pending/{id}` | iPads (rules), server (MCP, recall) | one command per document; bridge consumes and deletes |
| `monitor-live/commands/acks/{id}` | bridge | `applied` / `rejected` / `timeout`, readable only by the issuing uid |
| `monitor-live/snapshots/buses/{bus}/items/{id}` | bridge (auto), server (named) | saved mixes |
| `monitor-live/selftest` | bridge | diagnostics every 10 minutes and on demand |

The bridge speaks OSC over one UDP socket to the desk on port 10023. iPads never talk to the bridge directly; Firestore is the message bus in both directions.

## 1.2 Assignment

- **[C]** `busAssignments` is a map from bus number (as a string) to one `{userId, userName}` or an array of them. Co-owners are allowed. (`src/types/monitor.ts`)
- **[C]** It is written by hand: the engineer's Configure panel (`BusAssignmentPanel`, a direct client write permitted by `mixerPrivileged()` in `firestore.rules`) or the MCP tools `assign_monitor_bus` / `unassign_monitor_bus` (`src/lib/mcp/tools/monitor-observability.ts`).
- **[C]** Bus numbers are hard-limited to 1 to 5 in the server (`MONITOR_BUS_MIN`/`MAX` in `server-monitor.ts`, and `resolveBus` in `src/lib/monitor/mixes-server.ts`).
- **[C]** An entry has no expiry, no service or date, and no record of why it exists.
- **[C]** A person can only be assigned once they have an account (a uid). `docs/guides/drew-sound.md`: "A new musician has to sign in to centralreform.live once before they show up in the list."
- **[C]** Enforcement is in the bridge, not the rules. `firestore.rules` checks only role (`mixerOperator`), self-attribution and command shape. `FirestoreTransport.isCommandAuthorized` allows a bus command when the sender is an admin or sound engineer (cached 30 s from `users/{uid}`) or when `ConfigManager.getUserBus(uid) === busIndex`.
- **[C]** The bridge holds `config/monitor` through a live listener (`ConfigManager.startWatching`), so a change to `busAssignments` takes effect within a listener round trip, with no restart.
- **[C]** Having at least one assigned bus is also what grants access to the `/monitor` page (`hasMonitorPageAccess`).

## 1.3 Saved mixes

- **[C]** A saved mix is one bus's sends and master at one moment: `{busIndex, kind: "auto"|"named", name?, serviceType?, ownerUid?, createdAt, sends: [{channelIndex, channelName, level, on}], master}` (`src/lib/monitor/saved-mixes.ts`).
- **[C]** Auto: the bridge writes one per owned bus at service end (start time from the public `today.json` plus two hours) or at 23:00 when there is no timed service; the last 10 per bus are kept; no owner is recorded (`bridge/src/auto-snapshots.ts`).
- **[C]** Named: the musician's own, up to 20 per bus per person, never visible to anyone else, including the engineer.
- **[C]** Recall (`recallMix` in `mixes-server.ts`, used by both `/api/monitor/mixes/recall` and the MCP `recall_mix`):
  - only onto the same bus it was saved from (`saved.busIndex !== bus` is refused);
  - each saved channel is matched to the desk by scribble-strip **name** first, then by index when a name is blank; a saved name found on no channel is reported as unmatched, never guessed; duplicates are resolved by index or skipped;
  - every target is clamped to the engineer's ceiling;
  - the move is ramped: 5 steps, 150 ms apart, sends that must come down move before sends that open;
  - it is implemented as waves of ordinary command documents written under the caller's uid, so the bridge's ownership and ceiling checks apply again to every step.
- **[C]** Double-tap on a fader returns it to the person's last saved level, else −6 dB, never above the limit (`drew-sound.md`, `homeLevelsFrom`).
- **[C]** Ceilings (`config/monitor.ceilings`): default, per bus and per channel caps on send level and bus master; bridge default 0.70 fader position when absent; over-cap commands are clamped, not refused, and the ack says so (`bridge/src/ceilings.ts`). They do not apply to Mixing Station or the desk surface.

## 1.4 Command flow

**[C]** End to end for one fader move:

1. iPad throttles mid-drag writes to one per 100 ms and always sends the release value (`src/lib/monitor/fader-throttle.ts`), creating a document in `commands/pending`.
2. Bridge `onSnapshot` on that collection, ordered by `createdAt`, queues additions and drains them in 20 ms batches.
3. Per command: idempotency by document id; authorisation; drop if older than 10 s by server create time; drop if it sat in an offline queue more than 30 s; drop if a newer command for the same target already ran; shape and range checks; clamp to ceiling.
4. One OSC SET datagram to the desk. No retry: a command gets exactly one shot.
5. 75 ms later a GET for the same address (the X32 does not echo a client's own write back to it). The reply updates the cache and resolves the ack as `applied` with the confirmed value; no reply within 1.5 s writes a `timeout` ack.
6. Any cache change schedules one full-document `set()` of `monitor-live/state`, at most 10 per second.
7. iPad's listener on `monitor-live/state` moves the on-screen fader.

MCP writes take the same path (`enqueueCommand`).

**[I]** Every fader tick costs a document create, a delete, an ack write and a full state write, and crosses Firestore twice. That is the latency floor of the current design (see section 2.5).

## 1.5 Liveness and state sync

**[C]**

- Desk side (`bridge/src/x32-client.ts`): `/xremote` every 8 s; `/xinfo` every 8 s as a keepalive; 20 s without any inbound datagram marks the socket disconnected and starts a reconnect loop (2 s doubling to 60 s) against the same IP address.
- State side (`firestore-transport.ts`): every 10 s the cached snapshot is re-written to Firestore; every 30 s, if the socket is marked connected, the whole state is re-read from the desk (at most 12 queries in flight, 3 attempts each, 2 s timeout). A value that could not be read is published as 0/false and listed in `unconfirmed`.
- Health side (`index.ts`): every 60 s the bridge writes `config/monitor.bridge` with `lastSeen`, `x32Connected` (socket alive and last successful state write under 30 s old), raw `socketAlive`, and diagnostics (`lastOscRxAt`, `stateAgeMs`, `queueDepth`, `unconfirmedCount`, last error).
- Consumers call state stale when `monitor-live/state.updatedAt` is older than 90 s (`src/lib/monitor/state-freshness.ts`, mirrored in `server-monitor.ts`).
- Single-writer lease in `config/monitor.bridgeLease` (20 s TTL, renewed every 6 s); a second bridge stands by and rejects commands with `bridge-standby`.
- Remote levers: `config/monitor.bridgeControl` with `resync`, `reconnect`, `restart`, `selftest`; a remote log ring buffer; a Windows scheduled-task watchdog that restarts a dead process each minute; a push alert about 30 minutes before a service if the bridge is not running (`drew-sound.md`).
- Install and identity (`bridge/src/main.ts`, `config.ts`): Electron tray app, NSIS installer, `electron-updater` from GitHub releases with installs deferred to idle; credentials are a Firebase **service-account key file** fetched once with a setup code from `/api/bridge/setup-code` and stored in the user-data folder; start at login.

## 1.6 Weak points

Ordered by how directly they produce the pains described.

**W1. State looks fresh while frozen.** [C] The 10-second heartbeat re-writes the cached snapshot and stamps a new `updatedAt` whether or not the desk has answered anything. When the socket is marked disconnected the 30-second re-read is skipped but the 10-second re-write continues. So `updatedAt` never ages, and the 90-second staleness test on the iPad and in the MCP can never fire while the bridge process is alive. The bridge's own `stateFresh` check measures "a Firestore write succeeded", not "the desk was read". The honest signals (`lastOscRxAt`, `unconfirmedCount`) exist but ride the 60-second heartbeat and only the MCP `get_bridge_health` tool reads `lastOscRxAt`.

**W2. Socket loss is published up to a minute late.** [C] The `disconnected` event only logs. `socketAlive` reaches Firestore on the next 60-second heartbeat, after a 20-second detection window. For up to roughly 80 seconds the iPad shows controls as live while every command goes into a dead socket and comes back as a `timeout` ack 1.5 s later. `processCommand` does not check `x32.isConnected()` before sending.

**W3. A desk that is off when the bridge starts is never retried.** [C] `/xremote`, the keepalive and the health check are all started inside `startXRemote()`, which is only called when the first `connect()` succeeds. If the desk is off at boot, `connect()` rejects after 5 s, `index.ts` logs "will start anyway", and nothing starts a reconnect loop: the health check that would call `attemptReconnect()` is not running. The remote `reconnect` lever can flip `connected` to true later, but it does not start `/xremote` or the health check either, so desk-side changes would then arrive only through the 30-second re-read and a later loss would go undetected. [I] Power-on order (PC before desk) makes this likely in practice; it needs a test on the real install to confirm the symptom.

**W4. The command listener has no end-to-end check.** [C] The bridge's heartbeat, lease and state writes are all *writes*. Nothing verifies that the `commands/pending` *listener* is still delivering. A stalled stream leaves every signal green and every command unanswered. `queueDepth` only counts commands already delivered. [I] This matches "looks connected while writes silently no-op".

**W5. A person on two buses can drive only one.** [C] `ConfigManager.getUserBus` returns the first bus that lists the uid; `isCommandAuthorized` compares that single number. The server side (`getOwnedBuses`) returns all of them. The app would show two buses and the bridge would reject one. This must be fixed before automatic assignment, where one person holding two mixes (a wedge and a side fill, or two positions in one service) becomes ordinary.

**W6. Reconnect never rediscovers the desk.** [C] Broadcast discovery runs once at startup. If the desk's address changes while the bridge is running, the reconnect loop retries the old address forever. Also the `reconnected` handler re-syncs with the bus list captured at startup (`monitorConfig.monitorBuses`), not the current one.

**W7. A saved mix belongs to a bus, not a person.** [C] Snapshots live under the bus number and recall is refused across buses. Auto snapshots carry no owner. If Daniel plays on mix 2 this week, his history is under mix 5 and David's "after recent services" list under mix 2 is what he sees. This is the main gap against decision (b).

**W8. Name matching depends on the scribble strip.** [C] Recall matches on the 12-character console name. [I] A layout scene that relabels channels (decision c), or an auto-labelling feature that writes "Vox Dan" one week and "Vox Sarah" the next, silently turns matches into "unmatched". The stage map can supply a stable identity instead (section 2.2).

**W9. Unread values are published as zero.** [C] A send that could not be read is written as level 0 / off and flagged in `unconfirmed`. Consumers that ignore the flag show a confident wrong number. [I] Auto snapshots taken at that moment would save the zero; `auto-snapshots.ts` should skip unconfirmed targets (not checked in this session).

**W10. Only sends, masters and names are modelled.** [C] The bridge reads no channel colours (it publishes `color: 0`), no meters, no scene state, no mute groups, no talkback, no routing. Everything in section 2.6 needs new reads. The state document is rewritten whole on every change, so adding meters to it is not an option.

**W11. Credentials and install.** [C] The bridge authenticates with a full Firebase Admin service-account key on the studio PC's disk. That key bypasses every security rule for the whole project. It is fetched with a setup code and has been orphaned by a reinstall once (comment in `main.ts`, 2026-05-21). [I] This is both the fiddly part of installation and the largest blast radius in the system.

**W12. Runs in a logged-in desktop session.** [C] The tray app starts at login (`setLoginItemSettings`) and the guide's recovery step is "check that the studio PC is on and signed in to Windows". [I] A reboot for Windows Update without auto-login leaves no bridge until a person signs in.

---

# Part 2. Web research

Limits of this research: most product pages were read as search summaries rather than in full. No page was found for myMix, the Behringer X32-Q app's lock behaviour, P16-HQ, or Allen & Heath "ME groups"; those are left out rather than guessed. No Planning Center integration that ties a scheduled person to a mix was found; that is a negative from search, not proof.

## 2.1 How other products handle assignment and per-person presets

| Product | Who decides which mix a person controls | Per-person preset | Source |
|---|---|---|---|
| PreSonus QMix-UC | The engineer, per device, in UC Surface "Device Permissions": all aux mixes, one aux mix, or "Wheel Only". Devices are identified by a nickname typed into the app. | None portable; the mix lives on the desk. | [S] https://support.presonus.com/hc/en-us/articles/210047633-StudioLive-AI-with-UC-Surface-iOS-PC-Mac-Device-Permissions , https://support.presonus.com/hc/en-us/articles/34776440666637-QMix-UC-and-how-to-add-the-device-Nickname |
| Yamaha MonitorMix | The mixer. A PIN is set on the desk; the performer enters it and can then change only the buses assigned to them. Up to 10 devices. | None. | [S] https://data.yamaha.com/files/download/other_assets/2/3236462/MonitorMix_v24_User_Guide_En_G0.pdf (summary) |
| Allen & Heath OneMix | The app is locked to a single aux mix; the older iLive listing says it can be password protected. | None. | [S] https://apps.apple.com/ua/app/dlive-onemix/id1162163684 , https://apps.apple.com/de/app/ilive-onemix/id582669313?l=en-GB |
| Allen & Heath ME-1 | Physical: the unit at your position. | 16 presets holding levels, pan, mutes and key assignments; saved to USB and loadable on any ME-1. Channel names arrive from the desk. | [S] https://www.fullcompass.com/common/files/38779-MESeriesBrochure.pdf , https://support.allen-heath.com/hc/en-gb/articles/40901208174481-ME-1-Getting-Started-Guide |
| Mixing Station | Client-side only. "Access Mode: Personal Monitoring", a `-mixTarget` launch parameter that pins the app to one bus, read-only layouts, "password on exit", and an X32 bus password that the docs say other apps "will simply ignore … as it is a custom solution". | Mix presets and channel presets with a selectable scope. | [S] https://mixingstation.app/ms-docs/print_page , https://mixingstation.app/ms-docs/xm32/bus-password (summaries) |
| Behringer P16-M | Physical: the unit is wired to Ultranet, which carries 16 channels chosen on the console's routing page. | Presets on the unit. | [S] https://www.manualslib.com/manual/2613875/Behringer-X32.html?page=6 (summary) |
| Aviom A360 | Physical. | 20 numbered presets, saved to USB; presets assume the channel mapping in force when saved. | [S] https://www.manualsdir.com/manuals/655873/aviom-a360.html?page=46 (summary) |
| KLANG | The app or :kontroller selects a mix; "Personal" mode restricts it. | Preset files stored on the person's device, never on the processor. A preset holds one mix's channel settings and **no routing or output assignment**. | [S] https://www.klang.com/manuals/config-preset/ , https://www.klang.com/manuals/app-select-user-modes/ (summaries) |
| Livemix | Physical. | Named personal mixes saved and loaded by name; MirrorMix lets one unit load its mix onto another. | [S] https://manualmachine.com/digitalaudiolabs/csduo/1506626-quick-start-guide , https://www.fullcompass.com/common/files/24412-LivemixCSDUOUserGuide.pdf |

Patterns:

- **[I]** The "zero-thought" products remove the choice from the musician: the device or session opens already on one mix, and there is nothing else to select (QMix single-aux permission, OneMix, MonitorMix).
- **[I]** The permission is held centrally (desk or engineer's software), never by the performer.
- **[I]** Where a preset is portable (KLANG, ME-1, Livemix) it belongs to the person and deliberately excludes "which output this is".
- **[S]** Every lock on an X32 is a convention of the client that honours it. The X32 accepts OSC from anything on its network, and Mixing Station's own docs say its bus password is ignored by other apps (URL above). [I] So this app's bridge-side check is as strong as any competitor's, and network separation of the console is the only real fence.
- **[I]** Nothing found drives assignment from a weekly roster. That is new, and it is the strongest part of the stage-maps idea.

### What makes assignment zero-thought here [I]

1. **The map is the only input.** A position on a layout has `wedge → mix N`. Filling the position with a person for a service creates the grant. Nobody opens a bus-assignment screen. The engineer's panel becomes a read-only view with a single override ("give me this bus", "take X off").
2. **The grant is scoped and visible.** Each `busAssignments` entry gains `{source: "stage-map", serviceId, positionId, startsAt, expiresAt}`. Hand entries keep `source: "manual"` and no expiry, so the two standing assignments in use today keep working during migration.
3. **Expiry is enforced where control is enforced.** The bridge already holds the config and is the only authority; it should ignore an entry whose `expiresAt` has passed, so a missed cleanup job cannot leave a stranger holding a wedge. A server job removes dead entries for tidiness.
4. **Window.** Grant from a fixed lead time before the service (long enough for soundcheck; suggest from the morning of, or from when the map is marked final) until service end plus a grace period. Overlapping services on one day (Friday night, Saturday morning) need per-service grants, not per-day.
5. **The iPad opens on "your wedge".** With exactly one live grant the monitor screen goes straight to that mix and shows the person's name and position ("Daniel · wedge 3 · mix 5"). With two (W5) it shows both, labelled by position.
6. **People without accounts.** A position filled by someone with no uid gets no grant; the map should say so plainly ("Sarah has not signed in; the engineer controls mix 4") rather than block the map.
7. **Conflicts.** Two people placed on one wedge share the mix (co-ownership already exists). The same person on two wedges holds both. A wedge with nobody on it has no musician grant.
8. **Change during the window.** Moving a person on the map moves the grant at once; their usual mix is not re-applied automatically after soundcheck has started (section 2.2).

## 2.2 A portable per-person mix

Prior art:

- **[S]** Aviom presets depend on the channel mapping in force when saved: channel-number presets break when the line-up changes. (Aviom URL above.)
- **[S]** KLANG keeps routing and output assignment out of the personal preset, which is what lets it load onto any mix. (KLANG URL above.)
- **[S]** PreSonus "Wheel of Me": one control raises a designated set of "me" channels together, keeping their balance. https://www.bax-shop.co.uk/downloads/products/9000-0152-5695/um_qmix-uc_en.pdf (summary)
- **[S]** Mixing Station's mix copy **mutes the target mix after copying** "as a safety measure against feedback or sudden volume spikes"; the user unmutes. https://mixingstation.app/ms-docs/print_page
- **[S]** Bitfocus Companion's X32 module ships timed fader fades over OSC, so ramping is established practice on this desk. https://github.com/bitfocus/companion-module-behringer-x32
- **[C]** This app already matches by name, clamps and ramps (section 1.3). The gaps are W7 and W8.

Recommended shape [I]:

```
people/{personId}/usualMix            (one per person; decision b)
  updatedAt, updatedFrom: {serviceId, layoutId, mixNumber}
  me:       { sourceKeys: ["person:<id>:vocal", "person:<id>:guitar"], levelDb: -3 }
  others:   [ { sourceKey, offsetDb, on } ... ]      // relative to me.levelDb
  fallback: { byRole: { "role:leader-vocal": -6, ... } }   // optional
```

- **Key by source identity, not channel number and not scribble name.** The stage map already knows what each input *is*: a person's own input (`person:<id>:<instrument>`), a role (`role:cantor-vocal`, `role:piano`), or a fixed source (`fixed:ark-mic`, `fixed:playback`). The map resolves each key to a console channel for this layout. Resolution order when applying: same person's input, then same role, then nothing. Never fall back to the old channel number.
- **Store relative, apply absolute.** Keep "me" as one absolute level in dB and every other source as an offset from it. Then "more me" is one number, and moving to a louder or quieter wedge is one trim, not thirty.
- **A per-wedge trim belongs to the wedge.** Wedges differ in sensitivity and distance. Store `trimDb` and the limit on the wedge in the layout (or on the bus ceiling that exists today), not in the person's mix. Bus EQ, the ring-out filters and any bus limiter also stay with the wedge. The personal mix is sends only.
- **The bus master is not part of the personal mix.** Apply sends, leave the master at the wedge's house level. This keeps the engineer's gain structure intact.
- **Unknown sources get a safe default, not silence and not a guess.** A source that is on this week's map but absent from the person's usual mix starts off (or at a low house default for the service leader's vocal). The apply report lists them: "3 new inputs this week are off in your wedge".
- **Sources in the usual mix but not on this week's map are skipped silently** and kept in the stored mix for next time. Saving after a service must merge, not replace, or a week without the drummer erases the drum level.
- **Vocal mics in a wedge are the feedback risk.** [K] Open condenser or lavalier mics (ark, lectern, choir) should carry a low per-channel ceiling or be excluded from wedges by default; the existing `ceilings.perChannel` supports this. [I] Mark those sources in the map as "not for wedges" and let the engineer override.
- **Applying it** (builds on the existing recall):
  1. Only inside the pre-soundcheck window and only when the map is final. After soundcheck starts, moving a person offers "load your usual mix here?" on their iPad instead of doing it.
  2. Read the bus fresh from the desk first (not from the cached document; see W1).
  3. Pull down every send that must drop, then set mutes, then ramp the rest up over about a second (the existing wave order).
  4. Clamp every target to the ceiling and add the wedge trim.
  5. Read back and report: applied, clamped, skipped, unconfirmed.
  6. If the bridge cannot confirm, leave the wedge as it was and tell the engineer. A half-applied mix is worse than last week's.
- **What "remembered" means.** One mix per person, updated at service end from what they actually had (the auto snapshot, attributed through the grant), unless the service was flagged unusual. Keep the last few as history so "undo, last week was wrong" is possible. Named mixes can stay as an optional extra but are not the mechanism for (b).
- **First time.** A person with no usual mix gets the role default for their position (a house mix per role stored on the layout), which is also what a guest with no account gets, applied by the engineer.

Wedge limits and defaults:

- **[C]** Default ceiling 0.70 fader position; the guide quotes about −2 dB for sends and master. Raising above 0 dB needs confirmation.
- **[S]** The X32 manual advises monitor sends pre-fader so front-of-house moves do not change monitors. https://www.manualslib.com/manual/2613875/Behringer-X32.html?page=27 (summary)
- **[K]** A high-ratio compressor on each monitor bus as a limiter, and ring-out EQ per wedge, are standard practice and belong in the base scene.
- **[I]** The app's ceiling is the only protection that applies to app-originated moves; it is right to keep it enforced in the bridge. It does not stop Mixing Station or the surface, and nothing can.

## 2.3 Scenes over OSC, and a safe way for a layout to set up the desk

Primary source: Patrick-Gilles Maillot, "Unofficial X32/M32 OSC Remote Protocol". The copy read in full for this section is version 0.0981 (2015): https://static.makemusic.tn/manuals/Consoles/Behringer/Behringer%20-%20X32%20OSC%20Unofficial.pdf . His site says a 2021 revision exists: https://sites.google.com/site/patrickmaillot/x32 . "PDF" below means the 2015 copy; firmware 4.x differences are unverified.

### Commands

- **[S]** `/-action/goscene`, `/-action/gosnippet`, `/-action/gocue`, each with one int. (PDF)
- **[S]** The index base is ambiguous in the document itself ("0 to 99" in one place, "numbered 1...n" in another). Scene slots are addressed `/-show/showfile/scene/[000-099]/...`. **Test on the real desk whether `goscene 5` loads slot 005 before anything depends on it.** (PDF)
- **[S]** Per slot: `/-show/showfile/scene/NNN/name`, `/notes`, `/safes` (bitmask), `/hasdata` (0/1). Snippets: `/-show/showfile/snippet/NNN/name`, `/eventtyp`, `/channels`, `/auxbuses`, `/maingrps`, `/hasdata`. (PDF)
- **[S]** `/-show/prepos/current` is the highlighted line on the Scenes page, not proof of which scene is loaded. (PDF)
- **[S]** `/load ,si scene N` and `/load ,si snippet N` reply with a status (1 = success, 0 = failed). `/save ,siss scene N name note`. `/copy`, `/delete`, `/rename` exist. Scene recall takes **no scope argument**; only channel-preset loads (`libchan`) take a scope bitmask (head amp, config, gate, compressor, EQ, sends). (PDF)
- **[S]** `/-prefs/confirm_sceneload` (OFF/ON) and `/-prefs/safe_masterlevels` (OFF/ON) exist. Whether an OSC recall is held by the confirm pop-up is unverified; the MIDI path is. (PDF; Behringer MIDI note via https://www.scribd.com/document/331856729/X32-M-EN-pdf, summary)
- **[S]** `/-action/undopt` sets an undo checkpoint; the document notes only one undo step. (PDF)
- **[S]** Scene 0 "always exists and has no safes"; loading it returns the console to a known factory state. **Never let an index bug reach scene 0.** (PDF)
- **[S]** Reading content: `/node ,s <path>` returns one text line of every value under a node, with a reply address that has no leading slash (not valid OSC; the parser must tolerate it). Scene files are the same lines in a text file with a `#2.1#` header. `/showdump` returns all show data and can overrun UDP buffers, especially over Wi-Fi. (PDF)
- **[S]** Maillot's `X32GetScene` / `X32SetScene` / `X32DeskSave` / `X32DeskRestore` read and write scene files over the network; GPL v3. https://github.com/dx9s/X32-Behringer
- **[S]** The npm package `x32-osc` can parse a scene file and diff it against the live console (`getDiff`); tested on firmware 4.06 only; no licence stated. https://app.unpkg.com/x32-osc@1.0.0/files/README.md

### What a scene recall changes

- **[S]** A scene holds everything: routing (inputs, outputs, card, AES50), preamp gain and phantom, configuration (linking, mute groups, solo, talkback, monitor), every channel's processing, sends, fader and mute, mix buses, mains, effects. https://drewbrashler.com/2016/behringer-x32-scene-safes/
- **[S]** Three protections exist (same page, and the PDF for the OSC paths):
  - **Scene safes**, stored **per scene** (`/-show/showfile/scene/NNN/safes`): Routing I/O, Output Patch, Preamp (HA), Configuration, Chan Process, Mix Buses, Effects, Talkback.
  - **Parameter safes**, **global** (in the show, `/-show/showfile/show/inputs|mxsends|mxbuses|console`): per parameter group, for example Preamp, Config, EQ, Gate and Comp, Insert, Groups, Faders/Pan, Mute.
  - **Channel safes**, **global** (`/-show/showfile/show/chan16|chan32|return|buses|lrmtxdca|effects`): whole strips, including LR and M/C, matrices, DCAs and effects slots.
- **[S]** Gaps in the safes (same page): Chan Process does not protect linking, phantom or the gain of channels whose link state changes; Output Patch leaves input patching unprotected; safes do not stop a library preset being loaded onto a safed channel; there is no parameter lock against the surface or apps.
- **[S]** A **snippet** stores only what its filter selects (parameter groups such as Fader/Pan, Mute, Sends 1-8/9-12/13-16, Config, Preamp, Routing, plus channel and bus masks). (PDF)

### Hazards

- **[S]** Preamp gain and phantom change on recall unless Preamp (HA) is safed. (Brashler)
- **[K]** Phantom switching pops and can damage ribbon mics; a gain jump on an open mic in a wedge is the classic feedback burst.
- **[S]** Card and AES50 routing are part of Routing I/O. [I] A layout scene saved with different card routing would silently break the Dante feed to the recording and stream. Audible dropouts on recall were not confirmed by any source.
- **[S]** Mute states and main LR fader are in the scene. (Brashler) [I] A scene saved with mains up and recalled into a quiet room, or saved muted and recalled mid-service, are both real failure modes.
- **[S]** Scene safes are per scene, so a scene saved by someone who forgot the safes is unprotected. Only the global safes hold regardless. (Brashler)
- **[I]** A recall overwrites whatever the engineer and musicians adjusted since the scene was saved, including every wedge mix. This collides directly with decision (b): recall the scene *first*, then apply usual mixes, never the other way round.
- **[I]** Scenes drift. Each layout scene is a full copy of the desk; a fix made to the lectern EQ in one layout's scene is absent from the others. Six layouts means six copies to keep in step.
- **[K]** The desk's own unsaved state is lost on recall; there is one undo step at best.
- **[S]** At most four `/xremote` clients (section 2.4). [I] After a recall the desk pushes a very large burst of changes to every subscribed client over UDP; the bridge should treat a recall as "cache invalid" and re-read, not trust the burst.

### Recommended design [I]

"The layout sets up the desk" is the goal; a blind full-scene recall is the riskiest way to meet it. Split it in three tiers:

**Tier 1, automatic, app-owned, per parameter.** When a service's map is final, and again on request, the bridge writes a narrow set directly over OSC and reads each value back:

- channel names, colours and icons for this week's inputs;
- monitor bus names ("W3 Daniel");
- sends to the monitor buses (the usual mixes, section 2.2), within ceilings;
- mutes for unused inputs (section 2.6), if the engineer opts in.

No preamps, no routing, no mains, no EQ or dynamics. This is the part that changes every week, and it is exactly what a scene cannot express anyway (a scene knows nothing about who is playing). Every write is diffed and shown first on the engineer's screen ("12 names, 3 colours, 41 sends will change") and logged.

**Tier 2, one tap by the engineer: the layout's base.** Each layout names a scene slot (and stores the scene's name, to detect a moved slot). The app offers "Recall *Sanctuary, in the round* (scene 12)" to the engineer only, with these guards:

1. Verify `hasdata` is 1 and the slot's name equals the name stored with the layout. Refuse on mismatch. Refuse index 0 outright.
2. Refuse while a service is live (from the service's start until its end) and while a recording is running; allow an explicit engineer override with a typed confirmation.
3. Require mains to be muted or at minimum first, or state plainly that the scene will set them. Read LR fader and mute before and after and show both.
4. Read the desk's safes before recalling and refuse unless the house protections are in place: LR and M/C channel-safed (or `safe_masterlevels` on), and Preamp plus Routing safed unless this layout is marked as one that re-patches.
5. Take a backup of the current state first (read the monitored nodes via `/node` and store them with the service) so "put it back" exists beyond the desk's single undo.
6. After the recall, wait, re-read the full state, then run Tier 1 again, then run the "desk matches plan" check (section 2.6).
7. Never automatic, never scheduled, never from Claude without the same confirmation. This is decision (c) honoured as "the app recalls it" with a person's hand on it.

**Tier 3, preferred over time: one base scene plus per-layout snippets.** Keep a single house scene (processing, routing, preamps, mains) that is recalled rarely, and give each layout a **snippet** limited to what differs between layouts (typically routing for the inputs that move, and the mute and fader set), saved on the desk by the engineer. `gosnippet` then carries far less risk than `goscene`, and fixes to the house sound live in one place. Where a layout really needs different preamp gains (different mics at the same socket), put those in the snippet deliberately and flag the layout as "changes preamps".

**Not recommended:** writing scene files from the app, or generating scenes from the map. The desk and the engineer own scenes; the app references them.

**To verify on the real desk before building Tier 2:** the index base of `goscene`; whether `confirm_sceneload` blocks an OSC recall; what `safe_masterlevels` does; whether the Dante card output glitches on a recall with Routing safed; how long the post-recall burst lasts; whether Mixing Station survives it cleanly.

## 2.4 Making the bridge robust

### Protocol facts

- **[S]** `/xremote`: the desk sends all parameter changes "to maximum four active clients"; expires after 10 s. (PDF) [I] The engineer's Mixing Station, a second iPad, X32-Edit on the studio PC and the bridge already make four. A fifth client silently loses updates. This is a plausible cause of "frozen" views and worth checking on site.
- **[C]** The bridge renews every 8 s, leaving room for exactly one lost datagram. **[S]** Bitfocus Companion renews every 1.5 s. https://raw.githubusercontent.com/bitfocus/companion-module-behringer-x32/master/src/main.ts [I] Renew every 3 s.
- **[S]** Companion's liveness rule: poll something that answers (`/xinfo`), and if no reply arrives in 5 s, tear down and rebuild the socket. (same file)
- **[S]** `/subscribe ,si <address> <factor>` streams one value for 10 s; `/formatsubscribe` and `/batchsubscribe` stream blobs of many values under an alias; `/renew ,s <alias>` re-arms. No `/unsubscribe` is documented; subscriptions lapse. (PDF)
- **[S]** `/meters ,s /meters/N`: blobs about every 50 ms for 10 s; floats are linear, 0.0 to 1.0 with headroom above. `/meters/0` returns 70 floats and `/meters/1` returns 96 (inputs, gates, dynamics). `/meters/6` takes a channel number. (PDF) [K] `/meters/0` is the compact "all strips" bank (32 inputs, 8 aux, 8 FX returns, 16 buses, 6 matrices); confirm the layout on the desk.
- **[S]** `/info` and `/status` are single-datagram request/replies suited to liveness. (PDF)
- **[S]** Floats are rounded by the desk to the nearest step, so read-back comparison needs a tolerance. (PDF)
- **[S]** Large replies can overrun UDP buffers, worst over Wi-Fi; Maillot's batch tool defaults to 10 ms between commands. (PDF; https://github.com/dx9s/X32-Behringer) No documented per-message limit was found.
- **[C]** The bridge's own experience matches: 320 simultaneous queries lost most replies; 12 in flight with retries works.

### Changes that address the weak points [I]

| Weak point | Change |
|---|---|
| W1 fresh-looking frozen state | Add to `monitor-live/state`: `deskReadAt` (last completed full read with zero unconfirmed), `lastOscRxAt`, `deskReachable`. Consumers (iPad and MCP) judge staleness on `deskReadAt` and `lastOscRxAt`, not on `updatedAt`. |
| W2 slow socket-loss publish | On `disconnected` and `reconnected`, write the heartbeat at once. While disconnected, reject commands immediately with `desk-unreachable` instead of sending into the void. |
| W3 desk off at boot | Start the keepalive and health loop unconditionally; make `reconnected` (re)start `/xremote`. Add a test: bridge starts, desk appears two minutes later. |
| W4 dead listener | An end-to-end canary: every 30 s a no-op `ping` command is written into `commands/pending`; the bridge must see it arrive through its own listener and ack it. Two misses: rebuild the listener; three: restart the process and raise the alert. Publish `lastCanaryAt`. |
| W5 first bus only | `getUserBuses(uid)` returning a set; authorise on membership. |
| W6 no rediscovery | After N failed reconnects, run broadcast discovery again; use the live bus list on resync. |
| W9 fabricated zeros | Publish `null` for unread values rather than 0, and skip them in auto snapshots. |
| Silent UDP loss on writes | Keep read-back. Add one bounded retry when the read-back differs from the target and no newer command exists (re-send, re-read), then report `mismatch` with both values. |
| Drift between polls | Replace the 30 s re-read of about 400 addresses with `/batchsubscribe` or `/formatsubscribe` blobs for the monitor buses' sends and mutes, renewed every few seconds; keep a slow full re-read as the audit. Verify blob formats on the desk first. |
| Liveness beyond `/xinfo` | Subscribe to `/meters/0` at a slow factor. Meter blobs arriving is continuous proof that the desk is talking to this socket, and it is the data section 2.6 needs. |
| Four-client ceiling | The count is invisible from OSC. Document "bridge plus at most three other apps" for the engineer, and consider the proxy below. |

### Code worth borrowing

| Project | Use | Licence | Source |
|---|---|---|---|
| bitfocus/companion-module-behringer-x32 (TypeScript) | Keepalive, socket rebuild, state loading queue (concurrency 20, 500 ms timeout), scene and snippet actions, fader fades. The closest thing to a reference client in the bridge's own language. | MIT | [S] https://github.com/bitfocus/companion-module-behringer-x32 |
| audiopump/x32-proxy (npm CLI) | UDP and WebSocket proxy that shares one upstream `/xremote` and meter subscription among many clients. A way round the four-client ceiling, and a way to let a second tool talk to the desk without competing with the bridge. | BSD-3 | [S] https://www.github.com/audiopump/x32-proxy |
| pmaillot/X32-Behringer (C) | The **X32 emulator** for tests without the desk; `X32GetScene`/`SetScene`/`DeskSave`/`DeskRestore` as working examples of scene and state transfer. Read for behaviour; do not copy code. | GPL v3 | [S] https://github.com/dx9s/X32-Behringer , https://sites.google.com/site/patrickmaillot/x32 |
| x32-osc (npm) | Typed parameter tree, meters, scene-file parse and diff against the live desk. | none stated (ask before use) | [S] https://app.unpkg.com/x32-osc@1.0.0/files/README.md |
| @djodjonx/x32-simulator (npm) | Simulator that handles `/xremote` and `/subscribe`. | not checked | [S] https://www.pkgstats.com/pkg:@djodjonx/x32-simulator |
| Mixing Station desktop API | REST and WebSocket with JSON: parameters, subscriptions, metering, scene recall, connection state; local API explorer; optional write password. | commercial, per-console licence | [S] https://mixingstation.app/ms-docs/use-cases/apis |

- **[C]** The bridge hand-rolls OSC encoding and parsing (float, int, string only; no blobs). Meters and batch subscriptions need blob parsing.
- **[I]** Replace or keep? Keep the bridge's own client. Its hard-won parts (per-address FIFO correlation, query throttling, read-back acks, ceilings, lease) are specific to this app and well tested. Borrow Companion's liveness and socket-rebuild pattern and its parameter knowledge. Do not move to Mixing Station as the transport: it is a desktop GUI app with its own licence and update cycle, which makes the "needs a PC that is on and logged in" problem worse, and its access restrictions are not a security boundary.

## 2.5 Where the bridge should run

### Options

| Option | For | Against |
|---|---|---|
| **Small Linux appliance** (Raspberry Pi 4/5 or a fanless N100 mini PC), wired to the console network, headless Node service | No login, no desktop, no Windows Update reboots; boots in under a minute after a power cut; can live in the rack on the same power as the desk, so "desk on" implies "bridge on"; a few watts | New hardware to own; SD cards wear (use SSD or a read-only root); someone must be able to reflash it |
| **Windows service on the studio PC** (same Node core, run as a service rather than a tray app) | No new hardware; survives log-out and starts at boot without auto-login | Still depends on that PC being powered and on Windows behaving |
| **Docker container on an existing always-on box** | Clean updates and rollback | Needs host networking for UDP broadcast discovery; the guide shows no such box today |
| **The recording computer on the Dante network** | It must be on for services anyway, and decision (d) needs software there | Couples wedge control to the recording machine's health; only sensible as the *standby* bridge |
| **Keep the Electron tray app** | Nothing to do | W11 and W12 remain |

- **[S]** systemd: `Restart=always` plus `WatchdogSec=`; the service must send `WATCHDOG=1` in time or it is killed and restarted. https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html [I] Send it only after a verified desk round trip *and* a recent canary (W4). Then "alive but frozen" becomes "restarted within a minute" with no human.
- **[K]** Raspberry Pi OS offers an overlay (read-only) root and the board has a hardware watchdog that systemd can drive. Not verified in this session.
- **[S]** Updates: balenaCloud is free for up to 10 devices and handles OS, container updates and remote shell. https://www.balena.io/pricing . Watchtower, the usual Docker auto-updater, was archived in December 2025 and should be treated as unmaintained. https://linuxiac.com/docker-update-tool-watchtower-reaches-end-of-maintenance/
- **[I]** The simplest update path that fits this repo: the appliance runs a tiny updater that polls a release channel (the GitHub release the Electron build already publishes to), verifies a signature, swaps the bundle and restarts, **only outside service windows** read from `today.json`, and rolls back automatically if the new version fails its first desk round trip. The existing `update-policy.ts` seam is the place for the service-window rule.
- **[S]** Dead-man's switch: Healthchecks.io has a free tier (about 20 checks) and free plans for registered non-profits on request. https://healthchecks.io/pricing [I] The bridge pings only after a verified desk round trip; silence alerts the engineer and Michael independently of Firebase. The app's existing push alert 30 minutes before a service stays; this adds a second path that does not depend on the thing being monitored.
- **[C]** The repo's stance is that nothing is fixable mid-service and reliability must come from self-healing and pre-service checks. [I] So: alert before the service, self-heal during it, and show musicians nothing mid-service beyond the existing "controls are paused, your wedge sounds the same".

### Credentials

- **[S]** Google: "avoid user-managed service account keys"; treat them as the exception. https://docs.cloud.google.com/iam/docs/best-practices-for-managing-service-account-keys
- **[S]** Firebase custom tokens: a server mints a token for a chosen uid with claims; the device signs in with it and stays signed in until revoked. https://firebase.google.com/docs/auth/admin/create-custom-tokens
- **[I]** Per-device identity: pairing shows a short code on the device (or its setup page); the engineer approves it in the app; the server mints a custom token for `bridge:<deviceId>` with a `bridge` claim. The device uses the **client** SDK under security rules that let that identity read `config/monitor` and `commands/pending`, and write `monitor-live/*`, acks, snapshots and its own heartbeat, and nothing else. The Admin key leaves the building. Revoking a device is deleting one user. This also removes the setup-code-downloads-a-key flow (W11).
- **[C]** Cost of that change: the bridge uses Admin-only features today (document `createTime` for ordering, unrestricted reads of `users/{uid}` for the engineer check, batch deletes). [I] Ordering can use a server timestamp field; the engineer flag can be mirrored into `config/monitor` by the server. It is a real rewrite of the transport's edges, so schedule it with the headless move, not before.

### Would a cloud relay cut latency?

- **[C]** A fader move crosses Firestore twice (command up, state down) and each tick is a document write.
- **[S]** Firebase's own comparison gives typical response times of about 10 ms for Realtime Database and 30 ms for Firestore. https://firebase.google.com/docs/database/rtdb-vs-firestore One old third-party test measured about 1500 ms user-to-user on Firestore, 600 ms on Realtime Database and 40 ms on a plain WebSocket. https://dev.to/danielsc/firebase-performance-firestore-and-realtime-database-latency-198i (summary; single setup, treat as indicative)
- **[S]** Vercel Functions can now serve WebSockets on all plans (docs dated 2026-08-10), but a connection ends at the function's maximum duration and state must live elsewhere. https://vercel.com/docs/functions/websockets
- **[S]** Cloudflare Durable Objects with WebSocket hibernation hold long-lived sockets cheaply. https://developers.cloudflare.com/durable-objects/platform/pricing
- **[S]** HiveMQ Cloud has a free serverless tier (about 100 connections). https://www.hivemq.com/pricing/ [K] MQTT gives last-will (an instant "bridge gone" signal) and acknowledged delivery natively.
- **[I]** Recommendation: **measure before replacing.** Add timestamps at each hop (iPad send, bridge receive, desk confirm, iPad sees state) and publish percentiles in the selftest. If the round trip is under about 300 ms the transport is not the problem. If it is not, the cheapest large win is to move only the two hot paths (`commands/pending` and live state) to **Firebase Realtime Database**: same project, same auth, a rules model, ephemeral data it suits better, `onDisconnect` gives an instant bridge-offline flag (which fixes W2 at the root), and no new vendor. A custom WebSocket relay is a third system to run and monitor for a few milliseconds more; not worth it for wedges.
- **[I]** Local fast path: on the building's Wi-Fi the iPads could talk to the appliance directly. The original design did this and was dropped because of certificates on every iPad (comment at the top of `firestore-transport.ts`). Leave it dropped.

### Target architecture [I]

```
iPads / MCP ──(Firestore, later RTDB for hot paths)──► bridge-core (headless Node, systemd)
                                                           │  per-device identity, rules-scoped
layout + roster ──► server job ──► config/monitor (grants with expiry)
                                                           │
                                                UDP OSC ◄──┴──► X32 (wired, same rack, same power)
                                                           │
            dead-man ping after a verified round trip ──► external monitor ──► engineer
standby: the same core as a Windows service on the recording PC, behind the existing lease
```

- One package, `bridge-core`, with no Electron imports; `index.ts` is already nearly that (`main.ts` injects the restart hook and credentials).
- Primary: appliance in the rack. Standby: the recording PC. The lease (20 s TTL) already arbitrates.
- Health is defined once: desk answered within 10 s, canary seen within 60 s, state read within 60 s. That single predicate feeds the systemd watchdog, the Firestore heartbeat, the external ping and the iPad's "paused" banner.

### Migration path [I]

1. **Honesty fixes in the current Electron bridge** (W1, W2, W3, W4, W5, W6, W9). No hardware, no install change, ships through the existing updater. This alone removes "looks connected while frozen". Do this first regardless of everything else.
2. **Split `bridge-core` from the Electron shell**; add a plain `node` entry point and an emulator-based test for start-before-desk.
3. **Run the core as a Windows service on the studio PC** in place of the tray app (the tray app becomes a status window only). Removes the logged-in-session dependency (W12) with no new hardware.
4. **Add the appliance** as primary with the Windows service as standby. Wire it to the console switch; give it the service-window-aware updater and the external dead-man ping.
5. **Per-device identity** replaces the service-account key on both.
6. **Measure latency; move hot paths to Realtime Database only if the numbers call for it.**
7. Retire the Electron build once two months of services have run on the appliance.

## 2.6 What map + roster + console makes possible

Ordered by value against risk. All [I] unless marked; OSC addresses are in `research-practices.md` section 4.

1. **Desk matches plan (pre-service check).** Read names, sources, mutes, monitor sends and bus masters; compare with the map; show a short red/green list to the engineer and in the pre-service checklist: "ch 7 is named 'Gtr 2', plan says 'Vox Sarah'", "mix 4 has no sends open", "wedge 3's master is down". Read-only, so it is safe to run automatically an hour before every service and to alert on. This is the natural home for the bridge-health check too. No tool found does this from a roster ([S] negative from search).
2. **Auto-labelling.** Write `/ch/NN/config/name`, `/color`, `/icon` and bus names from the map and roster. **[S]** All settable by OSC (Maillot; https://github.com/dx9s/X32-Behringer). Names are 12 characters, so the map needs a short label per input. Engineer-confirmed diff the first few weeks, then automatic for names only. Once saved-mix matching no longer depends on scribble names (section 2.2), relabelling weekly is safe.
3. **Soundcheck checklist per input.** The derived input list becomes a tick list on the engineer's iPad: each row shows the planned source, the channel and a live meter, and ticks itself when signal is seen above a threshold; the engineer confirms by ear.
4. **No-signal alert.** **[S]** Meters arrive as blobs about every 50 ms (PDF). Subscribe at a slow rate; a planned, unmuted input that has shown no signal since soundcheck began is flagged *before* the service ("Sarah's vocal has shown nothing; check the cable or the mute switch"). During the service: record it, show it quietly on the engineer's screen, never alert musicians. Meters must go to their own document or channel, not into `monitor-live/state` (W10), and at 1 to 2 Hz, not 20.
5. **Mute unused inputs.** Channels not on this week's map get muted, either directly or by placing them in a designated mute group the engineer controls with one button. Engineer opt-in per layout; never unmute automatically; never touch a channel the map does not know about (playback, ambient mics for the stream).
6. **Map-aware wedge view.** The musician's screen lists sources as people at positions ("Daniel, guitar") rather than channel numbers, in map order, with "me" first. Sources not on this week's map are hidden. This is free once source identity exists.
7. **Talkback to a wedge.** **[S]** The desk's talkback can be routed to any mix bus. https://www.manualslib.com/manual/2613875/Behringer-X32.html?page=61 [K] The OSC paths are `/config/talk/A/destmap` (a bitmap of buses) and `/-stat/talk/A`; verify. The engineer taps a person on the map to talk to their wedge. Lower priority: the engineer can already do this from Mixing Station, and Talkback is a scene-safe group that a recall can disturb.
8. **Dante awareness.** **[S]** Dante Controller presets save routing; a managed API exists but needs Dante Domain Manager. https://dev.audinate.com/GA/dante-controller/userguide/webhelp/content/presets.htm , https://audinate.com/products/network-management/dante-managed-api . Open-source `netaudio` can list devices and subscriptions without Dante Controller; its author calls it early. https://github.com/chris-ritsen/network-audio-controller [I] Useful as a read-only line in the pre-service check ("recording PC is receiving 32 channels from the X32 card") and for decision (d). Do not write Dante routing from the app.
9. **Recording hooks (decision d).** The same service window that grants buses can mark recording start and stop, and the no-signal check can warn that the recording will be silent on a channel. Detail is with the recording research.
10. **After the service.** The grant's expiry is the moment to save each person's usual mix (section 2.2), note which inputs were actually used, and offer the engineer a one-line diff from the plan to improve the layout.

---

## Open questions for the owner and the engineer

1. Is it acceptable for (c) to mean "one confirmed tap by the engineer" rather than a fully automatic recall? Automatic full-scene recall is the one piece here that can hurt ears or silence a service.
2. How many wedge mixes exist? The code allows buses 1 to 5 only. A layout with more wedges, or wedges on other buses, needs that limit lifted.
3. Do layouts differ in *patching and preamps*, or only in who stands where? If only the latter, Tier 1 alone satisfies "the layout sets up the desk" and no scene recall is needed week to week.
4. When does the grant window open: when the map is marked final, a fixed time before the service, or the morning of?
5. How many apps talk to the desk during a service (the four-client ceiling)?
6. Is there a rack position for a small appliance on the console's switch, on the desk's power? (This would cost money: a ruling for the owner.)

## Things to test on the real desk before building

- `goscene` index base; whether the confirm pop-up blocks OSC recall; effect of `safe_masterlevels`; Dante card behaviour during a recall.
- Blob formats of `/meters/0` and `/batchsubscribe` on the installed firmware.
- Whether a fifth `/xremote` client really starves one of the others, and which.
- Start the current bridge with the desk off, then power the desk: confirm W3.
- Pull the desk's network cable mid-session and time how long the iPad keeps showing live controls: confirm W2.
