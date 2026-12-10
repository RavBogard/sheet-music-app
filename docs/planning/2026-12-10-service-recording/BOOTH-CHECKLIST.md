# Service recording: booth check list

2026-12-10. From `research-capture.md`. Checks 1 to 8 can be done now, with what is in the booth today. Checks 9 to 15 need the new recorder box. Check 16 is a question for whoever runs the building network.

Write down what you see; photos of screens are fine. Send the answers to Daniel, who passes them to Claude.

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
12. **USB stereo recorder by OSC.** With a USB stick in the console, have the bridge send `/-stat/tape/state` with the value 4 (record; 0 is stop). Claude prepares this command. Note whether the console's recorder starts, and whether a file appears on the stick after stop.
13. **Console-off test.** With the box recording, switch the console off for one minute and on again. Note what the box and the app show, and whether recording resumed.
14. **Upstream speed.** From the Dante computer (or any wired computer on the building network), run a speed test at a quiet time and on a Saturday morning during a livestream. Note the upload figures.
15. **Remote screen test.** From home, over Tailscale, open RustDesk to the box during a test recording. Check the recording keeps going while connected and after disconnecting. Repeat with RDP and note any difference.
16. **Router rules.** Ask whoever runs the building network whether outbound UDP is allowed (Tailscale works best with it) and whether there is a guest or isolated network the box should not be on.
