# Service recording: plan

2026-12-10. Design in `DESIGN.md`, money in `BUDGET.md`. Builders follow
`../AGENT-BRIEF.md`; each gets only its own slice from this file.

The order follows one fact: every week not recorded is lost. So the box records and stores
before anything is published, and publishing is built on real recordings.

## Order as approved (Daniel, 2026-12-10: "approved", then "the computer will come last")

This replaces the running order further down. Everything that needs no hardware is built
first; the laptop comes at the end.

1. A1: identity, data, rules, pairing, device endpoints, upload sessions, bucket script.
2. A2: media redirect, watch cron, badge, status page, Record button, MCP fix tools, cue fetch.
3. B: the recorder software, tested against a fake sound source and a fake Reaper.
4. D: the pages, built on fixture data and one hand-uploaded multitrack if Daniel has one.
5. C: processing, written against the same fixture; tuning waits for real services.
6. Last: the laptop, the booth checks, ten cold starts, the lock-down review, then tuning on
   three or four real services, then the release rule and slice E.

Step 0's booth checks 1 to 8 and David's five facts can still be done at any time.

## Step 0. Before any build (Daniel and the booth)

- Booth checks 1 to 8 and 16 (`BOOTH-CHECKLIST.md`): what the booth has, the Dante licence,
  whether the Dante network reaches the internet, card outputs, inputs in use, rack space,
  the router's rules. About an hour. Their answers can change the PC choice (a second network
  port) and save the Dante licence.
- The laptop (working assumption, 2026-12-10): Daniel picks a spare business laptop and sends
  its make and model; whoever manages the congregation's computers releases and wipes it.
- Buy the items in `BUDGET.md` section 0 (section 1 if no laptop passes). GATE: money, so
  Daniel buys.
- A Tailscale account under an organisation Google account. GATE: a new account in the
  congregation's name, so Daniel creates it or says who does.

- David's studio, five facts from David: the computer (Windows or Mac, and whether it can stay
  on); the audio interface and how many inputs; what he records in today; his upload speed;
  whether Brothers Lazaroff ever plays or rehearses in the synagogue room. These decide what
  the studio recorder is and whether it costs anything. GATE: any purchase is Daniel's or
  David's.

Slices A and D-design below do not wait for step 0.

**Both tenants, every slice** (Daniel, 2026-12-10): CRC and Brothers Lazaroff are built
together. Each slice below covers both, with Brothers Lazaroff band-only by default
(`DESIGN.md` section 3a).

## Slice A. Server base (one PR; strongest model; adversarial review)

Auth, data access and storage, so it gets the top model and a named-attack review.

- Feature switch `serviceRecordings` (on for both tenants), through `FEATURE_KEYS` and every
  test that lists the full set. The per-tenant `recordingRelease` setting (`auto` for CRC,
  `members` for Brothers Lazaroff).
- Recorders carry `site` and `tenants[]`; the Record button's start and stop requests
  (leaders only), which the box reads with its configuration.
- Collections `recorders`, `service_recordings`, `stems`; the added fields on `recordings`;
  rules (server-only writes; stems and recorder status for leaders and engineers; both
  tenants in the emulator tests).
- Pairing: one-time code, hashed device token, revoke.
- Device endpoints: heartbeat, upload session (resumable, no overwrite, path-bound), complete
  (size and hash check), manifest, configuration, channel names for a service.
- Two buckets and their lifecycle, by a dry-run-first ops script. GATE: new production
  buckets are additive and follow the approved design; a billing alert at $25 a month goes on
  in the same step.
- `/media/<id>.<ext>` redirect; CSP `media-src` for the public bucket.
- `recorder-watch` cron and the leaders' badge; a plain recorder status page.
- The overlay cue fetch at service end, stored with the service record (times and ids only).

- MCP tools for fixing a recorder from Claude (admin only): status, logs, and the fixed list
  of actions in `DESIGN.md` "Fixing it from Claude". The agent's side of them is in slice B.

Review attacks to name: a recorder action asked by a non-admin or for another tenant's
recorder; an action smuggling a command or a path; a reboot during a recording; logs that
leak a token; a stolen token (what can it read, write, overwrite); a session link
replayed or pointed at another path; a manifest that claims another tenant's setlist or
releases a clip; a held clip reachable at a public address; stems reachable without the
leader or engineer check; the cron double-firing; a recorder that lists both tenants filing
one tenant's audio under the other; a Brothers Lazaroff clip reaching the public bucket
without a leader's release; a Record request from someone who is not a leader of that tenant.

## Slice B. The recorder agent (one PR in `recorder/`; then on the real box)

- The Windows service and the session controller, the `today.json` schedule, Reaper by OSC,
  15-minute splits with a wall-clock sidecar, self-check, file watchdog, disk guard,
  console-off handling, the uploader, heartbeat, self-update from GitHub releases.
- Unit tests run against a fake sound source and a fake Reaper; nothing in CI needs hardware.
- Then, on the box: install and lock-down from a written runbook, booth checks 9 to 15.
  **Check 11 (ten cold boots) decides whether this rig stands.** If it fails, the fallback is
  the agent capturing the sound card directly without Reaper; that is a contained change.
- Lock-down review (remote access, accounts, firewall, what is on the box) before it goes in
  the rack. Security finding = stop and tell Daniel.
- GATE: first agent release to the box. After that, releases follow the bridge's routine.
- The sound device, channel count and trigger (schedule, Record button or both) are
  configuration, so the same agent runs at David's studio. The studio install follows the
  synagogue's, once step 0 says what his machine is. A Mac there means a second service
  wrapper, sized then.

**Milestone 1: services are being recorded and stored.** Raw audio is safe on the box and
stems are in cold storage. Nothing is public yet.

## Slice C. Processing on the box (one PR)

- Prune, FLAC, levels, stereo master, loudness, MP3 with chapters, peaks.
- The cutter rebuilt on channel activity, cues, the setlist and the transcript; teachings.
- The manifest and the app's release rule (confident items public, the rest held; a featured
  take only where a song has none).
- Tuned on the first three or four real services before the release rule is switched on.
  Until then everything is held and the lead reads the results against Daniel's ear.
- Measure the small transcription model on the box (speed, Hebrew). Hosted transcription is
  a cost, so switching to it is Daniel's call, with the measured figures.

## Slice D. Pages (one PR, or two if large; `/ui-ux-pro-max` first)

- Service page, archive with search, song takes page, the row take on past setlists, the one
  persistent player, download buttons, the search index build.
- Review screen with the waveform and draggable regions.
- Stems list and downloads for leaders and engineers.
- MCP tools; public prefixes, robots, sitemap; English and Hebrew strings.
- Wording for the whole wave is asked once before the build and once at its end.

**Milestone 2: the first service publishes itself the same night.** GATE: switching the
release rule on is the launch of public service audio. It follows Daniel's "everything
publishes automatically", so the lead switches it on after the tuning services and tells him.

## Slice E. Outlets (one PR)

- The two feeds, the embed pages and snippet, oEmbed.
- A private test feed first, to check Apple and Spotify follow the media redirect.
- Daniel: show names, artwork, the naming of B'nai Mitzvah students, submitting the feeds,
  and the embed on centralreform.org. GATE: launch labels and accounts are his.

## Later, each its own decision to start

- F. Template remix beside the board mix.
- G. Back catalogue, stereo only.
- H. Album tools.
- Moving the bridge onto the box (a monitors project, not this one).

## Running order and concurrency

```
 step 0 (booth, purchases) ───────────────┐
 A (server) ──► B (agent) ──► on the box ─┴─► Milestone 1 ──► C ──► Milestone 2 ──► E
                D design and wording ───────────► D build (after A's model lands)
```

Two builders at a time: A with D's design work, then B with D's build, then C, then E.
A and D both touch rules and the proxy's public prefixes, so D's PR opens after A merges.

## What is tested where

- Rules and tenant isolation: emulator tests, both tenants.
- Device endpoints: route tests with a forged, a revoked and a wrong-tenant token.
- The cutter: recorded fixtures of channel levels and cues from the first real services;
  no audio in the repo.
- Pages: behaviour and roles, one wording test per screen; the Perform no-audio guard stays
  green.
- The box: the booth checks, and a weekly look at the first month of heartbeats.

## Still to verify (cheap, before the slice that needs it)

| Check | Needed by |
|---|---|
| The bucket answers range and HEAD requests; a signed link can force "save as" | A |
| Reaper facts: recording by script at boot, behaviour when killed | B, on the box |
| Channel numbers on the card against console channels | B |
| FLAC size of one real service | after Milestone 1; confirms the budget |
| Overlay cue times against true song starts on three services | C |
| Podcast apps follow the redirect | E |
| JLicense's written answer on a public audio archive | Daniel's to send; not blocking |
