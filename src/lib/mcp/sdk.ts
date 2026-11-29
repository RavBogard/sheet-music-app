/**
 * The SDK's TYPES, named in one place. Tool modules and registration wrappers
 * import `McpServer` (and friends) from here, never from the SDK package, so a
 * move between SDK lines changes these lines rather than every tool file.
 *
 * Since the 2026-11 transport swap this is `@modelcontextprotocol/server` 2.x
 * (it was `@modelcontextprotocol/sdk` 1.x).
 *
 * Runtime imports of the SDK and mcp-handler stay in the transport seams:
 * transport.ts (the SDK's createMcpHandler and McpServer), build-handler.ts and
 * platform/handler.ts (mcp-handler's bearer wrapper), register-batch-intake.ts
 * (ext-apps) and the two .well-known metadata routes (mcp-handler's metadata
 * helpers). sdk-imports.test.ts holds that list.
 */
export type { AuthInfo, McpServer, StandardSchemaWithJSON, ToolAnnotations } from "@modelcontextprotocol/server"
