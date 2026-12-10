# Service recording: design

2026-12-10. Decisions are in `DECISIONS.md`. Evidence is in `research-capture.md`,
`research-code.md`, `research-publishing.md` and the earlier
`../2026-12-06-stage-maps/research-recording.md`. Money is in `BUDGET.md`, the order of work in
`PLAN.md`. Nothing here is built.

## 1. What it does

Every service on the calendar is recorded on 32 separate channels with nobody touching
anything. The same night the whole service is public on a page of its own with chapters, each
song the cutter is sure of is a take on its chart, and each teaching is an item of its own.
Unsure clips wait for one look by a leader. The separate channels go to cold storage overnight
and stay there for good, open to leaders and engineers. An archive finds every take of a song
and any service by date or name. The same audio feeds two podcast feeds, download buttons and
a player the main website can embed.

## 2. The parts

```
 console (Dante card) ──32 ch──► RECORDER BOX (rack, always on)
                                   capture → prune → FLAC → stereo master → MP3, chapters, peaks
                                   → find songs and teachings → manifest
                                        │ resumable uploads, device token
                                        ▼
 APP (Vercel + Firestore)  ◄── manifest ── private bucket (held clips, masters, stems → cold)
   release rule ── copy ──► public bucket (released audio only)
   pages: /archive, service page, song takes, review screen (leaders), embed, feeds
   health: recorders/{id}, recorder-watch cron, badge for leaders
```

Heavy work (ffmpeg, analysis) runs on the box, because the app's functions have no ffmpeg and
stop at 60 to 300 seconds. The app only mints upload sessions, stores records, applies the
release rule and serves pages.

## 3. Capture (the box)

- **Hardware:** a small business PC (Lenovo ThinkCentre M70q Gen 5 Tiny or equal: Intel i5,
  16 GB, 512 GB, Windows 11 Pro, Intel wired network port) by cable on the Dante switch, on a
  small UPS, set to power on after a power cut.
- **Working assumption (Daniel, 2026-12-10): a repurposed business laptop** in place of the
  bought PC. It needs a built-in wired network port, Windows 11 Pro (so about 2018 or
  newer), 8 GB or more, an SSD (500 GB, or smaller with an external SSD for older files; it
  always records to the internal drive), and a vendor battery charge cap (set to 60 to 80%).
  Set to never sleep, lid close does nothing, power on when AC returns. It sits in open air
  near the Dante switch. Its battery replaces the UPS. If the Dante network has no internet,
  Wi-Fi carries uploads and the cable carries Dante. The make and model are not known yet.
- **Audio path:** Dante Virtual Soundcard (Standard, 32x32 at 48 kHz) into Reaper, 32 mono
  24-bit WAV tracks. If two card outputs are free, the console's main mix is recorded on 31-32
  as the board mix; if not, the board mix is rendered from the channels the console sends to
  the mains (settled by booth checks 6 and 7).
- **The agent** (ours, built on the bridge's patterns and release pipeline, in `recorder/`):
  - a Windows service: heartbeat, uploader, disk guard, self-update, restarts the audio half;
  - a logon task in an auto-logged-on standard user `recorder`: starts Reaper with the service
    project and drives it by OSC on localhost.
- **Trigger:** the public `today.json`, read every 15 minutes and cached on disk. Start 20
  minutes before `startsAt`. Stop at the later of start + 2 h 30 min, or 10 minutes of silence
  on every channel after start + 60 min; hard cap 4 hours. A service with no start time uses
  the service type's default; with none, it is not recorded and the badge says so beforehand.
  Two services on one day are two recordings.
- **Files:** the agent starts new files every 15 minutes itself and writes a sidecar with the
  wall-clock time of each split, so nothing depends on Reaper's own splitting or time stamps.
  A crash or power cut costs at most the open 15-minute file.
- **Self-check** at 60 and 25 minutes before: sound card running at 32 channels, a 2-second
  test capture is not digital silence on a channel that should carry signal, Reaper answers,
  disk has room for two long services, clock within 1 second, UPS on mains. The result goes
  in the heartbeat.
- **File watchdog:** every 30 seconds while recording, each armed track's file grew. Two
  failures in a row: restart Reaper, record into new files, log the gap.
- **Console off:** the box records anyway and keeps checking. If the console never came on,
  the recording is discarded and the record says "console was off".
- **Safety copies:** the console's USB-stick stereo recorder, started by OSC if booth check 12
  shows that works; the livestream audio, which the existing cutter already ingests, as the
  last resort.
- **Windows Update:** installs on a weekday at 03:00, never within 4 hours of a service.
  Dante Virtual Soundcard is updated by hand only.

### Remote access

Tailscale for the network (outbound only, no port opened on the building's router), RustDesk
over it for the screen, because it shows the session the recording runs in without disturbing
it. Windows Remote Desktop only for admin work away from service times. Lock-down: tailnet
owned by an organisation account with two-step sign-in, two admins at most; the box is tagged
and can reach nothing else on the tailnet; Windows firewall accepts remote screen connections
only from the Tailscale range; a 20-character RustDesk password in the password manager;
BitLocker on; the built-in Administrator disabled. Never on the box: the project's
service-account key, any admin sign-in, a browser signed in to a Google account, Dropbox or
Drive sync. This part is reviewed as security work before the box goes in the rack.

### Fixing it from Claude (added 2026-12-10)

Daniel wants to diagnose and fix a recorder from his own Claude. Two layers:

- **MCP tools, admin only, for the usual faults.** Read: `get_recorder_status` (heartbeat,
  last self-check, disk, upload queue, next recording, versions) and `get_recorder_logs`
  (the last lines of the agent, Reaper and upload logs; never audio or transcripts). Act: a
  fixed list the box collects on its next poll and reports back on: run the self-check,
  restart the audio half, restart the agent, reboot, retry uploads, reprocess a service,
  update the agent, start or stop a recording. No free-form command. Reboot and restart are
  refused during a recording and in the 30 minutes before one unless he says to override.
  Every action is logged with who asked. The box still only makes outbound calls.
- **A shell for everything else:** Claude Code on Daniel's own computer, over Tailscale, into
  the Windows OpenSSH server on the box (key sign-in only, reachable from the tailnet only).
  This is full control of the box, so it is part of the lock-down review.

The MCP layer never runs arbitrary commands, so a leaked MCP sign-in cannot become a way
into the building's network.

## 3a. Two sites, two tenants (added 2026-12-10)

David Lazaroff is the main user, and Brothers Lazaroff is built together with CRC. For now
there are two recording sites: the synagogue booth and David's home studio. Gigs are out of
scope.

- **A recorder is a site.** `recorders/{id}` gains `site` (a name) and `tenants[]` (the
  tenants it may record for). The synagogue box lists both, so a Brothers Lazaroff session
  held in the room is recorded as theirs. The studio recorder lists what David wants.
- **The recording's tenant** comes from the setlist or session that started it, never from
  the box. The app refuses a manifest or an upload for a tenant the recorder does not list.
  A device that can write for two tenants is a new attack surface for Slice A's review.
- **The agent is site-neutral.** Capture is Reaper on whatever sound device the site has; the
  device, channel count and channel names are in the recorder's configuration. The synagogue
  uses Dante Virtual Soundcard; the studio uses David's own interface. Everything after
  capture (splits, upload, processing, review) is the same code.
- **Starting a recording:** the schedule (each listed tenant's `today.json`) as in section 3,
  and a **Record button** for leaders in the app, on a setlist or with none, for rehearsals
  and sessions that are on no calendar. The box picks the request up on its next poll (every
  15 seconds while idle at a site with the button on). Stop is the same button, with the
  silence rule and the 4-hour cap behind it.
- **The studio recorder is not known yet.** It depends on David's computer (Windows or Mac,
  always on or not), his interface and channel count, and whether he already records in a
  program of his own. If his computer is a Mac, the Windows service half needs a Mac
  equivalent; that is real extra work and is priced when the facts are in. Questions for
  David are in `PLAN.md` step 0.
- **Brothers Lazaroff audio is band-only by default** (`recordingRelease: members`): signed-in
  members of that tenant hear everything; a leader can release a show or a song to the
  public. No feed, no public archive page, no search-engine listing for that tenant.
- **Storage** is the same two buckets, with the tenant in every object path. Nothing of one
  tenant's is ever listed or served on the other's host.

## 4. Identity and upload

- **No Admin key on the box.** The bridge's setup-code route is not extended.
- **Pairing:** an admin creates a recorder in the app and gets a one-time code. The box
  redeems it for a random device token, stored hashed in `recorders/{id}` and kept on the box
  in the Windows credential store, readable by the service only. Deleting the recorder cuts
  the box off at once.
- **Uploads:** for each file the box asks the app for an upload session (service, kind, track,
  part, size, sha256). The app checks the token and the path, refuses to overwrite, and starts
  a Google Cloud Storage resumable session with its own credentials; the box gets only that
  session's link (valid one week, good for that one object). The box uploads in chunks,
  resumes after any break, then calls "complete"; the app checks size and hash before writing
  the record. Local files may be deleted only after that and after 4 weeks.
- **Order and timing:** stereo mix, analysis and clips straight after the service; stems
  between 23:00 and 07:00, never during a service or the 30 minutes before one.
- **What the box may call:** heartbeat, upload session, complete, manifest, its own
  configuration, and the channel names for a service. Nothing else. It never writes Firestore.

## 5. Storage

| Where | What | Class | Who reads |
|---|---|---|---|
| Public media bucket (new) | Released audio only: service MP3, song and teaching clips, chapters, peaks, the search index | Standard | Anyone, straight from the bucket |
| Private bucket (new) | Held clips, FLAC masters of the stereo mix, stems as FLAC | Stems and masters written as Coldline, to Archive after a year | The app's server; leaders and engineers through short-lived signed links |
| The box | Raw WAV for 4 weeks after a verified upload | local disk | nobody |

- Release copies a clip from private to public. An unreviewed clip is never at a public
  address. Taking something down deletes the public object.
- Public audio has a name that includes a hash of its content and is cached for a year; a
  re-cut or a remix gets a new name.
- Every public link goes through `centralreform.live/media/<id>.mp3`, a small cached redirect
  to the bucket. Bytes never pass through a function, and the files can move to cheaper
  storage later without changing a feed or an embed.
- The existing clips under `recordings/` keep working through the present route. Moving them
  to the public bucket is a later clean-up, not part of the first build.
- Channels that carry no signal for a whole service are not uploaded; the service record
  lists them. Every channel that carried anything is kept for good.

## 6. Data model

New, all with `orgId`, written by the server only:

- `recorders/{id}`: name, token hash, version, last heartbeat, last self-check, free disk,
  upload queue, state. Read by leaders and engineers.
- `service_recordings/{id}`: `setlistId` (may be absent), `eventDate`, `serviceType`, `name`,
  wall-clock start and end, state (`recording`, `uploaded`, `processed`, `released`,
  `stems_stored`, `failed` with a reason), the mix in use (`board` or `remix`) with its
  objects and measured loudness, `channels[]` (number, name, input id, kept or dropped, peak
  level), `chapters[]` (start, title, kind, setlist row id), counts of items live and held.
  Public read once released.
- `service_recordings/{id}/stems/{n}`: one per kept channel: object, size, hash, storage
  class. Leaders and engineers only (`atLeast(org,'bl') || se(org)`; the engineer is the
  existing `soundEngineer` flag, no new role).

Changed, additively:

- `recordings/{id}` gains `kind` (`song`, `teaching`; absent means song),
  `serviceRecordingId`, `trackId` (the setlist row, so a past setlist shows that service's own
  take), and for a teaching `speaker` and `teachingKind` (`sermon`, `bnei_mitzvah`, `short`).
  `source`, `ingestKey`, `status` and `featured` keep their meaning, so `list_recordings`, the
  Rehearse page and the featured rule work unchanged.
- Setlists and rows are not changed. Nothing Overlays reads is renamed.
- A feature switch `serviceRecordings`, on for both tenants from the first slice (section 3a).
- A per-tenant setting `recordingRelease`: `auto` for CRC (confident items go public the same
  night), `members` for Brothers Lazaroff (nothing is copied to the public bucket until a
  leader releases it; no feeds and no public archive pages).
- Channel names come from the service's final stage plan (`inputList`, as the desk plan does)
  and are frozen onto the service record at recording time. With no plan, the house patch
  names are used; with neither, "Channel 7".

Transcripts stay on the box and out of git and Firestore (the no-liturgical-text rule).
Chapter titles are row titles and kinds, which the repo already holds.

## 7. After the service (on the box)

1. Drop silent channels; encode the rest to FLAC; measure per-channel level each second.
2. Make the stereo master (board mix), keep it as FLAC without normalising, measure loudness.
3. Find the parts, from four signals that a stereo mix never had:
   - **channel activity:** band channels on = music; the lectern or rabbi channel on with the
     band quiet = talk. This fixes the cutter's two known failures (talk over a keyboard pad,
     and unheard sung Hebrew);
   - **overlay cues:** wall-clock times of liturgical moments, fetched by the app from
     Overlays straight after the service (it keeps them 14 days) and handed to the box;
   - **the setlist in order**, with the existing alignment and its out-of-order pass;
   - **a transcript** of the vocal and lectern channels only, for titles and for teachings.
     First choice is a small Whisper model on the box overnight; if that is too slow or too
     poor in Hebrew, a hosted service on those channels only (cents per service).
4. Teachings: lectern speech of 4 minutes or more with no band and outside any prayer cue is
   a main teaching; 45 seconds to 4 minutes is a short teaching. On a B'nai Mitzvah the long
   ones are speeches. Titles default to the kind and the date; the speaker comes from the
   service's own record, never guessed from the voice.
5. Score each boundary. Confident items are marked live, the rest held, with the same bars as
   today (0.70 with a setlist) until real services say otherwise.
6. Encode: one MP3 per service (128 kbps, constant rate, -16 LUFS by a single gain, never a
   compressor), chapters inside it; one MP3 per clip; waveform peaks for the review screen.
7. Send the manifest. The app writes the records, copies confident items to the public
   bucket, picks a featured take only for a song that has none, rebuilds the search index.

The whole service and its chapters publish even when every clip is held: chapters name what
the cutter believes, and a leader's correction moves them.

## 8. What people see

- **Service page** (`/archive/s/<id>`, public): name, date, who led; one player for the whole
  service with chapters; the songs in setlist order, each with its take and a link to the
  chart's other takes; the teachings; download buttons for the service and each item.
- **Archive** (`/archive`, public): services newest first, filter by year and kind, and one
  search box over service names, dates and song titles. Dense rows, no artwork.
- **Song takes** (`/archive/song/<songId>`, public; also reached from the chart and the
  Rehearse page): every take, newest first, the featured one marked. Leaders can change the
  featured take here. One persistent player, so switching takes is instant.
- **A past setlist** shows that service's own take on each row and a link to the service page.
- **Review screen** (leaders): one waveform of the service with the proposed regions; held
  items first; drag an edge, rename to another row or chart, release or hide. One screen per
  service, about five minutes.
- **Stems** (leaders and engineers, on the service page when signed in): channel list with
  names and levels, download one channel or all for a time range.
- **Recorder status** (leaders and engineers): last heartbeat, last self-check, next
  recording, upload queue. A badge on leaders' screens when a check fails or the heartbeat is
  stale before a service. No messages are sent. Nothing appears on the musicians' iPads, and
  nothing under `/perform` imports any of this (the existing guard test stays).
- **MCP:** `list_service_recordings`, `get_service_recording`, and the existing recording
  tools extended, so Daniel can ask Claude for "the takes of Lecha Dodi" or "last Friday".

Search is one small JSON index per tenant, rebuilt on each release and searched in the
browser (MiniSearch), with spelling variants folded (Lecha, L'cha, Lekha; Hebrew script) by
the same consonant-skeleton rule the cutter uses plus a short list of aliases. No search
service to pay for.

Public pages are added to the public prefixes, the sitemap and the robots list, and are open
to search engines, following "anyone can listen" and the err-public rule. Pages are per host
and never cached across tenants.

## 9. Outlets

- **Two podcast feeds:** Services (whole services with chapters) and Teachings (one episode
  per main teaching; short teachings stay on the site). Songs are not in a feed. Episode ids
  are minted once and never change. Feeds are public routes, cached, one set per tenant.
  Listing them in Apple and Spotify is Daniel's to do, from accounts in the congregation's
  name; show names and artwork are his.
- **Downloads:** a button per service and per item, by a link that tells the browser to save.
- **Main website:** an `/embed/...` page per service, per teaching, and a "latest" page, in an
  iframe that only `centralreform.org` may frame, plus a copy-paste snippet.

## 10. Later, designed for now

- **Template remix:** a Reaper project generated per service from a fixed template keyed to
  channel names, rendered on the box. It is shown beside the board mix; switching a service to
  the remix makes new files under new names and leaves the feed ids alone. A changed patch
  fails loudly, never quietly.
- **Back catalogue:** the dated YouTube services and Dropbox mixes become `service_recordings`
  with a stereo mix and no stems, through the same processing minus the channel signals.
- **Album tools:** takes of a song side by side with ratings; 6 to 8 stem groups played in
  sync in the browser; export of named stems with a generated Reaper project and markers. The
  stems subcollection, the frozen channel names and the row link are what make these possible.
- **The bridge on the box:** the always-on box can later run the bridge core, which ends the
  "studio PC is off" problem for wedge control. Not part of this project.

## 11. Risks

| Risk | Answer |
|---|---|
| The sound card and Reaper do not come up on their own after a cold boot, every time | Booth check 11 (ten cold boots) before anything else is built on it; the self-check and the badge catch a bad boot an hour ahead; stereo safety copies |
| Channel numbers on the card differ from console channel numbers | Booth checks 5 and 6; the mapping is stored on the recorder's configuration, not assumed |
| The building's upload speed is low | Stems go overnight; at 10 Mbps one service takes about 2 hours. Booth check 14 |
| The cutter is one song off early in a B'nai Mitzvah | Channel activity and cues replace guesswork; out-of-order title hits force a hold; the review screen |
| Podcast apps do not follow the media redirect | Test with a private feed before the feeds are announced; fall back to bucket links in the feed |
| Bandwidth bills from scrapers | A billing alert from day one; the redirect lets files move to free-egress storage |
| A stolen box | BitLocker; a revocable token that can only upload; no keys on it |
| Rights for public music audio | Daniel's decision stands. The JLicense question in writing is still worth sending; it is his to send |

## 12. Open for Daniel (not blocking the plan)

1. The purchases in `BUDGET.md` (about $1,080).
2. Who runs `BOOTH-CHECKLIST.md`, checks 1 to 8 first.
3. Podcast show names, artwork, and whether B'nai Mitzvah students are named in episode
   titles. Needed only when the feeds are built.
4. Who administers centralreform.org, for the embed.
5. David's studio: the facts in `PLAN.md` step 0, and any purchase they lead to.
