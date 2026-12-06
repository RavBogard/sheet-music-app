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

Follow-ups (not blocking)
- A menu entry for the rooms page (`/stage`); it needs labels in both languages.
- Expiry for the PDFs under `stage-sheets/` in storage.
- Wording pass on the new screens (Mark final, Copy share link, Download PDF, Room set-up,
  the conflict and finalize messages, the email text, the QR caption).
- Bridge: attach the `reconnected` handler earlier; a badge when commands are not landing.

Open for Daniel
- Photos of the three sanctuary set-ups in the Drive folder (slice D).
- Which wedge each mix feeds: mix 1 is named "David" with nobody on it, David is on mix 2,
  and Daniel is on mix 5 "Horn".
- Email: recipient addresses and wording approval before it is switched on.
