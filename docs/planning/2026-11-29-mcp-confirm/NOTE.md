# Two-call confirmation on notify_band and the delete tools (2026-11-29)

`notify_band`, `delete_setlist`, `delete_chart`, `delete_template` and `delete_contact` on the
authoring MCP surface take two calls, on both tenants. The first runs every check, writes and sends
nothing, and returns a preview with a `confirmToken`. The second, with the same arguments and the
token, does it once. The web app's own routes are unchanged.

What the server enforces: two calls, a preview made for this person, tenant, tool and arguments, a
token that lasts ten minutes and works once, and a refusal when what the preview showed has changed
(setlist version, recipients and how each is reached, or the template, contact or chart shown). It
cannot verify that a person said yes; the tool descriptions and the guide tell the agent to show the
preview and wait.

No new environment variable, no rules or index change. Spent tokens are recorded in
`mcp_confirm_spent`, which only the server reads and writes.

## Known limits, accepted

- The token is tied to the person, not to one connection.
- The token is used up before the action runs, so an action refused after that needs a fresh preview.
- The last check and the delete or send are not one transaction; an edit landing in between is not seen.
- A `delete_chart` preview is not counted against the rate limit; the confirmed call is.
- Push devices, instrument, and the list of setlists made from a template are shown but not compared.

## Not covered

Mixer tools, `assign_musician`, row removal (`remove_track`, bulk tools, `commit_staged_changes`) and
`update_template` stay one call. They wait on Daniel.
