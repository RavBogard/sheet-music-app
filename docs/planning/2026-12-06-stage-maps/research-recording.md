# Research: automatic service recording, song clips, publishing and album workflow

Date: 2026-12-06. Research only: no code was changed.

How to read the labels:

- **[code]**: read from this repo at `origin/master` (`d2141f6f`, 2026-11-30).
- **[sourced]**: from a web page; the URL follows the claim. Prices are list prices seen in December 2026 unless a date is given, and they change.
- **[inference]**: my own reasoning or arithmetic. Check before relying on it.
- **UNVERIFIED**: a claim I could not confirm on a primary page.

Nothing in the rights sections is legal advice.

## 0. Summary and recommended pipeline

Top findings:

1. **The app already has the song-clip half.** Clips, a featured take per song, a public Rehearse page, MCP tools and a working setlist-ordered cutter exist. What is missing is a "service recording" object, stems, an in-app review screen, and "this service's take" on a past setlist. (Section 1)
2. **Nothing in the current upload or serving path fits multitrack.** The cap is 200 MB per file, and the public file route loads the whole object into a function for each request. One service is about 25 GB raw. Big files must go from the recorder straight to a bucket and be served from the bucket. (Section 1.7)
3. **The studio PC is switched off between services**, so the recorder must be an always-on machine. The bridge PC cannot be it as things stand. (Sections 1.6, A.5)
4. **The cutter's known failures are the ones multitrack fixes.** On a stereo mix it cannot tell talk over a keyboard pad from a song, and Whisper skips sung Hebrew. Separate channels answer both directly. (Sections 1.4, C.1)
5. **The overlay cue log is a ready-made marker source.** It records the time and liturgical position of every graphic shown, and setlist rows carry the same positions. It is kept only 14 days, so it must be fetched after each service. (Section C.2)
6. **Storage is cheap if stems go cold.** A year of pruned FLAC stems is about 1 TB: roughly $1 to $8 a month depending on class and vendor. (Section B)
7. **YouTube cannot swap the audio of a published video.** A remix is a new upload. (Section E)
8. **Rights are the open risk for public audio.** JLicense is the relevant licence and names "streaming or storing recordings of services", but coverage of a public on-demand audio archive needs its written answer. Secular covers sit outside it. Not legal advice. (Section D.4)

Recommended pipeline:

1. **Capture:** Dante Virtual Soundcard + Reaper on an always-on recorder PC (about $110 in licences). A small agent reads the app's `today.json`, starts recording 20 minutes before each service, stops on a time cap or sustained silence, and records WAV per track in short split files. Pre-service self-check and a file-growth watchdog. Stereo fallback: the livestream audio, which the cutter already ingests.
2. **After the service, on the recorder:** drop unused channels, convert to FLAC, compute per-channel levels, make the stereo mix (board mix first; a Reaper template render later), waveform peaks and a proxy.
3. **Upload:** stereo and analysis data first, stems overnight. Stereo and clips go to the existing bucket (hot, public, served directly). Stems go to a second private bucket that ages to cold storage. Raw files stay on the recorder for a few weeks.
4. **Segment and match:** channel activity + overlay cues + transcript of the vocal and lectern channels + chroma match against earlier takes, aligned to the setlist in order, with a confidence per boundary.
5. **Review:** one waveform page per service with draggable regions, least-sure rows first. Accepting attaches each clip to its setlist row and service.
6. **Release:** normalise to -16 LUFS; per-service public page with chapters; optional podcast feed; a per-song rights flag that can hold a song back.
7. **Album:** a per-song page of every take with ratings and position-matched A/B; 6 to 8 pre-mixed stem groups in the browser; export a zip of named stems with a generated Reaper project and markers.

Suggested order of work: capture and storage first (every week not recorded is lost), then the review screen and "this service's take", then release, then the album views.

## 1. What exists today (from the code)

### 1.1 Data model

- **[code]** One Firestore collection, `recordings/{id}` (`src/types/models.ts`, `Recording`). Fields: `orgId`, `songId` (optional link to a song; in this app a row's `songId` is the chart's file id), `title`, `fileName`, `mimeType`, `storagePath`, `notes`, `createdAt`, `createdBy`, `status` (`live`, `held`, `hidden`; absent means live), `featured`, `source`, `ingestKey`, `tempo`.
- **[code]** `source` (`RecordingSource`) is the clip's provenance: `file`, `serviceDate` (YYYY-MM-DD), `startSec`, `endSec`, `mix`, `confidence` (0..1), `setlistId`, `folder`.
- **[code]** `tempo` (`RecordingTempo`) is the clip's detected bpm with a confidence, written by `scripts/recordings/tempo.py` (librosa). The ops tool `apply_recording_tempos` writes confident tempos into empty bpm fields only.
- **[code]** A recording belongs to a **song**, not to a setlist row. Each song shows one **featured** take (`src/lib/recordings/featured.ts`: explicit `featured` flag, then matcher confidence, then newest). The design ruled out a per-row choice of take and put no recording field on setlist rows, because the overlays app reads those rows (`docs/planning/2026-11-01-recordings/DESIGN.md`).
- **[code]** Firestore rules: members read their own tenant's recordings; all writes are server-only (`firestore.rules`, `match /recordings`).
- **[code]** There is no object for a whole service recording. The full-service file is only named in `source.file`; it is not stored in the app.

What this means for the new goals:

- **[inference]** Goal 3 ("from a past setlist, play exactly that performance") is half there. Every ingested clip already carries `source.setlistId` and `source.serviceDate`, and `list_recordings` filters by `setlistId` and `serviceDate`. But the Rehearse page shows the song's featured take, which may be from another date. A "this service's take" lookup (recordings where `source.setlistId` equals this setlist and `songId` equals the row's song) needs no schema change. A row that repeats a song within one service would need a row id in `source`.
- **[inference]** Goal 6 (all versions of a song) is also half there: all takes of a song are stored, and non-featured ones are just not shown. Missing: a per-take rating, notes for comparison, key, personnel, and a link to stems.
- **[inference]** New objects needed: a **service recording** (one per service: stereo mix, the multitrack set, start wall-clock time, channel list, markers, review state) and a **stem set** per clip or per service. The clip should point at its service recording.

### 1.2 Upload path

- **[code]** Browser uploads go straight to Storage. `POST /api/recordings/upload-url` signs a v4 PUT bound to the exact size and Content-Type and writes a pending record in `recording_uploads/{id}`. `POST /api/recordings/upload/complete` checks the stored object and creates the `recordings` doc. Band leaders and admins only.
- **[code]** Size cap: **200 MB** per file (`src/lib/recordings/upload-policy.ts`). Types: mp3, m4a, aac, wav, ogg, webm, flac, aiff.
- **[code]** The reason for the direct upload is in the code comment: Vercel refuses request bodies over **4.5 MB** before the function runs.
- **[code]** The signed PUT is a single request (not a resumable session), must start within 15 minutes, and one person may have 5 open uploads. An hourly sweep removes abandoned uploads.
- **[code]** The ingest script (`scripts/recordings/publish.ts`) uploads clips with the Admin SDK from a PC, outside Vercel, with an idempotency key (`ingestKey` = sha1 of folder, file, start, end, songId).

### 1.3 Storage layout

- **[code]** One Firebase Storage bucket. Recordings are flat: `recordings/{recordingId}.{ext}` (`getRecordingStoragePath`). Charts are under `library/`.
- **[code]** The nightly `storage-backup` cron mirrors chart bytes to a Google Drive shared drive. It walks `library_index`, so recordings are not in that backup.
- **[code]** Volume so far is tiny: the design estimated about 1.5 GB for the whole clip archive; the first batch was 14 files, 44.9 MB; the state file later counts 51 recordings.

### 1.4 Clip-cutting flow

- **[code]** It is a set of local scripts in `scripts/recordings/`, run on Daniel's PC by an AI assistant, not a server job. Inputs so far: Dropbox folders of finished stereo mixes (about 180 MB MP3 or 1.3 GB WAV per service) and YouTube stream audio (`yt.py`, via yt-dlp).
- **[code]** Steps (`cut.py`): decode to 16 kHz mono; per-second "music-likeness" from the low-energy-frame ratio; Whisper large-v3 words with timestamps (`transcribe.py`, faster-whisper on the PC's GPU, about 8 to 19 times real time); ffmpeg `silencedetect` gaps; candidate blocks; then dynamic-programming alignment of blocks to the setlist's rows in order, allowing skips, with an out-of-order pass for clearly sung titles.
- **[code]** Confidence = 0.55 title evidence + 0.20 duration fit + 0.10 music. At 0.70 or more a clip goes live; below it is held. Order alone tops out at 0.30 to 0.45, so an order-only placement is always held.
- **[code]** Clips are encoded as 128 kbps MP3 with 0.4 s fades (`encode.py`).
- **[code]** Review is by hand on a one-off page (a published artifact) where Daniel answers per clip; an admin script applies the answers.
- **[code]** Measured results in `docs/planning/2026-11-01-recordings/STATE.md`:
  - Shir Shabbat 2026-06-19: 4 live, 9 held, 31 dropped. Several were one song off.
  - A B'nai Mitzvah stream: the cutter ran one song early through the first half, and most starts were 10 s to 2 min early. Unlisted songs push the alignment one row off.
  - Whisper hears most spoken English, but skips most sung Hebrew.
  - Talk over a keyboard pad is common and defeats the music-or-speech measure on a stereo mix.
  - Songs often run into each other or into talk, so silence gaps alone cannot cut.
- **[inference]** These are exactly the failures that per-channel activity from the multitrack and live markers would fix. On a stereo mix the cutter cannot tell "rabbi talking over a pad" from "band playing"; with separate tracks, the lectern microphone and the drum and bass channels answer it directly.

### 1.5 Public playback

- **[code]** `/rehearse/[id]` (and `/rehearse/[id]/track/[trackId]`) is public like Perform. It lists the setlist's song rows in order, each with its featured take. `/listen/[id]` redirects there. Nothing under `/perform` may import the player (a test enforces it).
- **[code]** The player is a plain `<audio preload="none">` element pointing at `/api/recordings/file/{id}` (`RecordingPlayer.tsx`). One plays at a time.
- **[code]** `GET /api/recordings/file/[id]` is public with a rate limit. It reads the doc, then **downloads the whole object into memory** (`downloadFromStoragePath` calls `file.download()`), and slices the requested byte range out of the buffer (`src/lib/http/byte-range.ts`). It sets `Cache-Control: public, max-age=86400, s-maxage=604800`.
- **[code]** MCP: `list_recordings` (by song, setlist, service date or status) and `update_recording` (feature, hide, hold, reattach to another song), plus `apply_recording_tempos`.

### 1.6 The bridge and the studio PC

- **[code]** The Electron bridge (`bridge/`) speaks OSC to the X32 for monitor mixes (bus and matrix faders, send levels, names, `/xremote`). It has no recorder, no meter subscription and no transport control today.
- **[code]** It already knows the service schedule: `bridge/src/auto-snapshots.ts` reads the public `today.json` every 15 minutes and acts 2 hours after each service's `startsAt`. The server side has the same schedule (`loadServiceSchedule`).
- **[code]** A Windows scheduled task restarts the bridge if it dies (`bridge/watchdog/`).
- **[code]** Important for automation: the cron comment in `src/app/api/cron/service-mix-snapshot/route.ts` says the studio PC "is switched on before each service and off after it", so jobs on that PC often never run. A recorder that depends on a person powering a PC is not "nobody touching anything".

### 1.7 What would not scale to multitrack

- **[inference]** **File size.** One 90-minute service at 32 channels, 48 kHz, 24-bit is about 24.9 GB of WAV (arithmetic in section B). The app's cap is 200 MB per file and its upload is one non-resumable PUT from a browser. Even one 90-minute mono track is 778 MB as WAV.
- **[code] + [inference]** **Serving.** The file route buffers the entire object in the function for every range request. That is fine for a 4 MB clip. A 90-minute stereo MP3 at 128 kbps is about 86 MB, and at 200 MB the function downloads 200 MB to answer each seek. Anything larger than clips should be served from the bucket directly (a public object or a signed URL, or a CDN in front of the bucket), not through a Vercel function. The cache header helps only if the CDN stores the response; large and partial responses may not be cached (check Vercel's cacheable-size limit).
- **[inference]** **Compute.** Decoding, loudness, transcription and alignment of a 90-minute multitrack cannot run inside a Vercel function (the MCP route here runs with `maxDuration = 60`). Today's cutter already runs on a PC for this reason. The new pipeline needs a worker: the recording computer itself, or a cloud job.
- **[inference]** **Storage cost and layout.** The bucket is flat and all in one storage class. Stems should live in a separate bucket or prefix with its own lifecycle rule (cold class or another provider), outside the public route's `recordings/` path check, and outside any backup job that copies everything.
- **[inference]** **Data model.** Song-level featured takes do not express "this row, this service" or "these 24 stems belong to this take".
- **[inference]** **Review.** A one-off artifact page per batch works for a backfill. A weekly unattended flow needs a permanent review screen in the app.

## A. Unattended multitrack capture

### A.1 Getting 32 channels off the console

| Route | What it is | Notes |
|---|---|---|
| Dante card + Dante Virtual Soundcard (DVS) | The computer joins the Dante network and sees 64x64 channels at 48 kHz as an ASIO or WDM device | **[sourced]** Single-machine licence $49.99, works offline for good; transferable about $80 to $100 (pages disagree); DVS Pro $124.99 a year is not needed for 32 channels. https://www.getdante.com/products/software-essentials/dante-virtual-soundcard/compare |
| Dante Via | Routes per-application audio | **[sourced]** 16 channels per application; not meant for 32-track recording. https://www.audinate.com/dante-via |
| AES67 | Open interoperability mode | **[sourced]** The card's firmware sheet says AES67/Ravenna needs a separate connection manager (RAV2SAP). No gain here. https://cdn.mediavalet.com/aunsw/musictribe/xfrmEUV6qkKEyHodVffBcQ/jM48KklO-0K2HMs3-dheoA/Original/X-DANTE-KT_DN32-DANTE_Firmware_v4.0.pdf |
| X-USB card | 32x32 USB audio straight from the console to one computer | **[inference]** Simple and clockless, but the X32 has one expansion slot (widely known; UNVERIFIED on a primary page), so it replaces the Dante card, and the computer must sit within USB reach of the console. |
| X-Live card | Records 32 tracks to SD cards inside the console; also a USB interface | See A.4. Also replaces the Dante card. |

- **[sourced]** DVS keeps running after its control panel is closed and after a reboot. https://www.audinate.com/learning/faqs/do-i-need-to-start-dante-virtual-soundcard-each-time-i-wish-to-use-it
- **[sourced, anecdote]** One user had to reselect the Dante device after a restart. https://forum.dataton.com/topic/67718-watchpoint-sound-issue/ Audinate does not document running with nobody logged in. **[inference]** Plan on Windows auto-login plus a startup task, and test several cold boots.
- **[inference]** The card carries 32 channels, and normally those are the 32 inputs. The stereo board mix is not among them unless two card outputs are patched to Main L/R (X32 firmware 4.0 has per-channel "User Out" patching; UNVERIFIED here). If fewer than 31 inputs are in use, patch the main mix to card outputs 31 and 32 so the board mix is recorded in the same files, sample-aligned.

### A.2 Recorder software

| Option | Automation | Cost | Assessment |
|---|---|---|---|
| **Reaper** | Command line, Lua startup script, OSC, built-in web remote | **[sourced]** $60 discounted licence; non-profits qualify; 60-day full evaluation. https://www.reaper.fm/purchase.php | Best fit. See below. |
| Waves Tracks Live 2.0 | Built for live capture and virtual soundcheck; no documented unattended scheduling found | **[sourced]** $49 since September 2026, no longer free; 128 channels. https://sonicstate.com/amped/2026/09/23/waves-introduces-tracks-live-20/ | Fine for a person at the desk. Remote control is UNVERIFIED. |
| Ardour | OSC transport (`/transport_play`, `/rec_enable_toggle`) | Free source; paid builds | **[sourced]** OSC must be enabled by hand; Lua cannot receive OSC. https://manual.ardour.org/using-control-surfaces/controlling-ardour-with-osc/osc-control/ Dante on Windows is UNVERIFIED. |
| ffmpeg | Scriptable | Free | **[sourced]** No ASIO input; DirectShow sees WDM devices only. https://trac.ffmpeg.org/ticket/9408 Not suitable for 32 channels of DVS on Windows. |
| Custom recorder (python-sounddevice + ASIO) | Fully scriptable | Free | **[sourced]** ASIO works with the pip build when `SD_ENABLE_ASIO` is set. https://python-sounddevice.readthedocs.io/en/0.5.1/installation.html **[inference]** Possible, but then crash handling and file recovery are ours. Keep as a later option. |
| Boom Recorder, jack_capture, timemachine | Mac or Linux | | Not researched (UNVERIFIED). |

Reaper details:

- **[sourced]** Command line: `-nosplash`, `-noactivate`, `-nonewinst`, `-ignoreerrors`, `-cfgfile`; a script can be passed with the project (`reaper.exe project.rpp script.lua`, since 6.80). There is **no** record-on-launch flag. https://github.com/ReaTeam/Doc/blob/master/REAPER-CLI.md
- **[sourced]** A `__startup.lua` in the Scripts folder runs at launch. https://reaper.blog/2021/03/startup-actions
- **[sourced]** The script API has `CSurf_OnRecord`, `CSurf_OnStop`, `GetPlayState`, `Main_OnCommand`. https://www.cockos.com/reaper/sdk/reascript/reascripthelp.html Action 1013 is "Transport: Record" by forum report (UNVERIFIED; check the Action List).
- **[sourced]** OSC control with a pattern file, and a built-in web interface (default port 8080). https://reaper.fm/sdk/osc/osc.php The `/_/1013` web URL form is UNVERIFIED.
- **[sourced]** "Start new files every N MB" switches files without a gap in most cases. https://www.cockos.com/wiki/index.php/Preferences_Audio_Recording
- **[sourced]** `-renderproject file.rpp` renders with the project's saved settings and exits, which gives a scripted offline bounce. https://github.com/ReaTeam/Doc/blob/master/REAPER-CLI.md
- UNVERIFIED on fetched pages: recording straight to FLAC or WavPack (Reaper does offer both from general knowledge), RF64 for files over 4 GB, writing a Broadcast WAV time reference, and recovery of partial files after a crash. One report describes WavPack files from a power cut that would not open. https://hydrogenaud.io/index.php/topic,126911.0.html
- **[inference]** Record plain WAV, one mono file per track, split every 10 to 15 minutes. A crash or power cut then costs minutes, and a truncated WAV is repairable. Convert to FLAC afterwards, not during recording.

### A.3 Hardware recorders

| Device | Status and price | Notes |
|---|---|---|
| JoeCo BlackBox BBR64-Dante | **[sourced]** about $5,493. https://daleproaudio.com/products/joeco-bbr64-dante-blackbox-64-track-digital-recorder-with-dante | Remote by iPad app or remote module. A schedule or timer and network file transfer are UNVERIFIED. |
| Tascam DA-6400 + IF-DA64 Dante card | **[sourced]** card about $1,329 to $1,599 (https://markertek.com/product/tcm-if-da64/tascam-if-da64-dante-card); recorder $4,000 to $5,800 across listings (UNVERIFIED) | Scheduling UNVERIFIED. |
| Sound Devices 970 | **[sourced]** no longer available. https://www.adorama.com/sd970.html | |
| Cymatic uTrack24, uTrack-X32 | **[sourced]** no longer available; the company reportedly closed. https://www.adorama.com/cyutrackx32.html https://www.gearnews.com/cymatic-audio-closes-what-options-exist-for-playback-techs | Avoid. |
| Zoom, Allen & Heath | Not researched | |

- **[inference]** A hardware recorder is very reliable at recording, but it is $5,000 or more, and none was confirmed to start by schedule or to hand files to a network share. It solves the easy half and leaves the "files arrive in the app by themselves" half open. Not recommended.

### A.4 The console's own recorders

X-Live card. Facts are from Patrick Maillot's unofficial OSC document (linked from https://sites.google.com/site/patrickmaillot/x32) and Drew Brashler's file-handling page (https://drewbrashler.com/2017/behringer-x-live-file-handling/), both **[sourced]** but unofficial.

- 8, 16 or 32 channels, 32-bit multichannel WAV, in takes of up to 4 GB (about every 11.7 minutes at 32 channels) inside a session folder. Up to 24 hours and 100 sessions per card.
- Two SD slots; recording continues on the second card when the first fills. FAT32 only; 32 GB is the documented size (some listings say 64 GB).
- **[inference]** 32 channels x 48 kHz x 4 bytes is 6.1 MB a second, about 33 GB for 90 minutes. One service fills a 32 GB card.
- OSC transport: `/-stat/urec/state` with 0 stop, 1 pause, 2 play, 3 record. `/-action/addmarker` adds a marker. `/-urec/sd1info`, `/-urec/sessionmax` and error states ("SD card full", "Drop outs detected") can be read. The bridge could drive all of this.
- Getting files off: no USB card-reader mode or network access was found. **[inference]** Someone pulls the SD card after every service, which fails the "nobody touches anything" goal. It also takes the Dante card's slot.
- Price not retrieved (UNVERIFIED).

USB stick stereo recorder on the console's front panel:

- **[inference, from general knowledge of the X32 OSC protocol; UNVERIFIED]** The built-in two-track recorder writes a stereo WAV of a chosen source to a USB stick and has an OSC transport (`/-stat/tape/state`). The bridge could start it for every service as a last-ditch stereo copy. Files still need a person to collect them, so it is insurance, not a workflow.

### A.5 Triggering, pre-roll and safeguards

- **[code]** The schedule already exists: `today.json` carries each service's `startsAt`, and both the bridge and the server read it.
- **[code]** The studio PC is off between services. **[inference]** The recorder must be a machine that is always on, or one that powers itself on (BIOS "power on after AC loss" plus a wake timer, or Wake-on-LAN from an always-on device). The existing Dante recording computer or a small dedicated PC fits. The bridge PC does not, unless its power habit changes.
- **[inference]** Recommended trigger design, in order of authority:
  1. **Schedule.** A small agent on the recorder reads `today.json`. It starts Reaper recording 20 minutes before `startsAt` and stops 3 hours after, or earlier after 10 minutes with every channel silent once the service is an hour old. Pre-roll is free: disk is cheap, and leading silence is trimmed later.
  2. **Signal.** If instrument channels carry signal outside any scheduled window (a rehearsal, a funeral, a concert not in the app), record anyway and file it as "unscheduled". The agent can read levels from its own Dante inputs; the X32 also publishes meters over OSC (UNVERIFIED here).
  3. **Manual.** A record and stop button in the app for leaders, sent to the agent the way monitor commands reach the bridge today.
- **[inference]** Safeguards. The repo's rule is that reliability comes from self-healing and pre-service checks, not alerts during a service, so:
  - One hour before each service the agent checks: Dante device present, all expected channels subscribed, clock locked, free disk for two services, Reaper answering. It writes a heartbeat document; the existing `bridge-watch` cron pattern can flag a missing heartbeat while there is still time.
  - During recording a watchdog checks every 30 seconds that files are growing and at least one channel is above the noise floor. If not, it restarts Reaper and records again; split files limit the loss.
  - The stereo fallback already exists at no cost: the YouTube stream audio, which the current cutter can ingest (`yt.py`). If the multitrack is missing, the service still gets clips; only stems are lost.
  - Never delete local files until the upload is verified by checksum.

### A.6 Clock and alignment with the livestream

- **[inference]** Keep it simple: the agent stores the wall-clock start time (the PC synced by NTP) with the first sample, in a sidecar JSON. That maps overlay cue times and any marker taps onto the recording within about a second.
- **[inference]** For sample-level alignment to the video, cross-correlate the recorded board mix against the stream's audio. Tools exist: `audio-offset-finder` (BBC, Apache-2.0, https://pypi.org/project/audio-offset-finder/0.5.1) and `syncstart` (MIT, https://github.com/rpuntaie/syncstart/). **[sourced]** Both find one constant offset and do not correct drift.
- **[sourced, anecdote]** Separate clocks drift; half a second over 80 minutes was reported. https://ffmpeg.org/pipermail/ffmpeg-user/2018-May/039673.html **[inference]** Measure the offset near the start and near the end, and stretch by that ratio, or align song by song (drift inside one song is a few milliseconds).
- **[inference]** LTC on a spare channel is the broadcast answer and is not needed here.

### A.7 Recommendation

- **Primary: DVS + Reaper on an always-on recorder PC, driven by a small agent that follows the app's schedule.** About $110 in licences. It keeps the Dante network, needs no new hardware if the current recording computer can stay on, and every part is scriptable. Reaper is also the render engine for rough mixes and the target of the album export, so one tool serves three goals.
- **Fallback: the livestream audio for the stereo record** (already supported by the cutter), plus optionally the console's USB stereo recorder started by the bridge. There is no cheap second multitrack path while the Dante card holds the slot; a second DVS recorder on another PC is the only one, and it is probably not worth it.
- Not recommended: X-Live as the main recorder (a person must carry SD cards, and it displaces Dante); hardware recorders (cost, and no confirmed scheduling or network transfer).

## B. File sizes and storage

### B.1 Sizes

**[inference]** Arithmetic:

- One mono track, 48 kHz, 24-bit: 48,000 x 3 = 144,000 bytes a second. 90 minutes (5,400 s) = 778 MB.
- 32 tracks: 4,608,000 bytes a second = 16.6 GB an hour. 90 minutes = **24.9 GB** (23.2 GiB). A 2-hour Shabbat morning = 33.2 GB.
- Stereo mix: 1.56 GB as WAV for 90 minutes; about 86 MB as 128 kbps MP3.
- A classic WAV file stops at 4 GB (**[sourced]** https://en.wikipedia.org/wiki/RF64). A 32-channel interleaved file hits that in 15.5 minutes, which is one more reason for one mono file per track.
- FLAC: **[sourced, anecdotal]** about half the size for typical audio, and near nothing for silence. https://jefftk.com/p/compressing-dance-recordings-with-flac https://www.sweetwater.com/insync/free-lossless-audio-codec-flac/ No source for live multitrack; measure one real service.

| Per 90-minute service | Size |
|---|---|
| 32-track WAV | 24.9 GB |
| 32-track FLAC, nothing pruned (about 50%) | about 12.5 GB |
| FLAC, unused channels dropped (assume 20 live channels at 55%) | about 8.6 GB |
| FLAC stems of the songs only (songs are roughly 45% of a service) | about 3.9 GB |
| Stereo mix FLAC + MP3 + per-song MP3 clips | about 1.1 GB |

- **[code]** The "songs are under half of a service" figure comes from this repo's timeline pass: a typical Shabbat morning is about 2 hours with about 40 minutes of setlist songs.
- **[inference]** Pruning rule: drop a channel for the whole service if its level never rises above its noise floor by 10 dB for 5 seconds. Keep the list of dropped channels in the service record.

| Per year | 2 a week (104) | 2.5 a week (130) | 3 a week (156) |
|---|---|---|---|
| 32-track WAV | 2.6 TB | 3.2 TB | 3.9 TB |
| FLAC, nothing pruned | 1.3 TB | 1.6 TB | 1.9 TB |
| FLAC, pruned | 0.9 TB | 1.1 TB | 1.3 TB |
| FLAC song stems only | 0.4 TB | 0.5 TB | 0.6 TB |

### B.2 Where to keep it

| Store | Price | Egress | Catches | Source |
|---|---|---|---|---|
| Backblaze B2 | $6.95 per TB-month | Free up to 3x stored, then $0.01/GB | None; first 10 GB free | https://www.backblaze.com/cloud-storage/pricing |
| Cloudflare R2 | $15 per TB-month | Free | Infrequent Access is $10 with $0.01/GB retrieval and a 30-day minimum | https://developers.cloudflare.com/r2/pricing/ |
| Wasabi | $7.99 per TB-month | Free within fair use | 90-day minimum; 1 TB minimum charge | https://wasabi.com/pricing |
| GCS Standard (us-central1) | $20 per TB-month | About $0.12/GB to the internet (UNVERIFIED), 100 GiB a month free | None | https://cloud.google.com/storage/docs/storage-classes |
| GCS Nearline / Coldline / Archive | $10 / $4 / $1.20 per TB-month | Same, plus retrieval about $0.01 / $0.02 / $0.05 per GB (UNVERIFIED) | Minimum 30 / 90 / 365 days | same page |
| Google Drive, Workspace for Nonprofits | No cost; 100 TB pooled for the organisation | n/a | Not object storage; per-day upload caps (UNVERIFIED) | https://support.google.com/nonprofits/answer/15503706 |
| Dropbox Business | $15 to $24 per user-month; pooled storage figures conflict (UNVERIFIED) | n/a | Per-seat cost | https://blog.internxt.com/dropbox-pricing/ |
| Synology NAS | 2-bay about $300, 4-bay about $400 to $450, plus drives (**[inference]** $800 to $900 for a 2-bay with two 8 TB drives) | n/a | Someone must own it | https://tech.yahoo.com/computing/articles/synology-nas-systems-getting-more-164448691.html |

- **[sourced]** Firebase Storage is GCS underneath and bills at GCS prices on the Blaze plan. https://firebase.google.com/docs/storage/faqs-storage-changes-announced-sept-2024
- **[inference]** Monthly cost for 1.1 TB (one year, pruned FLAC): GCS Archive $1.30, Coldline $4.40, B2 $7.60, Wasabi $8.80, R2 $16.50, GCS Standard $22. Each further year adds the same again.
- **[inference]** GCS cold classes still serve an object immediately (no thaw step, from general knowledge; UNVERIFIED), so "download the stems of this take" works the same from Archive. Pulling the stems of one song (about 150 MB) costs under a cent in retrieval.

Recommended layout (**[inference]**):

1. **Hot, public, in the existing project:** the stereo service mix (MP3 or AAC for playback, FLAC as master), per-song clips, waveform peak files. About 1.1 GB a service, roughly 140 GB a year, about $3 a month in Standard. Serve these straight from the bucket or a CDN, not through the function route.
2. **Cold, private, in a second bucket of the same project:** stems as FLAC, with a lifecycle rule to Coldline at 30 days and Archive at 365. Same credentials, signed URLs, and admin SDK the app already uses, so no second vendor. B2 is the alternative if large downloads become common (free egress).
3. **Local:** the recorder keeps the raw WAV of the last 4 to 8 weeks on a second drive (a 4 TB drive holds about 150 services of pruned FLAC or 30 raw). A NAS is optional; it earns its place only if the team wants to open sessions on site.
4. **Optional free second copy:** mirror the cold stems to the nonprofit Google Drive with rclone, as the chart backup already mirrors charts to a shared drive.

### B.3 Upload from the recorder

- **[sourced]** rclone has a bandwidth timetable (`--bwlimit "08:00,512k 23:00,off"`) and checksum comparison. https://rclone.org/docs/
- **[sourced]** On B2, rclone uploads big files in chunks, but a mid-file resume is not confirmed. https://rclone.org/b2/ https://forum.rclone.org/t/resume-b2-upload/11807
- **[inference]** With one FLAC per track per song, or per track per service (about 430 MB), files are small enough that a failed file is simply re-sent. `gcloud storage` and the GCS client libraries do resumable uploads natively (general knowledge; UNVERIFIED here).
- **[inference]** Time: 8.6 GB takes about 1 hour at 20 Mbps upstream and 12 minutes at 100 Mbps. Raw 24.9 GB takes about 3 hours at 20 Mbps. Upload after the service, never during a livestream: after Friday night, start at once; the job finishes long before Saturday morning.
- **[inference]** Order of upload: the stereo mix and feature data first (clips can be published within the hour), stems afterwards.

### B.4 Retention (suggestions; no outside source)

- Stereo mix of every service: keep for good.
- Per-song clips: keep for good.
- Full multitrack of a service: keep 90 days, so boundaries can still be corrected and a remix for the video is still possible.
- After 90 days: keep only the stems of the songs (with 10 seconds either side), and delete the stems of sermons, readings and announcements. That cuts the archive by more than half and removes most of the sensitive speech from it.
- A "keep everything" flag on a service (a B'nai Mitzvah, a holiday, an album candidate) overrides the rule.
- Raw WAV on the recorder: delete once the FLAC upload is verified and 4 weeks have passed.

## C. Finding the songs and attaching them to setlist rows

### C.1 What each signal is worth

| Signal | Use | Notes |
|---|---|---|
| **Per-channel activity** from the multitrack | Primary segmenter | **[inference]** One-second RMS per channel against that channel's own noise floor. Group channels by role from the stage map input list: rhythm instruments, song-leader vocals, lectern and clergy microphones, room microphones. "Band playing" and "only the lectern microphone is live" become direct observations. Weak for a cappella songs and for talk over a pad; the pad case is solved because the lectern microphone is separate. |
| **Overlay cue log** | Primary marker source | See C.2. |
| Music-or-speech models on the mix | Secondary | **[sourced]** inaSpeechSegmenter (MIT, CPU) labels speech, music, noise, and treats singing as music. https://github.com/ina-foss/inaSpeechSegmenter YAMNet and PANNs give per-frame AudioSet classes cheaply on CPU. https://github.com/qiuqiangkong/audioset_tagging_cnn Silero VAD is weak on music with voice-like content (**[sourced]** https://www.arxiv.org/pdf/2601.17270) and does not separate singing from speaking. pyannote is for speaker turns, not music. https://huggingface.co/pyannote/segmentation-3.0 |
| Speech-to-text | Titles, cues ("please rise", "page 24"), spoken introductions | **[code]** Whisper large-v3 already runs in this pipeline and skips most sung Hebrew. **[sourced]** Hebrew fine-tunes exist (ivrit.ai, Apache-2.0), trained on speech, not singing. https://huggingface.co/ivrit-ai/whisper-large-v3-turbo-ct2 **[inference]** With multitrack, transcribe the lectern and lead-vocal channels alone; isolated channels should transcribe far better than the mix. |
| Gemini audio | Labelling a window: "which of these setlist rows is this?" | **[sourced]** Up to 9.5 hours per prompt, 25 to 32 tokens a second, clip offsets supported; about $0.04 to $0.17 for a 90-minute service on the Flash-Lite and Flash tiers. https://aistudio.google.com/docs/audio https://aistudio.google.com/docs/pricing **[sourced, anecdotal]** Timestamps drift on long audio. https://discuss.ai.google.dev/t/bug-gemini-3-flash-and-3-1-pro-progressive-timestamp-drift-in-audio-transcription/129501 Use it to name segments, never to place boundaries. |
| Chroma alignment against earlier takes | Confirms identity and refines edges | **[sourced]** SyncToolbox does memory-efficient DTW on chroma features. https://github.com/groupmm/synctoolbox **[inference]** Subsequence DTW of an earlier clip of the same song against a 10 to 20 minute window of the new service gives a match cost and both edges. Works when key and arrangement are similar; try the 12 transpositions. This gets better every week as the archive grows. |
| Fingerprinting (Chromaprint) | None | **[sourced]** Built for identical recordings; live versions fail. https://en.wikipedia.org/wiki/AcoustID |
| Tempo and key | Weak tie-breaker | **[code]** Tempo detection already exists (`tempo.py`). Compare with the row's bpm and key. |
| Structure and boundary libraries (MSAF, all-in-one) | Little | **[inference]** They find sections inside a studio song, not the edges of songs in a service. https://github.com/mir-aidj/all-in-one |
| Commercial auto-chapters (AssemblyAI, Deepgram, Auphonic) | None for songs | **[sourced]** They are speech products. Deepgram added Hebrew in February 2026. https://deepgram.com/blog/speech-to-text-for-hebrew-persian-urdu-on-nova-3 |

### C.2 The overlay cue log as markers

- **[tool description, read in this session]** The overlays system exposes `get_service_history`: one row per accepted output command, with the graphic id, its liturgical position (unit, moment, book, folio) and the time. It holds the last 2,000 commands or 14 days, whichever is smaller.
- **[code]** Setlist rows carry `liturgyRef {book, folio, unitId}` and `momentId`, and the overlays app prepares each service from the setlist through `setlist_reader`.
- **[inference]** So a cue can be joined to a setlist row by unit, moment or page, without any text matching. This is likely the best single marker source available: it exists for every streamed service, costs nothing, and needs no one to do anything new.
- **[inference]** Limits: a graphic goes up near the start of a prayer or song, not exactly on the downbeat, and it may be late or skipped; rows without a graphic have no cue. Treat a cue as "this row begins within about 30 seconds of here", then snap to the nearest activity edge.
- **[inference]** The history is short-lived, so the recorder pipeline must fetch it the same night and store the cue list with the service recording. A direct server-to-server read would be better than going through an assistant connector; that is an ask for the overlays project.
- **[sourced]** For comparison, ProPresenter exposes slide status over an API but keeps no trigger log; a logger has to be written. https://support.renewedvision.com/hc/en-us/articles/31606866768147-TCP-IP-Connections-with-ProPresenter-API The overlays app is ahead here.

Other optional live markers (**[inference]**): a marker button on the leader's iPad or phone; the Perform page's current-song position when iPads are in use (the owner says they often are not); an X-Live style marker is not available with Dante.

### C.3 Recommended pipeline

**[inference]**, building on the cutter that exists (`cut.py` already does the ordered alignment with skips and an out-of-order pass):

1. **On the recorder, right after the service:** compute per-channel one-second levels; render or take the stereo mix; make a 16 kHz mono mix, waveform peaks and a low-bitrate proxy; upload those and the level data first.
2. **Collect markers:** overlay cue history for the service window, any marker taps, the recording's wall-clock start.
3. **Segment:** music blocks from channel activity (rhythm channels up for 20 seconds or more), with the lectern-only stretches as talk. Add applause and the tagger's opinion on the mix as soft evidence.
4. **Describe each block:** transcript of the lead-vocal and lectern channels; chroma match cost against the one or two most recent takes of each candidate song; tempo and key against the row; duration against earlier takes.
5. **Align** blocks to the setlist rows in order, allowing skipped rows, extra blocks (a niggun, an unlisted song) and a penalised swap. Overlay cues enter as strong priors on where a row begins.
6. **Score each boundary** by how many independent signals agree and how far apart their estimates are, plus the margin over the second-best alignment. Suggested bands: three or more signals within 5 seconds is "sure"; two is "likely"; one, or order only, is "check".
7. **Trim** to musical points: start at the first instrument or vocal onset after the preceding talk, with a short lead; end after the last decay or applause tail.
8. **Review screen** (below). Accepted clips attach to the row.
9. **Learn:** store every correction (proposed and final boundary, which signals were right) to tune the weights. This matches the repo's habit of deterministic counters over machine learning.

- **[code]** Present behaviour holds anything short of a sung title for review. **[inference]** With cues and channel activity the "sure" band should cover most rows; the publishing default (auto or one click) is an owner decision.

### C.4 The correction step

- **[sourced]** wavesurfer.js (BSD-3-Clause) has Regions, Timeline and Minimap plugins and needs pre-computed peaks for long files. https://github.com/katspaugh/wavesurfer.js
- **[sourced]** peaks.js (BBC) is built around pre-computed waveform data from `audiowaveform`, with zoom levels. https://github.com/bbc/peaks.js
- **[inference]** Design: one page per service; the whole service as a waveform with one coloured region per setlist row, colour by confidence; overlay cues and talk stretches drawn as ticks and shading; drag an edge, or press a key to set "start here" while listening; lowest-confidence rows first; "accept all sure". A 90-minute service at 96 kbps is about 65 MB, which streams with range requests, with peaks loaded as a small file. Target: under five minutes for a service.

### C.5 Where the analysis runs

- **[inference]** First choice: on the recorder PC after the service. The multitrack is already there, so nothing large is uploaded for analysis, and it costs nothing. A GPU is not required if transcription uses the turbo model or Gemini.
- **[sourced]** Cloud option: Cloud Run jobs run up to 168 hours, up to 8 vCPU and 32 GiB; an L4 GPU is about $0.67 an hour. https://docs.cloud.google.com/run/docs/create-jobs https://cloud.google.com/run/pricing Modal is the per-second alternative (L4 about $0.74 an hour, $30 a month free). https://modal.com/pricing A service costs cents either way.
- **[inference]** Not on Vercel functions.

## D. Publishing

### D.1 Pages and feed

- **[code]** `/rehearse/[id]` is already a public per-service page with per-song players. **[inference]** A public service page needs two additions: the full-service mix with chapter jumps, and "this service's take" for each row.
- **[sourced]** A podcast feed can be self-hosted: RSS 2.0 with the iTunes namespace, a stable GUID and an enclosure per episode, and a host that answers HEAD and byte-range requests. https://podcasters.apple.com/support/823-podcast-requirements Apple and Spotify both accept a feed URL. https://podcasters.apple.com/support/submit-a-show https://support.spotify.com/creators/article/your-rss-feed/
- **[sourced]** Per-song jump points: `podcast:chapters` JSON per episode (https://github.com/Podcastindex-org/podcast-namespace/blob/main/docs/tags/chapters.md), plus ID3 chapters in the MP3, plus timestamps in the notes. Apple reads all three in recent versions; Spotify shows chapter titles. https://help.rss.com/en/support/solutions/articles/44002816170-how-chapters-work-on-apple-podcasts-and-spotify-and-how-to-use-yours-
- **[inference]** The feed is a small route that lists published service recordings; enclosures must point at bucket or CDN URLs. A hosted podcast service ($5 to $19 a month; Transistor has a nonprofit discount, https://transistor.fm/non-profits/) is the alternative, at the cost of a second place to manage.
- **[code]** Naming: setlist "publish" is retired in this repo. Use a different word for releasing a recording so the two are not confused.

### D.2 Loudness

- **[sourced]** Apple Podcasts: about -16 LKFS, true peak at or below -1 dB. https://podcasters.apple.com/support/audio-requirements Spotify normalises playback to -14 LUFS. https://support.spotify.com/artists/article/loudness-normalization/ YouTube's -14 is widely reported and not documented by YouTube.
- **[sourced]** ffmpeg `loudnorm` in two passes (measure, then apply linear gain); check it did not fall back to dynamic mode. https://ayosec.github.io/ffmpeg-filters-docs/8.0/Filters/Audio/loudnorm.html `ffmpeg-normalize` wraps it. https://github.com/slhck/ffmpeg-normalize
- **[inference]** Normalise the full-service file to -16 LUFS / -1 dBTP. Normalise each song clip on its own to the same target, so clips from different services compare fairly in the album view.
- **[sourced]** Auphonic: 2 free hours a month, API on every tier; its multitrack mode is built for speech. https://auphonic.com/pricing https://auphonic.com/help/algorithms/multitrack.html Not needed if ffmpeg does the job.

### D.3 Which mix to publish

- **[inference]** Three sources, in rising effort:
  1. The board or stream mix as recorded. Free and immediate. Its balance is whatever the room needed, which is often vocal-heavy and thin on instruments that are loud acoustically.
  2. A template render: a Reaper project with fixed track names, static levels, EQ, compression, a little room microphone and bus processing, rendered from the command line per service. Predictable, and it improves each time someone adjusts the template. Needs stable channel assignments, which the stage map input list provides.
  3. Automatic mixing services. **[sourced]** RoEx has an API. https://roexaudio.com/tonn-api-for-developers Behaviour on live multitrack with bleed is UNVERIFIED.
- **[inference]** Start with the board mix so publishing works from the first week; add the template render later; keep human mixing for the album.

### D.4 Rights (not legal advice)

- **[sourced]** The worship exemption, 17 USC 110(3), covers performing music during a service at the place of worship. Sources say it does not cover recording, streaming or posting; the Congressional Research Service calls webcast coverage "unlikely". https://sco.library.emory.edu/copyright/religious-organizations.html https://www.congress.gov/crs_external_products/LSB/PDF/LSB10440/LSB10440.2.pdf
- **[sourced]** **JLicense** is the Jewish-music licence, run by Transcontinental Music Publications. Its site lists live streams, projections and handouts, and "streaming or storing recordings of services". If a stream or podcast draws more than 3 times the membership tier, the congregation moves up a tier. Songs used are reported per service. https://www.jlicense.com https://www.jlicense.com/options-and-prices

| Membership units | Standard | URJ member |
|---|---|---|
| 201 to 400 | $370 | $335 |
| 401 to 600 | $550 | $495 |
| 601 to 900 | $700 | $630 |
| 901 to 1,300 | $880 | $790 |
| 1,301 to 2,000 | $1,100 | $990 |

- UNVERIFIED and important: whether JLicense covers a public, audio-only, on-demand archive with per-song clips, and which publishers and composers are in it. Ask JLicense in writing, describing exactly this use.
- **[inference]** The app could produce the per-service song report JLicense asks for, straight from the setlist.
- **[sourced]** OneLicense has a Podcast/Streaming licence priced by attendance, for sacred music from its member publishers, excluding commercial master recordings. https://news.onelicense.net/2020/05/21/an-in-depth-look-at-the-podcaststreaming-license/ CCLI's streaming licence covers songs in its catalogue performed live in streamed services; its catalogue is mostly Christian. https://support-ccli-us.helpscoutdocs.com/article/1505-does-our-ccli-streamingstreaming-plus-license-permit-us-to-include-all-types-of-copyrighted-content-in-our-online-services CCS WORSHIPcast covers ASCAP, BMI and SESAC works on a congregation's own site, live and on demand, performances only. https://ccs-cs-us.helpscoutdocs.com/article/861-what-can-i-do-worshipcast Prices for these three were not readable (UNVERIFIED).
- **[inference]** The secular covers the band plays (the state file names Strange Fruit, Mississippi Goddam, What a Wonderful World) are outside any Jewish or sacred-music licence. They are the likeliest to draw a claim, and the app should be able to hold a song back from publication while still keeping it for the band.
- **[sourced]** YouTube's Content ID acts regardless of licences held. https://subsplash.com/blog/church-video-youtube-copyright
- **[inference]** A sensible data model: a rights status per song (own work, public domain, covered by licence X, permission on file, not cleared), and publication of a clip depends on it. Traditional melodies may be public domain while a modern arrangement is not.
- **[code]** The owner has already ruled recordings public and noted that the services are on YouTube. **[inference]** That settles access, not copyright; and names said aloud (healing prayers, Kaddish lists) are speech segments, which the song-only clip model already leaves out. The full-service audio does contain them, as the video already does.

### D.5 Live album (not legal advice)

- **[sourced]** Cover songs on CDs or sold downloads need a mechanical licence. The 2026 statutory rate is 13.1 cents per copy per song, or 2.52 cents per minute for songs over five minutes. https://www.hypebot.com/new-2026-us-mechanical-royalty-rates-set/ https://www.govinfo.gov/content/pkg/FR-2025-12-01/html/2025-21695.htm
- **[sourced]** The Mechanical Licensing Collective's blanket licence covers streams and downloads on the digital services themselves, not physical copies. https://www.themlc.com/hubfs/files/2021-02/The%20Mechanical%20Licensing%20Background.pdf
- **[sourced]** Agents: Easy Song Licensing from $19.99 a song plus royalties (https://discmakers.com/services/easy-song-licensing.asp); DistroKid $12 a year per cover song (https://support.distrokid.com/hc/en-us/articles/360013648953-Can-I-Upload-Cover-Songs-); Bandcamp requires the owner's written authorisation for covers (https://get.bandcamp.help/en/articles/15263391-can-i-upload-covers-remixes-or-mashups).
- **[inference]** Also needed: written releases from every performer on the chosen takes, and a decision about congregational singing audible on the recording. For liturgical works published by Transcontinental and similar houses, ask the publisher directly.

## E. Remixing the audio of the YouTube stream

- **[sourced]** YouTube does not allow replacing a video or its audio: "Any new video you upload to YouTube will get a new URL." https://support.google.com/youtube/answer/55770
- **[sourced]** The Studio editor can trim, blur, and swap in tracks from YouTube's own Audio Library only. It works on videos under 6 hours. https://support.google.com/youtube/answer/94316?hl=en
- **[sourced]** Streams under 12 hours are archived automatically. https://support.google.com/youtube/answer/6247592
- **[inference]** So a remixed service is a new upload with a new link; the original keeps its views and comments and can be unlisted. Do it only for services that matter (a B'nai Mitzvah, a holiday), or cut highlight videos of single songs, which are new uploads anyway.
- **[inference]** Workflow: take the best video source (the local program recording from the streaming computer if one exists, otherwise the YouTube archive); render the remix from the multitrack; find the offset by cross-correlation against the video's own audio and correct drift (A.6); put the new audio under the untouched video with ffmpeg (`-map 0:v -map 1:a -c:v copy`); upload. All of it can be scripted except the mix itself.
- **[inference]** The better long-term fix is the live stream mix: a dedicated broadcast mix bus with its own processing and room microphones, tuned by playing the multitrack back through the console (virtual soundcheck). The multitrack archive is what makes that practical: the engineer can refine the stream mix on a weekday with last Shabbat's tracks.

## F. Album workflow

### F.1 A song across services

- **[inference]** A page per song listing every take: date, service, key, measured tempo, duration, who played (from the service's personnel), mix source, a rating, a one-line note, and flags (album candidate, has stems, rights status).
- **[code]** Most of the data exists: takes per song, `source.serviceDate`, `tempo`, the setlist row's key and bpm, and service personnel (`list_service_personnel`). Missing: rating, notes for comparison, stem link.
- **[sourced]** No product was found with real side-by-side comparison. The closest model is the Phish jam chart: one song, every performance, with date, length and notes. https://phish.net/jamcharts/ Relisten plays shows song by song across archives. https://relisten.net/about
- **[inference]** The feature worth building: A/B switching that keeps the musical position, so pressing "next take" jumps to the same bar in another service. The chroma alignment from section C gives the time map between takes. With per-clip loudness normalisation the comparison is fair.

### F.2 Stems in the browser

- **[sourced]** Open-source players: waveform-playlist (multitrack editor on Tone.js, with a lighter player; https://github.com/naomiaro/waveform-playlist); stemplayer-js (streams stems as HLS segments; GPL-3.0; https://socket.dev/npm/package/@stemplayer-js/stemplayer-js).
- **[inference]** Memory is the limit on an iPad. Decoded audio is 32-bit float: a 5-minute stereo stem at 48 kHz is about 115 MB, so 16 stems is about 1.8 GB and 32 is out of the question.
- **[sourced]** Safari has a history of tab crashes on large `decodeAudioData` loads. https://bugs.webkit.org/show_bug.cgi?id=227636 https://bugs.webkit.org/show_bug.cgi?id=230192 WebCodecs audio decoding reached Safari only in version 26, and multichannel Opus fails there. https://caniuse.com/webcodecs https://bugs.webkit.org/show_bug.cgi?id=327697
- **[inference]** Recommendation: pre-mix 6 to 8 stem groups per song (drums and percussion, bass, keys, guitars, lead vocal, other vocals, room and congregation), mono where it makes sense, AAC at 96 to 128 kbps. Eight mono groups of a 5-minute song decode to about 460 MB at 48 kHz; resample to 32 kHz or stream by segments if that is too much on the band's iPads. Solo, mute and level per group is enough to judge a take. Full-resolution tracks are a download, not a browser feature. Test on the real 11-inch iPad before committing.

### F.3 Export to a DAW

- **[sourced]** A Reaper project (`.RPP`) is plain text: nested `<TRACK>` blocks holding `<ITEM>` blocks with `POSITION` and `LENGTH` and a `<SOURCE WAVE>` naming the file. A Python library reads and writes it (https://github.com/perlence/rpp); `reathon` builds projects but is GPL-3.0 (https://github.com/jamesb93/reathon). No JavaScript library was found; writing the text directly is simple. Exact marker line syntax is UNVERIFIED: save a small project from Reaper and copy it.
- **[inference]** Export for a chosen take, or a whole service: a zip with one FLAC or WAV per channel, all starting at the same instant and the same length, named from the stage map input list (`01 Kick`, `14 Vox Daniel`); a generated `.RPP` with those tracks, colours by group, tempo from the take, and markers at song boundaries; and a plain text marker list. Files that all start at zero open correctly in any DAW, which makes the `.RPP` a convenience, not a dependency.
- **[sourced]** DAWproject is an open exchange format supported by Bitwig, Studio One and Cubase, not by Pro Tools, Logic or Ableton. https://github.com/bitwig/dawproject AAF can be written with `pyaaf2` but acceptance varies by application. https://github.com/markreidvfx/pyaaf2/issues/43 **[inference]** Neither is worth building first.
- **[inference]** Track naming: the stage map's input list should be saved with each service recording (channel number, name, group, who), because the patch changes over time and an album session opened a year later must still be labelled correctly. **[code]** The bridge already reads channel names from the console (`/ch/NN/config/name`), which can be captured at record time as a cross-check.

## G. Products that already do parts of this

| Product | What it covers | Gap |
|---|---|---|
| Planning Center Services | Files and audio attached to songs, arrangements and plans; a media player. https://help.planningcenter.com/en/add-files-to-a-song.html | No recording, no archive of each service's performance. |
| MultiTracks.com, Loop Community | Bought backing tracks and stems, with players. https://multitracks.com/playback | Not your own recordings. |
| Waves Tracks Live, Reaper templates ("virtual soundcheck") | Multitrack capture and playback through the console. | Operated by a person; no schedule, no song splitting. |
| Nugs, Bandcamp, Live Music Archive, Relisten | Publishing and browsing live shows by date and song. https://help.archive.org/help/live-music-archive-etree-org/ | Splitting and tagging are done by hand before upload. |
| Phish.net jam charts | One song across all performances, with notes. | Text only. |
| Soundslice | Syncs a recording to notation; $5 a month tier seen. https://www.soundslice.com/plus | One recording at a time, by hand. |
| Descript, Riverside, Auphonic | Speech editing, transcripts, speech chapters, loudness. Descript has a nonprofit plan. https://help.descript.com/billing-payments-plans/nfp-edu | Chapters are speech-based; no setlist awareness. |
| Sermon Shots, Pulpit AI, Subsplash | Sermon clips for social media. | Speech only. |
| DJ-set tracklisting tools (MixSplitR and similar) | Split a mix by fingerprint. https://github.com/chefkjd/mixsplitr | Depend on released recordings; useless for live worship music. |
| Navidrome, Funkwhale | Self-hosted music libraries. | A second system with no link to setlists. |

- **[inference]** Off the shelf: capture (DVS, Reaper), loudness (ffmpeg), storage, waveform components, podcast directories, licences.
- **[inference]** Nobody sells the middle: schedule-driven recording, setlist-aware splitting, attaching each performance to its setlist row, the across-services view, and stem export with real track names. This app already holds the three things that make it possible: the setlist with liturgical positions, the service schedule, and a console bridge. The overlay cue log is a fourth.

## H. Open questions

For the owner:

1. Can the current Dante recording computer stay powered on (or wake itself), or should a small dedicated recorder be bought?
2. How many of the 32 inputs are in use, and can two card outputs carry the main mix?
3. Auto-publish clips in the "sure" band, or always one click per service?
4. Should secular covers be held back from the public pages until cleared?
5. Is the 90-day rule for non-song stems acceptable, or keep everything?

To verify by test before building:

1. A cold boot of the recorder ten times: DVS present, Reaper recording by script, with no login or click.
2. Reaper facts marked UNVERIFIED: split files without gaps on 32 tracks, time reference in the WAV, behaviour when killed mid-recording.
3. Console OSC marked UNVERIFIED: meters, the USB stereo recorder transport, per-channel card output patching.
4. FLAC size of one real service, with and without pruning.
5. Overlay cue times against true song starts for three services: how early or late, and how many rows have a cue.
6. Eight stem groups playing in sync on the band's iPad.

To ask outside:

1. JLicense, in writing: does the licence cover a public, on-demand, audio-only archive with per-song clips, and a podcast feed? Which composers and publishers are excluded?
2. The overlays project: a server-readable cue history per service, kept longer than 14 days or pushed at service end.
