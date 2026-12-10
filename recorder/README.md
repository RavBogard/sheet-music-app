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
To restart the audio half, the service drops `data\control\restart-audio`; the supervisor
(which owns Reaper) closes Reaper and starts it again.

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
   `data`, `data\control`, `data\secrets`, `capture`. ACLs, on the WHOLE `Recorder`
   folder (inherited entries removed, so a person at the console cannot drop
   `pairing-code.txt` or touch config, state or recordings):
   - `icacls "%ProgramData%\CentralReform\Recorder" /inheritance:r /grant:r svc-recorder:(OI)(CI)M Administrators:(OI)(CI)F SYSTEM:(OI)(CI)F`
   - `recorder` (Reaper's user) only where it needs it: `icacls ...\Recorder /grant recorder:RX`
     (this folder only, to traverse and read `recorder.json`), and `(OI)(CI)M` on `capture\` and
     `data\control\`.
   - `data\secrets\`: `icacls data\secrets /inheritance:r /grant:r svc-recorder:(OI)(CI)F Administrators:(OI)(CI)F`
   - Only an administrator can now write `pairing-code.txt`.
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

**Re-pairing.** A recorder that already has a token ignores a dropped code (it deletes the
file and logs that a code was ignored, without the code). To pair again, an administrator
first runs `node recorder-agent.cjs unpair` (deletes the token; the secrets ACL lets nobody
else), then drops the new code.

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
- **Two tenants.** A running recording is never cut by the other tenant's schedule; that
  service is skipped ("recorder in use"). A Record press is refused while another tenant's
  scheduled service is in its window or starts within 30 minutes.
- **Reboot.** After asking Windows to restart, the agent stays up and starts nothing until
  Windows takes it down; the next start reports done when the boot time changed.
- **Uploads** are resumable and survive restarts; stems go in the night window
  (23:00–07:00) and never during or 30 minutes before a recording. Files are deleted only
  after the app confirmed them and four weeks passed.
- **Self-update** from `recorder-v<x.y.z>` releases of this repo: never a downgrade, SHA-256
  checked against the release's `SHA256SUMS.txt`, installed beside the old version, run on
  trial; three failed starts, or no good heartbeat within 15 minutes, put the old version
  back, and that version is never installed again.
- **Disk.** Recordings that were not kept (console off, refused by the app) are deleted
  four weeks after they ended.

## Not done yet

- **Sound source**: the real one is a stub ("not implemented on this machine"). Until it
  exists, levels are unknown: no silence stop (recordings run to the 4-hour cap) and no
  "console was off" discard. Reaper's OSC meters are the likely source.
- **Reaper OSC action ids** (record 1013, stop 1016, refresh 41743) and the split by
  stop/record (a gap of a few milliseconds per split): unverified until hardware.
- **Battery/mains** reading via `Win32_Battery`: unverified until hardware.
- **Board mix, ffmpeg, analysis, clips, `reprocess`**: later slices.

## Known issues

- **Stops across tenants.** The app does not yet deliver `stopFor` (which recording a stop
  is for), so this recorder refuses a stop from one tenant while the other tenant's recording
  runs; that recording ends by its own rules. The server change is separate.

## Releasing

Bump `version` in `package.json`, merge, then publish a GitHub **pre-release** tagged
`recorder-v<version>`. `.github/workflows/build-recorder.yml` builds and attaches the three
files. A pre-release keeps the bridge's updater (which reads the repo's latest release)
away from it.

## Development

`npm ci` here, then `npm run typecheck` and `npm run build`. Tests run from the repo root:
`npx vitest run recorder/src`. Everything is tested against fakes in `src/testing/fakes.ts`;
nothing needs hardware, the network or Windows.
