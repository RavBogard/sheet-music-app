# Recorder agent

The software on the recording machine at a site (the synagogue booth, David's studio). It
records services with Reaper, splits files every 15 minutes, uploads them through the app,
and reports to the app with heartbeats, logs and acks. Headless; no UI. Design:
`docs/planning/2026-12-10-service-recording/DESIGN.md` §3, §3a, §4.

**Status: built and tested against fakes only.** Anything marked *unverified until
hardware* has not run on the real machine.

## Two halves

| Half | Runs as | Does |
|---|---|---|
| Windows service `CRRecorder` (`recorder-launcher.cjs run`) | local user `svc-recorder` (not an admin) | heartbeat, config poll, schedule, start/stop, file splits, watchdog, uploads, disk guard, self-update |
| Logon task `CR Reaper` (`recorder-agent.cjs supervise-reaper`) | standard user `recorder`, auto-logged-on | starts Reaper with the service project and starts it again whenever it exits or the service asks |

The service talks to Reaper by OSC on `127.0.0.1` only. That is the only port it listens on.
To restart the audio half, the service writes a new value into `data\control\restart-audio`
(a folder only the service can write); the supervisor (which owns Reaper) only reads it, and
when the value changes it closes Reaper and starts it again. It never writes or deletes there.

## Install (unverified until hardware)

1. Install Node.js 20 LTS (x64) for all users.
2. Create two local users: `recorder` (standard, auto-logon) and `svc-recorder` (standard,
   "Log on as a service", and "Shut down the system" in Local Security Policy so `reboot`
   works). Neither is an administrator.
3. Make `%ProgramFiles%\CentralReform\Recorder\` and copy in, from the release:
   `recorder-launcher.cjs`, and `recorder-agent-<version>.cjs` renamed to `recorder-agent.cjs`
   (the base version). Give `svc-recorder` Modify on this folder (self-update writes
   `versions\` and `current.json` here).
4. Make `%ProgramData%\CentralReform\Recorder\` with `recorder.json` (start from
   `service/recorder.example.json`; `%Name%` in path fields is expanded) and the folders
   `data`, `data\control`, `data\secrets`, `data\recordings`, `capture`. Then, elevated, from
   inside that folder (`R` = `%ProgramData%\CentralReform\Recorder`):
   ```
   icacls R /inheritance:r /grant:r svc-recorder:(OI)(CI)M Administrators:(OI)(CI)F SYSTEM:(OI)(CI)F
   icacls R\recorder.json /grant recorder:RX
   icacls R\data\control /grant recorder:(OI)(CI)RX
   icacls R\capture /grant recorder:(OI)(CI)M
   icacls R\data\secrets /inheritance:r /grant:r svc-recorder:(OI)(CI)F Administrators:(OI)(CI)F
   ```
   `recorder` passes through `R` and `R\data` by Windows' default "Bypass traverse checking"
   right; it gets no listing or read anywhere else. Keep `service.rpp` and Reaper's own
   settings in the `recorder` profile, outside `R`.

   | Folder | Who can write it | Why |
   |---|---|---|
   | `%ProgramFiles%\CentralReform\Recorder\` | Administrators, `svc-recorder` (Modify) | self-update writes `versions\` and `current.json`; `recorder` only reads (Users RX) to run `supervise-reaper` |
   | `R\` (and `recorder.json`) | Administrators, `svc-recorder` | config; `pairing-code.txt` is dropped here, so only an administrator can pair; `recorder` reads `recorder.json` only |
   | `R\data\` (state, uploads, logs) | Administrators, `svc-recorder` | the agent's own state |
   | `R\data\secrets\` | Administrators, `svc-recorder` | the DPAPI token; `unpair` must run elevated |
   | `R\data\control\` | Administrators, `svc-recorder` | the service writes `restart-audio`; `recorder` (the supervisor) only reads it (RX) |
   | `R\data\recordings\` | Administrators, `svc-recorder` | collected parts awaiting upload; `recorder` has no access |
   | `R\capture\` | Administrators, `svc-recorder`, `recorder` (Modify) | Reaper (as `recorder`) records here. The only folder a lower-privileged user can change: the agent checks it is a real folder (not a link or junction) before moving or deleting anything in it, and moves only plain, single-name files |

   **Stems moved into `recordings\`** keep the ACL they had in `capture\` after a rename, so
   the agent resets each one (`icacls <file> /reset`: it takes the `recordings\` folder's
   inherited ACL, no `recorder` access). If that fails, the agent replaces the file with a
   fresh copy, which takes the folder's ACL. Across volumes it copies through a checked
   handle (same file, one name, same size) and skips the file otherwise. *ACL reset
   unverified until hardware.*
5. Reaper: a service project (`service.rpp`) with one mono track per channel listed in
   `recorder.json` `channels` (named `ch01`, `ch02` … by channel number), only those armed,
   input from the site's device, recording 24-bit WAV into `capture\`. The agent collects only
   the configured channels; a file for any other channel is deleted when its part is collected.
   Preferences → Control/OSC/web → add OSC: local listen port 8000 (`oscSendPort`), device
   port 9000 (`oscListenPort`), device IP 127.0.0.1 and, where Reaper offers it, local IP
   127.0.0.1. The agent's ping counts only well-formed Reaper feedback from 127.0.0.1.
   *Unverified until hardware:*
   - Deny the Windows Firewall prompt the first time Reaper listens.
   - Add a block rule (elevated): `netsh advfirewall firewall add rule name="CR Recorder: block Reaper OSC" dir=in action=block protocol=UDP localport=8000`
     and the same for 9000 (the agent's listen port, bound to 127.0.0.1 only).
6. Service: WinSW. Rename `WinSW-x64.exe` to `CRRecorder.exe`, put `service/recorder-service.xml`
   beside it as `CRRecorder.xml`, set the `svc-recorder` password in it at install time, run
   `CRRecorder.exe install` then `CRRecorder.exe start` (elevated). The agent exits with
   code 75 to be restarted (restart_agent, update); WinSW's `onfailure restart` does that.
7. Logon task, as `recorder`, at logon, "run only when user is logged on", restart on failure:
   `"%ProgramFiles%\nodejs\node.exe" "%ProgramFiles%\CentralReform\Recorder\recorder-agent.cjs" supervise-reaper`
   with `CR_RECORDER_CONFIG` set to the config path.
8. Check: `node recorder-agent.cjs check` prints the self-check.

## Pairing

1. An admin creates the recorder in the app and gets a one-time code (valid 15 minutes).
2. On the machine, write the code into `%ProgramData%\CentralReform\Recorder\pairing-code.txt`.
3. Within ten seconds the service reads it, deletes the file, redeems the code and stores
   the device token. The service log says `paired as rcdr-…`. Neither the code nor the token
   is ever logged.

**Re-pairing.** A recorder whose token file exists (readable or not) ignores a dropped code:
it deletes the file and logs that a code was ignored, without the code. `pair` refuses too.
To pair again, run `node recorder-agent.cjs unpair` **from an elevated prompt** (only
administrators and the service can write `data\secrets`); it deletes the token file and is
the only way to remove it. Then drop the new code.

**Token file.** `data\secrets\device-token`, encrypted with Windows DPAPI for the service
account (CurrentUser scope, through Windows PowerShell; no native module), so only
`svc-recorder` can decrypt it, and the folder ACL above keeps everyone else from reading it.
Pairing has to be done by the service itself for that reason. Deleting the recorder in the
app cuts the machine off at once. *DPAPI path unverified until hardware.*

## Where things live

| What | Where |
|---|---|
| Config | `%ProgramData%\CentralReform\Recorder\recorder.json` |
| Agent log (daily, 30 days) | `…\data\logs\agent-YYYY-MM-DD.log`; also shipped to the app (`get_recorder_logs`) |
| Service wrapper log | `…\service-logs\` |
| State (handled ids, schedule cache, recordings) | `…\data\state.json` |
| Upload queue | `…\data\uploads.json` |
| Recordings | `…\data\recordings\<local id>\p000\ch01.wav` …, sidecar `recording.json` (wall-clock time of every split, gaps) |
| Installed versions | `%ProgramFiles%\CentralReform\Recorder\versions\<x.y.z>\`, pointer `current.json` |

## What it does, briefly

- **Schedule.** Each tenant's `today.json` every 15 minutes, cached. Starts 20 minutes before
  `startsAt`; stops at the later of start + 2 h 30 or 10 minutes of silence on every channel
  (counted from start + 60 min); hard cap 4 h. A Record-button recording stops on the stop
  request, the same silence rule, or the cap.
- **Requests and actions** come with the config poll (every 15 s at a site with the button
  on). Ids are remembered on disk, so a re-delivered item is never acted on twice. Actions
  are a closed list; restart_audio, restart_agent, reboot and update_agent are refused while
  recording and in the 30 minutes before a scheduled recording. Item expiry is judged on the
  app's clock (offset measured by the heartbeat); an expired item is acked failed.
- **`reprocess`** (admin action, with `serviceRecordingId`): a kept, finished recording this
  box made for that tenant, with every raw part still on disk, goes back into the usual
  processing run, which resumes from its first unfinished step and posts the manifest again.
  Finished steps keep their outputs (the app's objects are write-once). Refused with a fixed
  code as the ack message: `not_this_recorder`, `recording_in_progress`, `local_files_gone`,
  `not_processable`, `processing_off`, `processing_busy`.
- **Two tenants.** A running recording is never cut by the other tenant's schedule; that
  service is skipped ("recorder in use"). A Record press is refused while another tenant's
  scheduled service is in its window or starts within 30 minutes.
- **Reboot.** After asking Windows to restart, the agent stays up and starts nothing until
  Windows takes it down; the next start reports done when the boot time changed.
- **Uploads** are resumable and survive restarts; stems go in the night window
  (23:00–07:00) and never during or 30 minutes before a recording. Files are deleted only
  after the app confirmed them and four weeks passed.
- **Self-update** from `recorder-v<x.y.z>` releases of this repo: never a downgrade. Origin
  is checked first: the release's `release-manifest.json` must carry a valid Ed25519
  signature (`release-manifest.sig`) by a release key pinned in `src/release-keys.ts`, and
  name exactly that version; only then is the agent file downloaded and checked against the
  signed SHA-256 and size. With no pinned key the agent never updates. The app never relays
  updates. Installed beside the old version, run on
  trial. Three failed starts put the old version back for good. No good heartbeat within
  15 minutes of time when the app's host is reachable (an offline box does not count) also
  puts it back, never during a recording (it waits until the recording ends); that version
  is retried once after 24 hours, and a second miss blacklists it.
- **Disk.** "Console was off" recordings are deleted four weeks after they ended.
  Recordings the app refused (never uploaded) are not deleted by age: they stay until the
  disk guard needs the space, then go oldest first, each logged with its session key. The
  self-check's disk item (sent with the heartbeat) says how many are held.
- **Clock.** The offset to the app's clock is the median of the last three heartbeats,
  applied up to ±10 minutes. Beyond that the agent logs a clock warning and the self-check's
  clock item fails.

## Not done yet

- **Sound source**: the real one is a stub ("not implemented on this machine"). Until it
  exists, levels are unknown: no silence stop (recordings run to the 4-hour cap) and no
  "console was off" discard. Reaper's OSC meters are the likely source.
- **Reaper OSC action ids** (record 1013, stop 1016, refresh 41743) and the split by
  stop/record (a gap of a few milliseconds per split): unverified until hardware.
- **Battery/mains** reading via `Win32_Battery`: unverified until hardware.
- **Processing is built and tested against fakes** (and one real-ffmpeg test); not yet run on the box's real recordings. *Unverified until hardware.*

## Processing after a service

`src/process/`. Runs by itself in the agent once a kept recording has its end sent to the app,
never while a recording is active or in the 30 minutes before the next one, and stops its
running ffmpeg the moment a recording starts (that step is redone later). Needs a `process`
section in `recorder.json`; without one nothing is processed. ffmpeg (and whisper.cpp, if used)
are external programs at absolute paths: spawned with an argument array, never a shell, with a
deadline; no argument is ever built from a title or other server text.

Steps, each writing `data\recordings\<id>\process\step-<name>.json` last (a finished step is
skipped; a crash redoes only the step it was in; outputs get their final name only when whole):

1. **levels**: per-channel RMS and peak each second, read straight from the WAV parts. A gap
   in the recording (watchdog restart) becomes silence so the timeline stays wall-clock.
2. **stems**: a channel whose loudest sample is below `silenceDb` for the whole service is
   dropped; every other kept channel is joined and encoded to FLAC (upload kind `stem`, no part
   number, ext `flac`).
3. **master**: the `boardMix` pair as a stereo FLAC, not normalised (`master`); integrated
   loudness measured with ffmpeg ebur128.
4. **brief**: `GET /api/recorder/brief?service=<id>` (404: no setlist; everything is held and
   chapters come from activity alone; a network failure waits up to 6 hours first). Optional
   local `process\cues.json` (array of cues) is merged in.
5. **transcript** (optional, off by default): see below.
6. **analysis**: see below.
7. **encode**: `chapters.json` (`chapters`), `peaks.json` (`peaks`, quarter-second peaks of the
   board mix, 0..1000), one `mix.mp3` (`mix`; 128 kbps constant rate, ONE linear gain to the target
   LUFS, no compressor/limiter/loudnorm, ID3 CHAP chapters), one MP3 per item (`clip`, `part` =
   the clip's 1-based index, 0.4 s fades, the same gain).
8. **manifest**: posted to `POST /api/recorder/manifest` only after every object it names is
   uploaded and confirmed (the upload queue records the object name the app gave each file). A
   404 (route not there yet) or any retryable answer backs off (5 min doubling to 6 h) and is never
   a failure. The manifest is also written to `process\manifest.json`. Its type is in `src/wire.ts`
   (`ServiceManifest`, `v: 1`), as is the brief's (`ServiceBrief`).

**Analysis.** A second is *music* when a band channel (or a vocal channel with the lectern
silent) is active, *talk* when only a lectern channel is, else quiet. Quiet stretches of 3 s or
more are boundaries; runs shorter than 12 s join a neighbour; blocks under 25 s are dropped; a cue
time splits a block. Music blocks are aligned to the brief's `song` rows in order by the ported
dynamic-programming alignment; a title heard (transcript) or cued (Overlays cue within 20 s of
the start) that is clear (0.85) claims its block even out of order, and any out-of-order hit is
`held`. Confidence is the old `cut.py` score (title 0.55, duration 0.20, music share 0.10);
>= `liveMin` (0.70) is `live`, the rest `held`; with no cue or transcript no song can reach 0.70.
Teachings: lectern talk (pauses under 30 s joined) with the band active in under 15% of it and
no `prayer` cue inside: `teachingMinSec` (240) or more is `sermon` (`bnei_mitzvah` when the
brief's service type says so), `shortTeachingMinSec` (45) up to that is `short`. Titles are
the kind plus the date (`Sermon 2026-12-11`), set rows' titles, or the fixed words `Music`
and `Spoken`; the speaker comes only from the brief and only on a main teaching.

**Transcript.** `process.transcript.engine` is `none` (default) or `whisper` (whisper.cpp
`binary` and `model`, absolute paths; vocal and lectern channels mixed to 16 kHz mono). The text
stays in `step-transcript.json` in that work folder on the box: never uploaded, never logged,
never in the manifest (a test asserts it). The 16 kHz intermediate is deleted at once.

**Disk.** Each step checks free space first (`minFreeBytes` plus an estimate) and waits if short.
Outputs are queued for upload and then follow the existing rule (deleted four weeks after the
app confirmed them); raw parts follow the existing retention rule only.

### `process` settings (all optional except `ffmpegPath`)

| Key | Default | Meaning |
|---|---|---|
| `ffmpegPath` | none | absolute path of ffmpeg; processing is off without it |
| `silenceDb` | -60 | channel dropped when its peak never reaches this (dBFS) |
| `activeDb` | -50 | a channel is active in a second at or above this RMS |
| `bandChannels`, `vocalChannels`, `lecternChannels` | band = every channel not listed elsewhere | channel numbers |
| `boardMix` | none | `[left, right]` channel numbers; without it only stems are made |
| `liveMin` | 0.70 | confidence at or above is `live` |
| `teachingMinSec`, `shortTeachingMinSec` | 240, 45 | teaching lengths |
| `targetLufs` | -16 | the mix's and clips' target |
| `minFreeBytes` | 5e9 | free space that must remain before a step |
| `maxAttempts` | 5 | tries before a failing step is given up |
| `transcript` | `{"engine":"none"}` | or `{"engine":"whisper","binary":"...","model":"...","language":"auto"}` |

### Processing: known limits

- No board mix configured: stems only, no master, mix, clips or manifest.
- One linear gain can clip a loud master (no limiter by design); the manifest carries the master's true peak.
- Title evidence from a transcript is per block (a title split across two blocks is missed); whisper.cpp gives
  segment times only, so there is no sung/spoken word tagging, no talk trimming and no extension of a
  song over later verses (those parts of `cut.py` are not ported).
- A song cut in two by a quiet stretch of 3 s or more is rejoined only by the 6-block alignment run.
- Band bleed into the lectern mic above `activeDb` can make talk look like music; tune `activeDb`.
- Reading 24-bit WAVs in JavaScript takes minutes for a long 32-channel service (it yields to a
  recording, so it only costs time).
- With `process` set, the raw 15-minute WAV parts are NOT uploaded: they stay on this box (state `local`)
  and are deleted four weeks after the recording's end; the processed FLAC stems (one per channel, no
  part number) are what is uploaded. "Uploaded" is reported to the app only once the recording is
  processed and its processed files are confirmed. Without `process` the raw parts are uploaded as before.
- WAV parts are read only when they are 1-64 channels, 8-384 kHz, 16/24/32-bit integer or 32-bit float.
  A RIFF part over 4 GB (a size the header cannot hold) is read to the end of the file; a part Reaper
  wrote as anything else is skipped with a fixed message.
- Without cues or a transcript every song is held: the app sends a brief and a person confirms. Nothing
  is `live` without a brief from the app (teachings included), and a title heard or cued is what lifts
  a song to `live`.
- Finding the parts runs in a worker thread and is cut off after `process.analysisTimeoutMs` (20 minutes);
  titles are matched on their first 80 characters, per block on at most 1500 characters of transcript,
  and for at most the first 100 song rows.
- The mix gain is one linear gain: the loudness target, but never above -1 dBTP of the master's true peak
  and within +-`process.maxMixGainDb` (20 dB); the manifest carries the gain and a log line says when a cap applied.
- At most 500 clips are made; items beyond that are logged and left out.
- Cues without `kind: "prayer"` do not exclude a teaching.

## Known limits

- A Record-button recording by one tenant that started more than 30 minutes before the
  other tenant's scheduled service is not cut off. It can run to the 4-hour cap, and the
  other service is then skipped as "recorder in use".
- A reboot accepted just outside the 30-minute window before a recording can overrun that
  recording's start if Windows installs updates while restarting.

## Stops across tenants

A leader of both tenants may stop the other tenant's recording. The app works out which
tenants the stop was authorised against when it is made (`stopFor`) and delivers that with
the stop; the agent stops another tenant's recording only when that tenant is named there
and is one this recorder serves. Any other cross-tenant stop is acked failed.

## Releasing

Bump `version` in `package.json`, merge, then publish a GitHub **pre-release** tagged
`recorder-v<version>`. `.github/workflows/build-recorder.yml` builds and attaches the three
files. A pre-release keeps the bridge's updater (which reads the repo's latest release)
away from it. Then sign it (below): the agent installs nothing unsigned.

### Release signing

Updates are signed with an Ed25519 release key. The **private key is kept offline by the
owner**: never in this repo, never on the box, never in CI or Vercel. Only the public half
is pinned, in `src/release-keys.ts` (two slots, so a key can be rotated).

Once, on the owner's own computer (the key file must be outside the repo):

    node recorder/scripts/sign-release.mjs gen-release-key --out <path-outside-the-repo>/recorder-release.key

Paste the public key it prints into the first slot of `src/release-keys.ts` and release
that version through the old path (an agent with no pinned key never updates itself, so
that first keyed version is installed by hand). For each release after that: download
`recorder-agent-<version>.cjs` from the release (ideally build the tagged commit yourself
and check the SHA-256 matches), then

    node recorder/scripts/sign-release.mjs sign --agent <path>/recorder-agent-<version>.cjs --key <path-outside-the-repo>/recorder-release.key

and attach the `release-manifest.json` and `release-manifest.sig` it writes to the
release. The key can also come from `RECORDER_RELEASE_KEY_FILE` (a path) or
`RECORDER_RELEASE_KEY` (the PEM text). To rotate: generate a new key, pin it in the second
slot, release, sign later releases with the new key, then empty the old slot.

## Development

`npm ci` here, then `npm run typecheck` and `npm run build`. Tests run from the repo root:
`npx vitest run recorder/src`. Everything is tested against fakes in `src/testing/fakes.ts`;
nothing needs hardware, the network or Windows.
