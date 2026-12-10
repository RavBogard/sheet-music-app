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
