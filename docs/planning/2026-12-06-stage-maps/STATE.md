# Stage maps — state

2026-12-06

- Interviewed Daniel (three rounds), ran five research passes (files beside this one), wrote
  `DESIGN.md`.
- GATE: design approval — proceeded because Daniel chose "design and build straight through".
- GATE: staff email on "final" — built but OFF by default; switching it on needs his addresses
  and wording approval (messages to real people).
- GATE: publish-everything for recordings, no rights flag — his decision after hearing the
  JLicense caveat; applies to the later recording project.
- Slices A (model + tools) and B (bridge honesty fixes) dispatched in parallel; C (web) follows A.
- Slice B merged as #101 (bridge honesty fixes). No bridge release built yet: held until the
  desk-off-at-boot path is tried on the studio PC, or Daniel says to publish.
- Slice A merged as #102 (model, rules, derived lists, renderer, 14 MCP tools). Review found
  recipient emails on a publicly readable doc and an unbounded chair count; both fixed before
  merge (settings now in server-only `org_private`, chair and document size caps).
- The setlist does not carry a plan pointer: the plan id is derived from the setlist id, and
  only setlist-ops may write setlists.
- GATE: switched `stageMaps` on in production for crc and brotherslazaroff with
  seed-org-configs (dry run showed exactly one field per tenant; 0 drift after) — proceeded
  because the feature is additive and Daniel asked for both tenants. Manifest:
  docs/planning/2026-10-12-multitenant/manifests/seed-org-configs-2026-12-06T17-44-03-301Z.json.
  Temp credentials deleted after.
- Slice C (web, share link, PDF, gig packet page, email off) dispatched.
- Slice C merged as #103. Review found that the stage collections were writable from the
  browser, which let one tenant squat another's plan id and skip the size caps; client writes
  are now denied in the rules and every write goes through the server. A double URL decode of
  the setlist id was also fixed. Left as is, by decision: a draft is visible to anyone holding
  its share link (err public), and a share link opens on either host.
- GATE: published bridge 10.0.9 (non-draft release, reaches the studio PC by auto-update) —
  proceeded because Daniel answered "Publish now". The studio PC was off at the time
  (last seen on 10.0.8); confirm the version with get_bridge_health when it is next on.
- No public floor plan of the sanctuary was found. Daniel will put event photos in the Drive
  folder "Stage maps - sanctuary photos" (id 1R7OuBdMEa5EWiEEExxk_N6EYLyl7HpTN); the room and
  its three layouts are drawn from those.
- Wedge mixes are read from the app (buses 1-5 and their assignments), not typed in again.

- Follow-ups merged as #104: menu entry "Stage maps" (both languages, leaders only), old
  stage PDFs deleted once past their download window, bridge `reconnected` handler attached
  before connect. PDFs stored under the earlier path scheme are not cleaned.

Monitors from the map (design in `DESIGN-MONITORS.md`)
- Daniel decided (popups, 2026-12-06): wedge control runs on the service day (06:00 local, or
  the finalize time if later, until one hour after the end); the usual mix updates itself
  after each service, last five kept, one-tap "undo last week"; strips show name + instrument
  in 12 characters, a wedge mix is named after its person and shares one colour with that
  person's channels, everything else white; the scene-recall warning wording is approved
  ("A service is under way. Recalling this scene resets every channel and every wedge, and
  can change what the room hears. Recall anyway?" / "Recall now" / "Cancel").
- Slice A (server: grants from the plan, usual mixes, desk plan, cron, rules, MCP reads) and
  slice B (bridge desk sync, PR #105) dispatched in parallel. C (web) follows A; D (scene
  recall) follows B and the real-desk checks.
- Review of #105 found eight problems, sent back as one fix round. The two serious ones: the
  service-start freeze was checked only at the start of a pass, and a usual mix could load a
  second time over a hand-set wedge after a bridge restart. Also: a non-numeric grant window
  never expired, a malformed plan was half-applied, loads could reach any bus 1-16 and not
  only the wedge mixes, a reply with no value read as "off", service length fixed at two
  hours, and a retry write without a lease re-check. Holding: lease and socket checks,
  address construction, level clamping, single-flight.
- #105 merges after slice A (its type check needs A's `src/types/monitor.ts`). Colour writes
  are built off (`DESK_SYNC_WRITE_COLOURS = false`).
- Slice A merged as #106. Review findings fixed before merge: grants are written only once
  their window is open; a failed read changes nothing; each load carries a `loadKey`
  (setlist + bus + person) so a re-finalize does not reload a usual mix; two services on one
  day never overlap on a bus; hand assignments go through one server endpoint in a
  transaction and win until they expire; an idle desk plan is published when there is no
  service or the plan fails validation; a dead desk is never saved as a usual mix.
  Decided by the lead: band leaders keep assign/unassign through MCP (the builder had removed
  it); an undo after the mix has loaded takes effect from the next service.
- Slice B merged as #105 after three fix rounds (a second and third were allowed because the
  findings were audible-in-a-service failures). Known limit left in: a hand move made after a
  bridge's last save is forgotten if that bridge dies before saving again.
- GATE: hotfix #107 straight after #106 went live — proceeded because #106 stamped every
  standing wedge assignment with an expiry at the end of the next day, which would have
  removed the band's wedge control with no sanctuary plan to replace it. Standing assignments
  (no expiry) are now never stamped, expired or removed and do not block a plan grant. A
  repair, active until 2026-12-07 06:00 UTC only, restores entries the first release stamped;
  the repair code can be deleted after that.
- Slice C (web) is PR #108. Review found one problem, fixed: with the released bridge (which
  writes no desk-sync) every service with a final plan would have raised a false "not
  confirmed" alert. The usual-mix buttons show only on a wedge held from a final plan.
- No bridge release until three checks on the real console: the colour addresses, name
  read-back at 12 characters, and how the fade-in sounds. Releasing is a gate.

Follow-ups (not blocking)
- Wording pass on the new screens (Mark final, Copy share link, Download PDF, Room set-up,
  the conflict and finalize messages, the email text, the QR caption).
- Bridge: a badge when commands are not landing.

Open for Daniel
- Photos of the three sanctuary set-ups in the Drive folder (slice D).
- Which wedge each mix feeds: mix 1 is named "David" with nobody on it, David is on mix 2,
  and Daniel is on mix 5 "Horn".
- Email: recipient addresses and wording approval before it is switched on.
