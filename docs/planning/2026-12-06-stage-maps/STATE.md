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

Open for Daniel
- A description or sketch of the sanctuary and its three layouts (slice D).
- Bridge release: say when to publish the new bridge version (it reaches the studio PC by
  auto-update).
- Email: recipient addresses and wording approval before it is switched on.
