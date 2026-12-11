# Service recording: state

2026-12-10

- Daniel named the project: automatic multitrack recording tied to setlists, a searchable and
  easily reached archive, main mixes published. He asked for questions, then research and
  planning, then a budget (hardware, and the yearly cost to run and operate).
- Interviewed him by popup, 20 questions; answers in `DECISIONS.md`.
- Three research passes: the recorder rig (`research-capture.md`), a survey of the code
  (`research-code.md`), publishing and archive (`research-publishing.md`). They build on
  `../2026-12-06-stage-maps/research-recording.md`.
- Wrote `DESIGN.md`, `PLAN.md`, `BUDGET.md`, `BOOTH-CHECKLIST.md`.
- GATE: public pages open to search engines, two feeds (services, teachings) with songs kept
  off the feeds, and channels silent for a whole service not stored: decided by the lead as
  following from "anyone can listen", "podcast feed" and "keep everything" (nothing that
  carried sound is dropped). Recorded in the design for him to overrule.
- Nothing is built and nothing is bought. He asked for research and planning, not a build.

- Later the same day Daniel said David Lazaroff is the main user and Brothers Lazaroff is to
  be built at the same time; by popup: two sites for now (the synagogue and David's home
  studio), Brothers Lazaroff audio band-only by default. Design section 3a, plan step 0 and
  slices A and B, and the budget note are updated.
- GATE: a recorder is a site that lists its tenants, a Record button for leaders, and no feed
  or public pages for Brothers Lazaroff: decided by the lead as following from his answers.

- Daniel asked to fix a recorder from his Claude (design: admin MCP tools with a fixed action
  list, plus a shell over Tailscale) and for the plan to assume a repurposed laptop. The
  page (`proposal.html`, now titled "Service recording plan") is rewritten as a plan with a
  to-do list and links; budget section 0 is the laptop version, about $135.
- Links to getdante.com could not be checked by script (the site refuses automated requests).

- GATE: started the build — proceeded because Daniel answered "great. approved" to the plan,
  whose to-do step 7 is the go-ahead for the app's side. Purchases stay his.
- Daniel: "the computer will come last." So the order is the app's side, then the recorder
  software against a fake sound source, then pages on fixture data; the laptop, the booth
  tests and tuning on real services come at the end. This reverses the plan's "record first".
- Slice A is split by area: A1 (identity, data, rules, pairing, device endpoints, upload
  sessions, bucket script; branch `service-recording/server-base`, Opus builder) and A2
  (media redirect, watch cron, badge, status page, Record button, MCP fix tools, cue fetch)
  after A1 merges, because both touch the rules.

Open for Daniel

- The laptop's make and model.

- Five facts about David's studio (plan step 0); they decide that recorder and its cost.

- The purchases, about $1,080 (about $80 over the $1,000 he set; see `BUDGET.md`).
- Who runs the booth checks; checks 1 to 8 and 16 can be done now.
- A go-ahead to build slice A (server base), which needs no hardware.
- Later, with the outlets: show names, artwork, naming of B'nai Mitzvah students, who
  administers centralreform.org.

Not confirmed by the research (carried into the plan as checks)

- The PC's sale price and its second drive slot, network chip and power-on setting.
- That the sound card and Reaper record on their own after a cold boot (booth check 11).
- Google's current traffic prices and free allowance; the pricing pages did not load.
- That podcast apps follow a redirect on the audio link.

## 2026-12-10, PR #110 (A2a) second security pass

- The re-review of the fix round (`657add02`) and the automated commit check found no blocker and five should-fix gaps: the 30-minute rule and the unknown-owner rule were applied when an item was created but not when it was delivered; a heartbeat that named no owner left the last owner in place; log lines were redacted before being cut, which made a few patterns slow on a crafted 64 KB line.
- GATE: fixed these myself in `10edbe31` rather than a second builder round — proceeded because each was a few lines, and each has a test that fails without the fix. The merge is left to CI.
- Left as they are, and noted for later: an admin's `override: true` on a busy recorder writes no audit row for the refusal; the control doc and the recorder doc are two writes; short secrets (under 40 characters) with no key name are not redacted; a device token split over three lines is not caught; a recording name may be "." or start with "-".
- Rules the recorder software (slice B) must follow: send `recording`, `recordingOrgId` and `nextRecordingOrgId` in every heartbeat, at least once a minute (a heartbeat that says recording without an owner now clears the owner); open a session before reporting recording; act only on delivered, unexpired items, and treat the same id as the same item; never re-run reboot, restart_agent or update_agent; ack `started` at once, then `done` or `failed`; tag each log line about a session with its tenant; never use a recording's name as a file name or command argument without cleaning it.
- Plan page republished with the laptop-last order (artifact version `1796933599-a7eb`).

## 2026-12-10, PR #110 merged; A2b and B started

- PR #110 merged as `d48facf9`. Its previews were killed four times by Vercel's 8 GB build machine (out of memory in the compile worker; all tests green). Fixed in the PR with `experimental.webpackMemoryOptimizations: true` in `next.config.ts`; the next preview built. The build was already near the limit (see `052006a8`, 2026-11-29), so later slices must watch build memory. A larger build machine costs money and is Daniel's call if this returns.
- GATE: `serviceRecordings` goes to `false` in `config-code.ts` for both tenants in the A2b PR — proceeded because production stays off until there is hardware (Daniel was told so), and the "Tenant config drift" check on master fails while code says on and production says off. Switching it on later is one code change plus `set-tenant-features.ts --apply`.
- A2b (recorders page, badge, Record button, `/media` redirect) and B (recorder agent against fakes, in `recorder/`) are building in parallel; they share no files. Wording for A2b is provisional in one strings module and goes to Daniel in one round with the PR.

## 2026-12-10, buckets created

- Daniel said yes to using the production admin key. It was pulled from Vercel into the session's scratch folder (never the repo, never `.env.local`), used for one dry run and one `--apply` of `scripts/ops/service-media-buckets.mjs`, and the file was deleted straight after.
- Created in `US-CENTRAL1`: `crcmusiccharts-service-media-private` (private) and `crcmusiccharts-service-media` (public read by object name, no listing). A second dry run reports both exist and match the plan.
- Vercel production env: `SERVICE_MEDIA_PRIVATE_BUCKET` and `SERVICE_MEDIA_PUBLIC_BUCKET` set (they take effect at the next deploy). Not set for preview builds: the CLI would not take it without a prompt; previews answer 404 on the media routes, which no test depends on.
- Still open: the $25/month billing alert (Daniel, in the Google Cloud console) and the Firestore TTL policy on `expireAt`.

## 2026-12-10, PR #111 merged; #112 in review; D1 started

- PR #111 (A2b: recorders page, nav badge, Record button, `/media` redirect) merged as `6fe0b5ab` after one review (no blocker) and one CI fix (one raw string; MCP goldens re-captured for the flag being off in code).
- PR #112 (B: recorder agent against fakes): first review and the automated check gave 13 fixes (`b263ac96`); the delta re-review gave 7 more should-fixes, mostly about what the auto-logged-on `recorder` user could make the service do. Second and final fix round sent.
- GATE: two tenants on one recorder — a running recording is never cut off by the other tenant's schedule; a button start is refused when the other tenant's service is within 30 minutes; a button recording that began earlier can run to the 4-hour cap (accepted, in the agent README's known limits). Proceeded because Daniel was told the default and it follows "one recording slot per recorder". He can overrule.
- Still open on B before the box goes into service: update signing (checksums prove integrity, not origin); the server does not deliver `stopFor`, so an authorised cross-tenant stop is refused on the box.
- Wording for the pages wave (Daniel, popup): the section is "Archive"; a recorded performance of a song is a "take"; spoken items are "teachings".
- D1 (public read side: archive, service page, song takes, past-setlist takes, read MCP tools) started on fixtures. D2 (review screen, featured take, stems) follows.

## 2026-12-10, D1 (archive pages) reviewed

- PR #113 (D1: `/archive`, service page, song takes, search index, past-setlist takes, two read MCP tools) built on fixtures with the flag off. Adversarial review: no blocker.
- Fixed by the lead in `6f223831`: a chapter mark whose row has only held or hidden items is no longer sent (hiding an item hides its title), and no marks are sent when there is no whole-service audio; only mp3/m4a names are linked as audio; ids are encoded in links; the MCP tools check the role before the flag.
- GATE: members-only audio — the public media bucket serves any object by name with no sign-in, so a members-only item must never get a public copy. Decided: the release step (slice C) writes `publicMedia`/`publicMix` only for items and services whose visibility is public, with a test; Brothers Lazaroff audio needs a signed-in route (short-lived signed links from the private bucket), built with D2. Until then a members-only item lists without play or download. Proceeded because Daniel chose band-only for Brothers Lazaroff and an unguessable public link is not band-only.
- Also for the release step: the existing Rehearse featured-take lookup matches by title, so a members-only clip must not be marked featured on a public page.
- Not done in D1: the Archive is not in the nav (added at switch-on); service types show their raw word in the filter until display names exist.
- Wording still to confirm with Daniel at the end of the wave: "Other takes", "Open the service", "Open that service in the Archive".

## 2026-12-10, B, D1 and C1 merged; C2 in its fix round

- Merged: PR #112 (B, recorder agent) as `bf8e915c`; PR #113 (D1, archive pages) as `d47c17c1`; PR #114 (C1, processing on the box) as `a769a8a5`. A flaky grid test (`setlist-grid.i18n`, title matched two rows) was fixed on master in `03f2c7e4`.
- C1 review: three blockers, all fixed before merge (a broken transcription output could put transcript text into a log line sent to the server; the analysis ran on the main loop and could freeze the agent for hours; a teaching could be `live` with no setlist). Second pass: no blocker; the lead fixed its findings in `a024fd25` (worker memory limit, clock-jump guard, raw parts kept until processed, back-off).
- GATE: with processing configured, raw WAV parts are not uploaded; only the FLAC stems go up, and the raw parts stay on the box for four weeks after processing finishes — proceeded because the design stores FLAC stems and uploading both doubled the night's upload.
- C1 facts to carry: with no cues and no transcript, no song reaches 0.70, so every song clip is held (the whole service and its chapters are unaffected). Not ported from the old cutter: sung/spoken word tagging, talk trimming, extending a song over later verses. The admin `reprocess` action is still refused. No board-mix pair configured means stems only.
- To check on the real box (laptop step): the single bundled file starting its own worker; the box's ffmpeg accepting `-filter_complex_script`; memory on a three-hour, 32-channel service.
- PR #115 (C2: brief, manifest, release rule, members' audio route) reviewed. One blocker: hiding or holding a released clip left its public copy in the public bucket with a one-year cache. Fix round sent (unpublish on hide/hold, one-hour cache, box-written titles never published, removed items held not deleted, web feature choice protected, release race, no recopy).
- GATE: `releaseRuleOn` is a per-tenant switch in code, off for both tenants; with it off a manifest is stored, every item is held and nothing is copied to the public bucket — proceeded because the plan says the rule is tuned on real services before it is switched on, and switching it on is the launch of public service audio.
- The Rehearse featured lookup now offers a service clip only when it has a public copy and its service is released and public (it would otherwise have shown titles of members-only clips once such clips existed).

## C2 merged; D2 started (2026-12-10)

- C2 (brief, manifest, release rule, members' audio) merged as `30289e82` (PR #115). Second review found one blocker (a clip hidden while a release run was copying could be put back at its old public address); fixed by the lead in `1c56d5ec` with a test that fails without the fix. No third review of that commit.
- Both flags stay off for both tenants (`serviceRecordings`, `releaseRuleOn`). Nothing publishes.
- D2 (leaders' review screen, change featured take, stems list and downloads) started on branch `service-recording/review`. Boundary edits are saved on the server and queue a re-cut for the recorder; the recorder-side re-cut handler is a later piece.
- GATE: D2 builder runs on the strongest model — proceeded because the slice is mostly gated routes and signed links (auth and data access).
- Left open from C2 review (nits): skip-copy reuse is keyed on the hash the box claims; no timeout for slowly sent request bodies.

## D2 merged; E started (2026-12-10)

- D2 (leaders' review screen, "Make featured", stems list and downloads) merged as `7f0d02d2` (PR #116). Not viewed in a browser.
- Review found one blocker: one Release click published the whole-service mix and every live item with the release rule off. Fixed by the lead in `cff44e12`.
- GATE: Release on the review screen only approves an item; publishing follows `releaseRuleOn` — proceeded because Daniel's gate says switching the rule on is the launch of public service audio, so no button may bypass it.
- Also fixed: release refused on an unprocessed service; a clip waiting for a re-cut is never published by any run; a hidden or held teaching's chapter mark is withheld by time.
- Carry: nothing on the recorder collects re-cut requests yet (an edited clip stays held); services processed before the rule is switched on need a one-time release run at switch-on (not built); rename only to a row of the service's own setlist; "all channels for a time range" not built; stems download works in any service state for staff; "To review" lists a processed service until it is released with nothing held.
- E (two podcast feeds, embeds, oEmbed, private test feed) started on branch `service-recording/feeds`.
- GATE: B'nai Mitzvah episodes carry no speaker name in feed titles or descriptions — proceeded because students are minors and Daniel has not ruled; show names, artwork and owner email are placeholders for him.

## E, re-cuts and cue times merged; switch-on tool started (2026-12-11)

- E (two podcast feeds, chapters, private test feed, embeds, oEmbed, "Copy embed code") merged as `0b93c458` (PR #117). Review found no blocker. Fixed by the lead: every response outside `/embed/` now says `frame-ancestors 'none'` (the X-Frame-Options rule matches paths without regard to letter case); feeds, chapters and oEmbed cache five minutes with no stale window; the teachings feed reads only the tenant's rows; oEmbed honours `maxwidth`. Not viewed in a browser or a podcast app.
- The recorder's re-cut handler merged as `fc126c8a` (PR #118): open re-cuts ride the heartbeat answer, the clip uploads under a new name carrying the rev, `POST /api/recorder/recut` reports done or failed, the item stays held for a leader to release. Review found no blocker. Fixed by the lead: a failed re-cut lookup no longer fails the heartbeat; refused, failed or replaced cut files are removed from the box. Not run with real ffmpeg or storage.
- Overlays cue times in the service brief merged as `5f9b5e9e` (PR #119), written by the lead, no separate review. Default tenant only.
- GATE: cue times are fetched when the box asks for its brief and are not stored on the service record — proceeded because the box keeps the brief it cut with, and a write inside a recorder GET was not worth it. The plan said "stored with the service record".
- GATE: cues travel as times and moment ids only; a cue Overlays logged with no moment or unit id is dropped — proceeded because the repo carries no liturgical text and the cue label's content is unverified.
- GATE: B'nei Mitzvah teachings are in the teachings feed as built (no name, generic description) — proceeded because the feeds are off and unsubmitted; whether minors' audio belongs in a podcast feed is asked of Daniel before any switch-on.
- CI: `ARCHIVE_FEED_TEST_TOKEN` declared in `src/env.mjs` and `.env.example`; one songs-library emulator test given two retries (emulator gRPC UNKNOWN on an admin write); the gated unit suite's limit raised from 10 to 20 minutes (cancelled while still passing on a slow runner).
- Left open (nits): the test-feed token is in the URL path, so it appears in request logs, and the test feed needs `serviceRecordings` on; `itunes:duration` for a service is end minus start; a chapters link can point at an empty list; `/api/recorder/recut` shares the device rate limit; a `done` after five failures still lands.
- Started on branch `service-recording/switch-on`: an ops tool that releases services processed while the rule was off, the review screen's failed-re-cut message, a cron retry of orphans if a sweep exists.

## Switch-on tool merged; Daniel's end-of-wave rulings (2026-12-11)

- The switch-on work merged as `7bf00306` (PR #120): ops tool `release_processed_services` (dry run by default; a real run needs `dryRun:false, force:true`, publishes nothing with the rule off, reports each service on its own and stops starting new ones after 40 s), the failed-re-cut message on the review screen, a daily orphan retry in the `recorder-watch` cron. Review found no blocker.
- Left open from that review: the daily orphan pass reads every released service's plan (fine at today's size; needs a per-service flag when the archive grows) and looks only at released services.
- CI: `transport-parity.json` must not be regenerated on Windows (it rewrites unrelated entries); a new tool is added by inserting its `{name, sha}` entry into each list. One preview build failed fetching a Google font and passed on a rebuild.
- Daniel's rulings by popup (2026-12-11): B'nei Mitzvah teachings stay OUT of the podcast feed; review-screen state words are "Public / Needs review / Hidden"; the channel list is called "Stems"; a leader may release a clip that matched no setlist row, with a typed title.
- GATE: on Brothers Lazaroff the first state word reads "Members", not "Public" — proceeded because released items there are members-only and the word must stay true; Daniel was told and can overrule.
- Started on branch `service-recording/wording`: those four rulings in one PR.

## Daniel's four rulings merged (2026-12-11)

- Merged as `fce2326c` (PR #121): the teachings feed carries sermons only; state words "Public" (crc) / "Members" (Brothers Lazaroff) / "Needs review" / "Hidden", stored values unchanged; the channel list is "Stems"; a leader can give a take that matched no setlist row a typed title (the review `rename` action), stored with a `titleTyped` marker and no song, and Release refuses such a take until it has a title or a row (409 `needs_title`). Review found no blocker and no leak.
- Fixed by the lead from that review: a second manifest keeps the chapter (title, row, start) of an item a person edited; release reads each item's song inside the transaction, so a take unlinked meanwhile is never stored featured.
- GATE: the typed title reuses `rename` rather than a new action, and the release guard sits in the review action, not `release.ts` — proceeded because the manifest already never stores the box's title for an unmatched take.
- Left open (nits): a title made only of zero-width characters passes the guard (leaders only); CRC reads "Public" for an approved item while the release rule is off (the "appears once release is switched on" note covers it); MCP `update_recording` cannot type a title, and can still set an untitled unmatched take live (it shows as "Untitled take"; true before this change); untitled teachings have no release guard.
- All flags are still off for both tenants. Next: the small follow-ups (update signing, storage expiry policy, preview env vars), then the booth computer, which Daniel said comes last.

## Box follow-ups merged (2026-12-11)

- Merged as `e321c839` (PR #122): signed updates (a release needs `release-manifest.json` and `release-manifest.sig`, Ed25519 over the manifest's bytes, checked against keys pinned in `recorder/src/release-keys.ts` before the agent file is fetched; two slots for rotation; both ship empty, so the agent never updates itself until a key is pinned); the command poll delivers the stored, server-computed `stopFor`, so an authorised cross-tenant stop works and no other does; `reprocess` runs on the box for a finished recording it made whose raw files are still on disk, with fixed refusal codes. Security review found no blocker.
- Fixed by the lead from that review: a release whose signature fails is passed over for the next newest (up to four), so a bogus high-numbered release cannot block updates; reprocess is refused for a released service (a re-sent manifest would take it back to processed and drop its public links).
- GATE: reprocess resumes from stored step outputs rather than re-cutting — proceeded because the app's stored objects are write-once; a corrected setlist does not re-split clips.
- GATE: no release key was generated — proceeded without because the private key is Daniel's to create and keep offline (`node recorder/scripts/sign-release.mjs gen-release-key --out <path outside the repo>`); the first version with his key pinned is installed by hand.
- Left open (nits): the download-URL check is a prefix match (the file is still held to the signed hash); the signing script's inside-the-repo check does not follow junctions, and its key file mode does nothing on Windows; `sign` takes the version from the file name.
- Still open before the box goes into service: Daniel's release key; the Firestore TTL policy on `expireAt`; Vercel preview env vars; the remote-access lock-down review; Archive nav link and service-type names at switch-on.
