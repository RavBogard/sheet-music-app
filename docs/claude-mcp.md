# Connecting Claude to centralreform.live

The app exposes an **MCP server** so you can ask Claude — in Claude Desktop, Claude.ai on the web, or Claude Code — about your setlists and song library in plain language.

> **Phase status:** read-only tools are live (list/view setlists, search the library, view a song). Tools that *change* setlists (create, add tracks, reorder) are a later phase.

## 1. Generate an access token

1. Open **Settings** in centralreform.live.
2. Find the **Integrations → Claude / MCP Access** section.
3. Type a label (e.g. "Claude Desktop") and click **Generate**.
4. **Copy the token immediately** — it starts with `crl_live_` and is shown only once. If you lose it, revoke it and generate a new one.

Each token belongs to your account. Anything Claude does through it acts as you.

## 2. Connect Claude

The MCP endpoint is:

```
https://www.centralreform.live/api/mcp
```

### Claude Desktop / Claude.ai (web)

1. **Settings → Connectors → Add custom connector**.
2. **URL:** `https://www.centralreform.live/api/mcp`
3. **Authentication:** Bearer token — paste your `crl_live_...` token.
4. Save. Claude will list the available tools once connected.

### Claude Code

```bash
claude mcp add centralreform-live https://www.centralreform.live/api/mcp \
  --header "Authorization: Bearer crl_live_your_token_here"
```

## 3. What you can ask

Once connected, try:

- "Show me my upcoming setlists"
- "What songs are on the setlist for next Shabbat?"
- "Find songs in G with a BPM under 80"
- "Look up the song 'Lecha Dodi'"

### Tools available (read-only)

| Tool | What it does |
|---|---|
| `list_setlists` | Lists setlists, newest first; optional date range |
| `get_setlist` | One setlist with its tracks in performance order |
| `search_library` | Searches songs by title, with optional key / BPM filters |
| `get_song` | One song's metadata (title, key, BPM, vocal lead) |

Tools return metadata only — never chart PDF files.

## 4. Managing tokens

Back in **Settings → Integrations → Claude / MCP Access** you can see every active token (label, when created, when last used) and **revoke** any of them. Revocation is immediate — a revoked token stops working on its next request.

## 5. Protocol versions and the server stack

Since 2026-11-29 one endpoint serves **MCP revision 2026-07-28** next to the 2025 revisions
(2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25). A client that speaks 2026-07-28 (Claude Code's
v2 runtime, and claude.ai connectors where it is switched on) uses it with no handshake: it sends
`server/discover` or a request directly, with the per-request `_meta` envelope and the
`MCP-Protocol-Version`, `Mcp-Method` and `Mcp-Name` headers. Every other client keeps opening with
`initialize`, exactly as before. Nothing about connecting changes: the same three addresses
(`/api/mcp`, `/api/ops/mcp`, `/api/platform/mcp`), the same bearer tokens, the same OAuth sign-in.

What a 2026-07-28 client sees that a 2025 one does not:

- `tools/list` carries `ttlMs: 300000` and `cacheScope: "private"`: a client may keep the list
  for five minutes, per connection. Lists differ per tenant, per role and per bearer (a
  `crl_read_` reader sees three tools), so they are never shared between users.
- Capabilities advertise `listChanged: false`. The server never pushes a "tools changed" notice;
  a `subscriptions/listen` request is acknowledged with nothing and closed at once.
- A header that disagrees with the body is refused (`-32020`); an unknown revision is refused
  with the list of supported ones (`-32022`); `ping` is gone from 2026-07-28 (2025 clients keep it).

The stack, for maintainers: `@modelcontextprotocol/server` 2.4 (`src/lib/mcp/transport.ts`, the
SDK's own `createMcpHandler`), with the bearer verified in our code in front of it
(`build-handler.ts`, `platform/handler.ts`, using `mcp-handler` 2.4's `withMcpAuth` for the 401
challenge) and handed to the SDK explicitly. No sessions are issued (`Mcp-Session-Id` is never
sent, and a stale one is ignored). Every answer says `Cache-Control: no-store`.
Answers now stream instead of being buffered whole, so a call that hits the 60 s function limit
leaves a cut-off stream rather than a 504. The chart drop zone, rebuilt on ext-apps 2.x, has not
yet been seen rendering inside Claude. The notes and the
parity record are in `docs/planning/2026-11-29-mcp-transport-swap/`.

## 6. Security notes

- The token is stored hashed — the app never keeps the raw value, which is why you only see it once.
- Treat the token like a password. If a device is lost or a token leaks, revoke it.
- Revoke tokens you no longer use.
