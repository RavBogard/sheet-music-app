# MCP transport swap: SDK v2 and MCP 2026-07-28 (2026-11-29)

## What moved

The MCP server moved from `@modelcontextprotocol/sdk` 1.29 + `mcp-handler` 1.1 (+ ext-apps 1.7) to
`@modelcontextprotocol/server` 2.4 + `mcp-handler` 2.4 (+ ext-apps 2.0.4). One endpoint per surface
now serves MCP revision 2026-07-28 next to the 2025 revisions. No tool changed: names, input
schemas, behaviour, tenant isolation, the read-only (`crl_view_`) and reader (`crl_read_`) gates
and credential handling are as they were.

- `src/lib/mcp/transport.ts` (new) is the transport: the SDK's own `createMcpHandler`, with
  `legacy: "stateless"` (2025 clients served from the same factory, no sessions), the exact address
  only (any other path: the same 404 mcp-handler 1.x gave), `listChanged: false` on every
  capability, a `tools/list` cache hint of 5 minutes, private, and the 4.5 MB body limit Vercel
  already imposed (the SDK's own default is 4 MiB, which would have refused inline uploads that
  worked).
- `build-handler.ts` and `platform/handler.ts` verify the bearer in our code exactly as before
  (verifyBearer; the platform gate; mcp-handler's `withMcpAuth` for the same 401 challenge) and pass
  the verified AuthInfo explicitly down to the SDK. The exported route handler takes the Request
  only (Next.js's `{ params }` is dropped). Nothing reads `req.auth`.
- mcp-handler 2.x's own `createMcpHandler` is not used: it turns on OpenTelemetry spans by default
  (and Sentry registers a tracer provider here), and it takes the caller only from `req.auth`.
  From mcp-handler we use `withMcpAuth` and the two OAuth metadata helpers, nothing else
  (sdk-imports.test.ts holds that).
- Input validation: the SDK is handed a pass-through Standard Schema whose JSON Schema is the real
  one; our wrapper validates and answers the house `validation_error` envelope as before.
- `zod-envelope-remap.ts` is gone: every tool validates in the wrapper, so the rewrite never fired,
  and on v2 it would have turned real JSON-RPC `-32602` errors (an unknown tool, a bad 2026
  envelope) into fake tool results. No response is buffered for it any more.
- The `crl_read_` gate refuses a body it cannot parse itself (it used to pass it on), and a refusal
  of a 2026 request carries `resultType: "complete"`.
- Every MCP answer and 401 says `Cache-Control: no-store`.

## What a client can now do

A 2026-07-28 client (Claude Code's v2 runtime; claude.ai connectors where it is on) talks to the
same addresses with no `initialize`: `server/discover`, then requests carrying the `_meta`
envelope and the `Mcp-Method` / `Mcp-Name` headers. It may cache `tools/list` for 5 minutes per
connection. A `subscriptions/listen` is acknowledged with nothing and closed. A 2025 client sees
the same answers as before, except the differences listed below.

## Differences from the v1 stack (all of them)

Pinned by `src/lib/mcp/__tests__/transport-parity.test.ts` (the v1 stack's answers to 182 requests,
captured on 6821314's packages, replayed through the real routes) and
`tool-list-schemas.golden.test.ts` (every advertised tool entry, leaf by leaf):

1. Each tool entry: `inputSchema.$schema` is draft 2020-12 (was draft-07); `execution.taskSupport:
   "forbidden"` is gone (v1's experimental tasks layer was removed in v2).
2. `initialize` advertises `listChanged: false` for tools and resources (was `true`).
3. An unknown tool is a JSON-RPC `-32602` error "Tool X not found" (v1: an `isError` result reading
   "MCP error -32602: Tool X not found").
4. A call with no `arguments` key is validated as `{}` (v1: `undefined`): still the validation
   envelope, naming the missing field instead of "(root): expected object".
5. An unparseable or empty JSON body gets 400 `-32700` (v1 never answered: a 60 s timeout).
6. GET/DELETE 405 now carry `Content-Type` and `Allow: POST`.
7. `Cache-Control: no-store` (SSE: `no-store, no-transform`) everywhere; v1 sent `no-cache` on SSE
   and nothing elsewhere.
8. The drop-zone resource serves the bundle rebuilt with ext-apps 2.x (sources unchanged).
9. Answers stream instead of being buffered whole (the response rewrite that buffered them is
   gone), so a call that hits the 60 s function limit leaves a cut-off stream rather than a 504.

## Not verified here

Real Claude clients on either era. The ext-apps 2.x drop zone has not yet been rendered inside
Claude (only its test seam is exercised by e2e).
