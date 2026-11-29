/**
 * The SDK's TYPES, named in one place. Tool modules and registration wrappers
 * import `McpServer` (and friends) from here, never from the SDK package, so
 * the move from `@modelcontextprotocol/sdk` v1 to `@modelcontextprotocol/server`
 * v2 changes these lines rather than every tool file.
 *
 * Runtime imports of the SDK and mcp-handler stay in the transport seams:
 * build-handler.ts and platform/handler.ts (the handler and auth wrapper),
 * input-validation.ts (`skipSdkValidation`), and register-batch-intake.ts
 * (ext-apps). sdk-imports.test.ts holds that list.
 */
export type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
export type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js"
export type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js"
