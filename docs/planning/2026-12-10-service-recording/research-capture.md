# Research: the unattended recorder box (capture, box, remote access, upload)

Date: 2026-12-10. Research only: no code was changed.

This builds on `docs/planning/2026-12-06-stage-maps/research-recording.md` (sections 0, 1.6, 1.7, A, B, H). What was solid there is not repeated. This file settles what was marked UNVERIFIED, adds what the owner's decisions now require (a dedicated box, remote desktop, health reports, self-update), and gives a shopping list.

Labels:

- **[sourced]**: from a web page; the URL follows. Prices were seen on or near 2026-12-10 and move fast this year (see 3.1).
- **[inference]**: my own reasoning. Check before relying on it.
- **UNVERIFIED**: could not be confirmed on a primary page. Several retailers and the Cockos forum refused automated fetches, so some prices come only from search-result snippets; they are marked.

Owner decisions taken as given: a small always-on box in the rack on the Dante network; about $1,000 all in; record every service in `today.json` from 20 minutes before; stereo board mix published the same night; stems uploaded overnight to cold storage and kept for good; remote access including remote desktop; outbound health reports and self-update; failures appear only as a badge in the app.

## 1. Dante Virtual Soundcard (DVS): the UNVERIFIED items

| Question | Answer | Label |
|---|---|---|
| Editions and prices | Standard 30-day $19.99; Standard single machine $49.99 (tied to one computer, works offline for good); Standard transferable $99.99 (one machine at a time, offline for good); Pro $124.99 a year, or a 1-year $124.99 / 3-year $299.99 term from resellers. Pro needs a periodic internet connection. | [sourced] https://www.getdante.com/products/software-essentials/dante-virtual-soundcard/compare |
| Channels at 48 kHz | Standard 64x64, Pro 128x128. 32x32 is well inside Standard. Standard allows up to 16 flows. | same page |
| Is Pro relevant? | No. Pro adds channels above 64, longer latency settings, more flows and virtual-machine installs. None is needed for 32 channels on real hardware. | [sourced] same page; VM rule: https://dev.audinate.com/GA/dvs/userguide/webhelp/content/minimum_system_requirements.htm |
| Dante Via | 16 channels per application; not a 32-track recording path. | [sourced] https://www.audinate.com/dante-via (from the earlier file) |
| Windows or Mac | Both. Windows 10 or 11; macOS 13 to 15. | [sourced] system requirements page above |
| Hardware | Dual-core CPU and 4 GB RAM minimum. Over 64 channels Audinate recommends an Intel i7 with 8 cores and 16 GB, and says AMD machines are not recommended. | [sourced] same page |
| Wired network | 1 Gb wired Ethernet, or a CDC-NCM USB 3.0 adapter (user must test it). Wi-Fi is not supported. | [sourced] same page |
| Activation | Every edition needs internet once to activate. | [sourced] compare page |
| Clock | Non-Pro licences need a hardware Dante device (or Dante Via on another computer) as clock leader. The console's Dante card is that device. | [sourced] https://www.getdante.com/releases/dante-virtual-soundcard/windows/dante-virtual-soundcard-v4-5-2-3-windows |
| After a reboot | DVS keeps running after its window is closed and after a restart (Audinate FAQ, cited in the earlier file). Known issue in the current release: **if the network adapter is missing at boot, the channel count resets to the default 8x8** (DS-2443). Also: DVS may vanish from Dante Controller if the PC is on LAN and Wi-Fi in the same subnet (DS-2481). Upgrading DVS resets the Windows default audio device. | [sourced] v4.5.2.3 release notes above |
| Latest version | v4.5.2.3 (7 Oct 2025) is the newest Windows release found; no 2026 release was found. | [sourced] same page; absence of a newer one is UNVERIFIED |
| Runs before login / as a service? | DVS has a background "DVS Manager service" and Windows-side Dante Discovery and ConMon services. Audinate does not document recording with nobody logged in. Separately, users report Windows 11 mutes audio devices when no user session exists. | [sourced] https://dev.audinate.com/GA/dvs/userguide/webhelp/content/possible_messages_on_startup.htm ; https://techcommunity.microsoft.com/discussions/windows11/windows-11-mutes-all-audio-devices-if-there-is-no-active-user-session/3860131 ; running headless is UNVERIFIED |

What this means **[inference]**:

- Buy the **$49.99 single-machine** licence. Do not buy Pro or Via.
- Plan on **auto-login of a dedicated standard user**, with the recorder started in that session. Do not count on recording with nobody logged in.
- The pre-service self-check must confirm the DVS channel count is still the configured value (not 8x8) and that the box has exactly one network path to the Dante subnet. Keep Wi-Fi off.
- If the box ever needs a new motherboard, a single-machine licence probably does not move. Transferable ($99.99) is the insurance if that matters. Whether Audinate will move a single-machine licence after a hardware failure is UNVERIFIED.

## 2. Reaper: the UNVERIFIED items

| Question | Answer | Label |
|---|---|---|
| Start recording without a person | No record-on-launch flag. Lua scripts passed on the command line run in order, and since 6.80 a project and a script can be passed together: `reaper.exe service.rpp start-record.lua`. A `__startup.lua` also runs at launch. `-nosplash`, `-ignoreerrors`, `-splashlog` (write startup messages to a log), `-close...:nosave:exit` exist. | [sourced] https://github.com/ReaTeam/Doc/blob/master/REAPER-CLI.md ; https://reaper.blog/2021/03/startup-actions |
| By OSC | Reaper reads OSC through a pattern file (`Default.ReaperOSC`); actions can be bound to OSC messages. A third-party OSC tool quotes the default file's `ACTION i/action t/action/@` line, so `/action/1013` would run action 1013. | [sourced] https://reaper.fm/sdk/osc/osc.php ; https://in-thread.sonic-pi.net/t/sonic-pi-osc-with-reaper/4092 ; the record pattern name and the id 1013 for "Transport: Record" are UNVERIFIED (check the Action List and the file on the box) |
| By script API | `CSurf_OnRecord`, `CSurf_OnStop`, `GetPlayState`, `Main_OnCommand`. | [sourced] (earlier file) |
| Headless at boot without login | Not possible in a useful sense: Reaper is a desktop program and needs a logged-in session. | [inference] |
| Split files without gaps | The "start new files every N MB" setting exists so long takes can continue past format limits; a manual "start new files during recording" action also exists. One forum user heard a small skip at a join, cause unconfirmed. No Cockos statement on sample-exact joins was reachable (the Cockos forum blocked fetching). | [sourced] https://homerecording.com/bbs/threads/reaper-is-splitting-my-wav-files.258839/ ; gaplessness is UNVERIFIED |
| Large files | Reaper's WAV writer has a "large files" option (Wave64); RF64 support is from general knowledge only. | [sourced] https://www.cockos.com/wiki/index.php/Render ; RF64 UNVERIFIED |
| BWF time reference on recorded files | Reaper can write a BWF (`bext`) chunk and can move items to their "source preferred position (BWF)". Whether a recorded take's time reference holds the wall-clock time of day, rather than the project position, was not found. | [sourced] https://www.soundonsound.com/sound-advice/q-how-can-export-pro-tools-project-mixing-reaper ; wall-clock content UNVERIFIED |
| Kill or power cut mid-recording | A forum reply says Reaper writes continuously, so files are generally intact up to an outage. A WAV whose header was never finalised can usually be recovered as raw PCM by skipping the header (Allen & Heath's documented method for its own recorders). WavPack files from a power cut were reported unopenable. | [sourced, anecdote] https://homerecording.com/bbs/threads/reaper-is-splitting-my-wav-files.258839/ (thread summary via search) ; https://support.allen-heath.com/hc/en-gb/articles/4402934227857-SQ-Recovery-of-corrupted-SQ-Drive-recordings ; https://hydrogenaud.io/index.php/topic,126911.0.html |

Design consequences **[inference]**:

- Do not rely on file splits being sample-exact. Make the **agent** split: every 15 minutes it tells Reaper to stop and immediately record again (or uses the "start new files" action), and it logs the wall-clock time of each split. A few milliseconds lost at a join inside a sermon or prayer is harmless; the joins are known and can be crossfaded. Test in the booth whether the built-in split is gapless (Booth check 9); if it is, use it instead.
- Do not rely on BWF for wall-clock time. The agent writes a sidecar JSON per file with the start time from the PC clock (NTP-synced), the Dante sample rate and the channel map.
- Record **mono WAV per track, one file per 15 minutes**. A power cut then costs at most the open 15-minute file per track, and even that is usually recoverable as raw PCM. Never record to FLAC or WavPack directly.
- A small UPS turns a power cut into a clean stop (the agent sees "on battery" over USB, stops, saves).

## 3. Alternatives for capture

| Option | Verdict | Why |
|---|---|---|
| **DVS + Reaper on Windows** | **Primary** | All parts exist and are scriptable; Reaper also renders mixes and is the album-export target. Weakness: needs a logged-in session, and gapless splitting and BWF time are unproven. |
| DVS + our own recorder (PortAudio/ASIO, e.g. python-sounddevice with ASIO enabled) writing WAV segments | **Second choice, build later only if Reaper misbehaves** | [sourced] ASIO works in python-sounddevice when built with ASIO (earlier file). [inference] Full control of splits, sidecars and meters, but crash handling and file finalising are ours to get right. Still needs a logged-in session for the ASIO driver (UNVERIFIED). |
| ffmpeg on Windows | Not suitable | [sourced] No ASIO input in ffmpeg (earlier file). Whether DVS's WDM mode exposes 32 channels to WASAPI capture is UNVERIFIED. |
| Linux + AES67 (PipeWire RTP, aes67-linux-daemon) | Not now | [sourced] PipeWire has an RTP/AES67 source module; aes67-linux-daemon gives an ALSA capture device. https://manpages.debian.org/testing/libpipewire-0.3-modules/libpipewire-module-rtp-source.7.en.html ; https://awesome.ecosyste.ms/projects/github.com%2Fbondagit%2Faes67-linux-daemon . [sourced] Music Tribe's card firmware note says AES67/Ravenna connection needs the RAV2SAP connection manager. https://cdn.mediavalet.com/aunsw/musictribe/xfrmEUV6qkKEyHodVffBcQ/jM48KklO-0K2HMs3-dheoA/Original/X-DANTE-KT_DN32-DANTE_Firmware_v4.0.pdf [inference] AES67 mode on the card, multicast flows of at most 8 channels each (4 flows for 32), PTP setup and SAP discovery: too many moving parts for an unattended box. |
| Linux + Inferno (open Dante) | Not now | [sourced] Alpha, reverse-engineered, "used in production" by its author; ALSA device visibility problems reported; needs a PTP daemon fork. https://github.com/teodly/inferno/ ; https://discourse.ardour.org/t/dante-on-linux-it-kinda-works/112442 |
| Dante Embedded Platform / DEP | Not researched further | [inference] An OEM product for device makers; not a fit for one box. UNVERIFIED. |
| Waves Tracks Live | Not for unattended use | [sourced] $49 since September 2026 (earlier file). No scheduling or remote control documented. |
| Boom Recorder, jack_capture | Not researched | Boom Recorder is Mac-only and jack_capture is Linux/JACK (general knowledge, UNVERIFIED). |
| X-Live card on the console | Not possible alongside Dante | [sourced] Behringer: the X-DANTE card is installed "in place of the X-USB card", i.e. it occupies the console's single expansion slot. https://www.behringer.com/en/products/0606-ABX [inference] X-Live needs the same slot, so the two cannot coexist. |
| **X32 USB-stick stereo recorder, started by OSC** | **Fallback (safety stereo)** | [sourced, unofficial] `/-stat/tape/state` takes 0..6 (stop, pause, play, record-pause, record, fast-forward, rewind); `/-stat/usbmounted` 0/1; `/-stat/tape/etime` elapsed seconds. https://www.scribd.com/document/819735371/Parameters (a copy of the X32 parameter list); primary reference is Patrick-Gilles Maillot's X32 OSC document https://sites.google.com/site/patrickmaillot/x32 (not opened). [sourced] Source selectable, default Main L/R. https://www.manualslib.com/manual/2613875/Behringer-X32.html?page=62 . Writing a value to start recording is UNVERIFIED (Booth check 12). |
| Livestream audio | Fallback (already works) | [code] The cutter already ingests stream audio (earlier file). |

**Recommendation:**

- **Primary:** DVS Standard single-machine + Reaper on Windows 11 Pro, driven by a small recorder agent. Sourced: licences, channel counts, command-line scripting, network rules. Inferred: reliability of auto-login + scripted start; agent-driven splits.
- **Fallback:** the agent (or the bridge core on the same box) starts the console's USB-stick stereo recorder over OSC at the same moment, and the livestream audio remains the stereo of last resort. The USB stick still needs a person to collect it, so it is insurance only. Sourced: the parameter names. Unverified: that the record command works by OSC.

## 4. The box

### 4.1 What it must do and why the size

- **CPU [inference]:** 32 tracks x 48 kHz x 24-bit is 4.6 MB/s of disk writes; FLAC encoding of 32 mono files runs many times faster than real time on any current Intel quad-core. An Intel N150 is enough for capture and FLAC; an i5 gives headroom for the bridge core, analysis and Reaper renders. Prefer Intel because Audinate warns against AMD at high channel counts ([sourced], 1 above).
- **Disk [inference]:** a 90-minute service is 24.9 GB raw, a 2-hour Shabbat morning 33.2 GB (earlier file). At about three services a week that is roughly 90 GB a week. **1 TB holds about 10 weeks of raw WAV; 512 GB about 5 weeks.** Either meets "several weeks". 2 TB is not needed.
- **RAM [inference]:** 8 GB is enough for Windows, DVS and Reaper recording; 16 GB if the bridge core and analysis will run here too.
- **Network:** wired Gigabit to the Dante switch ([sourced] above). A second port for the building LAN is helpful but not required if the Dante network has internet through the venue router (Booth check 4).

### 4.2 Prices in December 2026 (memory and storage shortage)

- **[sourced]** SSD prices rose sharply in 2026 (AI-server demand, NAND output cuts; TrendForce contract prices up 55-60% in Q2 2026). Snapshot 2026-12-06: Samsung 990 1 TB $189.99 (Amazon), Samsung 990 2 TB $369.99 (Amazon), cheapest 4 TB $499.99 (third-party). https://computingforgeeks.com/ssd-prices/
- **[sourced]** 16 GB DDR5 SODIMM: Crucial 5600 at $285.00 on 2026-12-09, against a tracked average of $242.78. https://rampricesusa.com/products/B0BLTGMCB7
- **[inference]** So a **pre-built** mini PC that already includes RAM, SSD and Windows Pro is better value this winter than a barebones box plus parts.

### 4.3 Candidates

| Box | Price seen | Facts | Fit |
|---|---|---|---|
| **Lenovo ThinkCentre M70q Gen 5 Tiny**, i5-14400T, 16 GB, 512 GB, Windows 11 Pro | **$864.99** sale at CDW (list $1,408.99); Newegg $1,051.61; Staples about $1,398 | Gigabit Ethernet, Wi-Fi 6E. UNVERIFIED on a primary page: prices came from search-result snippets on 2026-12-10 (CDW, B&H, Staples refused fetching; another CDW page showed $1,579.99, so the sale may not hold). Intel I219 NIC, second M.2 slot and the BIOS "after power loss" option are from general knowledge of the ThinkCentre Tiny line, UNVERIFIED. | **Recommended.** Business-class BIOS and firmware updates, quiet fan, Windows Pro included (needed for Group Policy update control and as an RDP host). |
| Protectli Vault Pro VP2430e, N150, fanless | **$419** barebones; backorder, expected in stock 2026-12-22 | **[sourced]** 4x Intel I226-V 2.5GbE, fanless, 1 DDR5 SODIMM up to 64 GB, 1 NVMe slot (+ optional 2.5" SATA), 12 V 60 W external supply, -10 to 50 C, AMI or coreboot firmware. https://protectli.com/product/vp2430e/ ; https://kb.protectli.com/kb/vp2430-hardware-overview/ | Best hardware match (fanless, Intel NICs, built for 24/7), but with RAM ($285) + 1 TB ($190) + Windows it lands around $900 before licences. Choose it if silence and a second NIC matter more than budget. |
| Beelink EQ14, N150, 16 GB, 500 GB, Windows 11 | MSRP $229 at its 2025 launch; current price UNVERIFIED (beelink.com rate-limited the fetch) | Sources disagree on 1 GbE vs 2.5 GbE and the NIC chip is unnamed. https://www.neowin.net/reviews/beelink-eq14-review-office-class-mini-pc-powered-by-the-new-intel-twin-lake-n150/ (via search). Internal power supply and Windows edition UNVERIFIED. | Budget option only if the price is still near $250; consumer firmware, unknown NIC. |
| ASUS NUC 14 Pro (Core Ultra 5) | Barebones $486.99 at CDW, backordered (snippet) | 2.5 GbE listed; chip unnamed. | Needs RAM + SSD + Windows at shortage prices; not better than the Lenovo. |

### 4.4 UPS

- **APC Back-UPS 600VA (BE600M1)**: $79.99 Staples, $80.00 Dell, $83.99 Walmart (search snippets, 2026-12-10; UNVERIFIED on the pages). USB data port lets Windows see "on battery". [inference] A tiny PC draws well under 50 W, so 330 W runs it for a long time; put the Dante switch on it too, not the console.

## 5. Unattended operation on Windows

1. **Power on after power loss.** Set the BIOS "After Power Loss" (Lenovo) or equivalent to **Power On**. Also enable Wake-on-LAN. [inference; exact menu name UNVERIFIED until the box arrives]
2. **Session.** One local **standard** (non-admin) user, `recorder`, auto-logs on. Sysinternals Autologon stores the password as an LSA secret, but **any administrator can recover it** ([sourced] https://technet.microsoft.com/en-au/bb963905). So: a long random password used nowhere else, no Microsoft account, BitLocker on, and the account has no network shares or cloud rights. The screen locks immediately after auto-logon (a logon task runs `rundll32 user32.dll,LockWorkStation`); the programs keep running. [inference]
3. **What runs where [inference]:**
   - A **Windows service** (LocalSystem or a service account): the watchdog. It holds the heartbeat, the uploader, the disk guard and self-update, and restarts the session-side recorder if needed. Nothing here needs audio.
   - A **logon task** in the `recorder` session: the agent's audio half, which launches Reaper with the service project and script and talks to it by OSC on localhost.
   - This mirrors the bridge's existing scheduled-task watchdog ([code] `bridge/watchdog/`).
4. **Windows Update.** Windows 11 Pro allows active hours of up to 18 hours ([sourced] https://learn.microsoft.com/windows/deployment/update/waas-restart) and, by Group Policy "Configure Automatic Updates", a scheduled install day and time ([sourced] https://technet.microsoft.com/en-us/itpro/windows/manage/waas-wufb-group-policy). Set installs for a weekday 03:00 (Tuesday or Wednesday, never Thursday night to Saturday), defer feature updates by 365 days, and let the agent refuse a restart within 4 hours of any service in `today.json` (it can pause updates via policy when a service is near). The five-week pause limit is from a secondary source only, UNVERIFIED. DVS upgrades reset the default audio device ([sourced], 1), so DVS is updated by hand only.
5. **Clock.** Sample clock: Dante PTP from the console's card ([sourced], 1). Wall clock: Windows time service against `time.google.com` or `pool.ntp.org`, polled hourly; the self-check fails if the offset exceeds 1 second. [inference]
6. **Disk-full guard [inference].** Before each service the agent needs free space for two of the longest services (about 70 GB). If short, it deletes the oldest WAV that is already uploaded and checksum-verified (never an unverified one). If still short, it records anyway and raises the badge.
7. **File-growth watchdog [inference].** During recording, every 30 s: every armed track's current file grew, and the DVS input is not all digital zero. Twice in a row failing: stop Reaper, restart, record into new files, log the gap.
8. **Pre-service self-check, 60 and 25 minutes before [inference]:**
   - DVS running, channel count as configured (not 8x8, see DS-2443), one Dante interface.
   - Dante device list contains the console card and DVS's receive channels 1-32 are subscribed (via Dante Controller's state is not scriptable from the free tools; the practical test is the next item). UNVERIFIED whether subscription state can be read programmatically without Dante Domain Manager.
   - A 2-second test capture: channels expected to carry signal (the room mic, an always-on ambience pair or the main mix on card outputs 31-32) are above digital silence.
   - Reaper answers on OSC; disk guard passes; clock offset passes; UPS on mains.
   - Result goes into the heartbeat. A failure here is the badge in the app, while there is still time.
9. **Is the console off? [inference]** Three independent signs, in order: the X32 does not answer OSC (`/xinfo` or `/status` on UDP 10023, which the bridge already uses) within 3 tries; the console card disappears from Dante discovery; all 32 inputs are exact digital zero. If the console is off at T-20, the agent still starts recording (it may be switched on late) and retries the checks every minute; if it is still off at the service's end, the recording is discarded and the badge says "console was off".
10. **Health reports and self-update [inference].** The agent posts a heartbeat every 5 minutes, and at every state change, to an app endpoint with a per-device token: version, last check result, free disk, upload queue, last recording. The app's existing missing-heartbeat cron pattern (`bridge-watch`) turns staleness into the badge. Self-update: the watchdog service checks a signed release manifest nightly, installs only when no service is within 6 hours, keeps the previous version, and rolls back if the next heartbeat does not arrive. Reuse the bridge's release-build pipeline.

## 6. Remote access and remote desktop

### 6.1 Options

| Option | Fit for this box | Facts |
|---|---|---|
| **Tailscale** (network) | Yes: outbound only, no inbound ports. | [sourced] "Run unattended" keeps the Windows client up with nobody logged in; forum users report it sometimes only connects after a logon, which auto-logon covers. https://tailscale.com/kb/1088/run-unattended ; https://forum.tailscale.com/t/tailscale-doesnt-connect-until-someone-logs-into-windows/2624 . The free Personal plan is for non-commercial use (6 users). Standard is $8 per user per month and nonprofits get 50% off by coupon from support, so about $4 per user per month. https://tailscale.com/pricing ; https://tailscale.com/kb/1154/free-plans-discounts/ . Whether a congregation may use the Personal plan is UNVERIFIED; assume Standard. |
| Microsoft RDP over Tailscale | Usable, with a catch | [inference] RDP needs Windows Pro. Connecting by RDP takes over the auto-logged-on console session; on disconnect that session is left disconnected rather than back at the console, and RDP swaps the session's audio devices. Whether DVS ASIO and Reaper keep recording through that is UNVERIFIED. Use RDP only when no service is near, and have a script that hands the session back to the console (`tscon`). |
| **RustDesk** (open source) over Tailscale | **Recommended for the screen** | [sourced] Installed as a service it works at the Windows login screen, with a permanent password. https://rustdesk.com/blog/rustdesk-unattended-access-setup . 2FA and pre-configured installers are in the paid server (sources conflict on the free build). [inference] RustDesk shows the existing console session instead of creating a new one, so recording is undisturbed. Its "direct IP access" mode can connect over the Tailscale address with no relay server; that mode's behaviour on the current build is UNVERIFIED (Booth check 15). |
| Chrome Remote Desktop | Acceptable alternative | [sourced] Admin policies can restrict it to LAN/VPN only, require curtain mode (Pro only) and bind it to a matching account. https://support.google.com/chrome/a/answer/2799701 . [inference] Works through the Google Workspace for Nonprofits identity with its MFA; but it relays through Google and cannot be limited to the tailnet unless firewall traversal is turned off. |
| TeamViewer | Not recommended | [sourced] 30% off for registered nonprofits. https://www.teamviewer.com/en/global/nonprofit-discount/ [inference] Still a paid seat each year, and a common attack target. |
| AnyDesk, Parsec | Not researched in depth | Parsec is built for low-latency gaming and AnyDesk's nonprofit terms were not found (UNVERIFIED). |

### 6.2 Recommendation and lock-down list

**Tailscale for the network, RustDesk (direct to the Tailscale address) for the screen, RDP over Tailscale for admin work away from service times.**

Lock-down list [inference unless marked]:

1. No inbound port forward on the synagogue router, ever. Nothing listens on the public internet.
2. Tailscale tailnet owned by an organisation Google Workspace account with MFA, not a personal account. Two admins at most.
3. Tag the box `tag:recorder`. ACL: only the admin group may reach it, and only on the RustDesk port, RDP 3389 and SSH; the box itself may reach nothing on the tailnet. Tailscale key expiry stays on for admin laptops; it is disabled for the box only (the box is tagged).
4. Windows firewall: RDP and RustDesk accept connections only from the Tailscale range 100.64.0.0/10 and the Tailscale interface.
5. RustDesk: permanent password 20+ random characters, stored in the admin password manager; "direct IP access" only; public relay disabled if the setting exists; no unattended file transfer.
6. Windows accounts: `recorder` (standard, auto-logon, nothing else); one admin account with a long password, used only through RDP/RustDesk; the built-in Administrator disabled. Network Level Authentication on for RDP.
7. BitLocker on the system drive, recovery key in the admin password manager (the box sits in a public building).
8. Never on the box: the Firebase/Google service-account JSON, the app's admin credentials, a browser signed into a personal or admin Google account, Dropbox or Drive sync.
9. Upload credentials are the per-device token of section 7, revocable from the app.

## 7. Upload straight to Google Cloud Storage

- **[sourced]** A resumable session URI is valid for one week, "acts as an authentication token", can be created by a server and handed to another client, and lets the client ask for the stored offset and resume from there. Chunks must be multiples of 256 KiB. https://docs.cloud.google.com/storage/docs/resumable-uploads
- **[sourced]** Google says signed URLs are generally unnecessary for resumable uploads: the server starts the session and passes the session URI. Signed URLs last at most 7 days. https://docs.cloud.google.com/storage/docs/access-control/signed-urls
- **[sourced]** Workload Identity Federation can trust X.509 client certificates (mTLS) from a CA you register, issuing short-lived Google credentials without a key file. https://docs.cloud.google.com/iam/docs/workload-identity-federation-with-x509-certificates . Launch stage (GA or preview) UNVERIFIED.

Recommended design [inference]:

1. **Per-device token, app-minted sessions.** The box holds one random device token (in the Windows credential store, readable only by the watchdog service). For each file it calls the app: "upload session for service S, track T, part P, size N, sha256 H". The app checks the token, that the path is inside `services/S/...` of the right bucket, that the object does not already exist, and starts a resumable session with its existing server credentials, scoped by `x-goog-if-generation-match: 0` so nothing can be overwritten. It returns the session URI.
2. The box uploads in 8 to 32 MiB chunks, resumes after any break by asking for the offset, and calls the app's "complete" endpoint, which checks size and hash (CRC32C/MD5 from the object metadata) before writing the Firestore record. The local WAV is deletable only after this.
3. **Revocation:** delete the token in the app and the box is cut off at once; outstanding session URIs live at most a week and can only finish their own object.
4. WIF with an X.509 device certificate is the stronger long-term option (no shared secret with the app) but needs a small CA and more setup; not needed for one box.
5. **Bandwidth.** Stereo mix and analysis upload immediately after the service. Stems start at 23:00 and stop at 07:00, and never during a scheduled service or the 30 minutes before (the agent knows the schedule). rclone's `--bwlimit` timetable is one way to do this ([sourced] https://rclone.org/docs/); the agent's own uploader with a token bucket is simpler with app-minted sessions. Compress to FLAC before uploading stems (about half the bytes; earlier file).
6. At 20 Mbps up, 8.6 GB of pruned FLAC takes about an hour; at 10 Mbps about 2 hours. A night window easily covers one service. (Arithmetic from the earlier file.)

## Recommended rig

- **Box:** Lenovo ThinkCentre M70q Gen 5 Tiny (i5-14400T, 16 GB, 512 GB, Windows 11 Pro) on the Dante switch by cable, Wi-Fi off. If it has a free second M.2 slot, add a 1 TB recording drive; if not, record to the 512 GB drive (about 5 weeks of raw WAV).
- **Software:** DVS Standard single-machine licence (32x32 at 48 kHz); Reaper (discounted licence) recording 32 mono WAV tracks plus the board mix on card outputs 31-32 if free; the recorder agent (a watchdog service + a session-side controller, built from the bridge's code and release pipeline).
- **Triggering:** `today.json`, start at T-20, stop by silence rule or cap (earlier file A.5); 15-minute agent-controlled splits; sidecar JSON with wall-clock times.
- **Fallback:** console USB-stick stereo recorder started by OSC at the same moment; livestream audio as before.
- **Power:** APC BE600M1 with USB; BIOS power-on after loss.
- **Remote:** Tailscale (nonprofit Standard) + RustDesk over the tailnet; RDP over Tailscale for admin work outside service windows.
- **Upload:** per-device token, app-minted resumable GCS sessions, overnight window for stems.
- **Later:** the bridge core can move onto this box (`research-monitors-bridge.md`, "Where it runs"), which removes the "studio PC is switched off" problem for monitor work too. [inference] The i5 has the headroom for this; the N150 options are tighter.

## Shopping list

| Item | Price | Where seen, date | Status |
|---|---|---|---|
| Lenovo ThinkCentre M70q Gen 5, i5-14400T/16 GB/512 GB/Win 11 Pro | $864.99 (sale; list $1,408.99) | CDW, search snippet 2026-12-10 | UNVERIFIED on the page; price unstable |
| 1 TB NVMe (Samsung 990), only if a second M.2 slot exists | $189.99 | Amazon via computingforgeeks.com/ssd-prices, snapshot 2026-12-06 | [sourced] aggregator |
| Dante Virtual Soundcard, Standard single machine | $49.99 | getdante.com compare page, 2026-12-10 | [sourced] |
| Reaper discounted licence (nonprofits qualify) | $60 | reaper.fm/purchase.php (earlier file, Dec 2026) | [sourced] |
| APC Back-UPS 600VA BE600M1 | $79.99 | Staples, search snippet 2026-12-10 | UNVERIFIED on the page |
| Short Cat6 patch cables (2) | about $10 | not looked up | UNVERIFIED |
| Tailscale Standard with 50% nonprofit coupon, 2 admins | about $96 a year | tailscale.com/pricing and discount docs, 2026-12-10 | [sourced] list price; coupon amount per Tailscale docs |
| RustDesk client (open source) | $0 | rustdesk.com | [sourced] |

**Total one-time: about $1,065 without the extra drive, $1,255 with it** (plus about $96 a year for Tailscale). [inference] To stay near $1,000: skip the extra drive (512 GB still holds about 5 weeks of raw WAV), or choose the Protectli/Beelink route if the Lenovo sale has ended. If the Lenovo sale is gone, a comparable business mini PC (Dell OptiPlex Micro, HP Elite Mini) with an Intel NIC and Windows 11 Pro at or under $900 is an equal substitute (UNVERIFIED prices).

## Booth check list

Numbered checks a non-expert can run. Write down what you see; photos of screens are fine.

1. **Which computer records today?** Find the existing Dante computer. Note make, model, Windows or Mac, and whether it stays on between services.
2. **Which recording program?** On that computer, open the Start menu (or Applications on a Mac) and note any of: Reaper, Waves Tracks Live, Pro Tools, Logic, Ableton, Audacity, Mixbus, Studio One. Open the one the team uses, choose Help > About, and photograph the version and licence screen.
3. **Which Dante licence?** Open Dante Virtual Soundcard. Photograph the Settings and Licensing tabs: edition (Standard / Pro), licence type (single machine, transferable, 30-day, subscription), channel count, latency, network interface. If DVS is missing, also look for "Dante Via".
4. **Does the Dante network reach the internet?** On the Dante computer, unplug Wi-Fi (or turn it off) and open any website. Write down whether it loads. Then note whether the Dante switch has a cable to the building network or router.
5. **Dante Controller.** Open Dante Controller (free). Photograph the Routing view and the Device Info view: the console card's name, which DVS channels receive from which console channels, sample rate, and which device is clock leader.
6. **Console card outputs.** On the X32, open Routing > Card Out (or the "Card Out" page). Photograph it. Note whether any card outputs 31-32 are free for the main mix.
7. **How many inputs are in use?** Count the console channels with something plugged in on a busy service (from the scribble strips or the stage plot).
8. **Power and rack.** Is there a free rack shelf or a spot within 1 m of the Dante switch? Is there a free power outlet? Are there spare ports on the Dante switch? Photograph the switch with its make and model.
9. **Gapless split test (once the box is set up).** Record 32 tracks for 40 minutes with Reaper's "start new files every" at 1024 MB. Play a steady sine or a metronome into one channel. Listen to each join, or ask for the files to be checked by script. Note any click.
10. **Kill test.** During a recording, end Reaper in Task Manager. Then, separately, pull the box's power plug (UPS bypassed). Note which files open in Reaper or Audacity afterwards.
11. **Cold-boot test, ten times.** Turn the power off at the wall, then on. Without touching keyboard or mouse, check after 5 minutes: the box is on, DVS shows the right channel count (not 8x8), Dante Controller shows the box subscribed, the agent's heartbeat shows in the app.
12. **USB stereo recorder by OSC.** With a USB stick in the console, have the bridge send `/-stat/tape/state` with the value for record (4 in the list above). Note whether the console's recorder starts, and whether a file appears on the stick after stop.
13. **Console-off test.** With the box recording, switch the console off for one minute and on again. Note what the box and the app show, and whether recording resumed.
14. **Upstream speed.** From the Dante computer (or any wired computer on the building network), run a speed test at a quiet time and on a Saturday morning during a livestream. Note the upload figures.
15. **Remote screen test.** From home, over Tailscale, open RustDesk to the box during a test recording. Check the recording keeps going while connected and after disconnecting. Repeat with RDP and note any difference.
16. **Router rules.** Ask whoever runs the building network whether outbound UDP is allowed (Tailscale works best with it) and whether there is a guest or isolated network the box should not be on.

## Still unknown

1. Whether DVS and Reaper record reliably after an unattended cold boot with auto-logon, ten times out of ten (Booth check 11). This is the single biggest risk; everything else has a known workaround.
2. Whether Reaper's own file splits are sample-exact on 32 tracks, and whether its BWF time reference carries wall-clock time (Booth check 9). The design does not depend on either, but would be simpler if both hold.
3. Whether an RDP connection disturbs a running ASIO recording (Booth check 15); the recommendation avoids depending on it.
4. Whether the X32 USB recorder can be started by OSC (Booth check 12).
5. Whether the current Lenovo price holds, and the M70q Gen 5's second M.2 slot, NIC chip and BIOS power-on option (check Lenovo's PSREF sheet before ordering; it would not open here).
6. What the existing Dante computer runs and which DVS licence it holds (Booth checks 2-3). If it is a transferable licence that is no longer used, it could move to the new box and save $49.99.
7. Whether the congregation qualifies for TechSoup/Microsoft and Tailscale nonprofit pricing.
8. Whether the Dante network has internet access, or the box needs a second network port (Booth check 4). Only the Protectli has four ports; the Lenovo would need a USB Ethernet adapter, which DVS supports only if CDC-NCM and tested.
9. Whether Dante subscription state can be read by a script without Dante Domain Manager; the self-check relies on signal instead.
