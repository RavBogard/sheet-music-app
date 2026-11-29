import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js"
import { z } from "zod"
import { safeParseAsync, type $ZodType } from "zod/v4/core"
import { zodFormatter } from "@/lib/mcp/error-envelopes"

/**
 * Tool input validation, done by us, with the tool's own zod schema, so a bad
 * call gets the house `validation_error` envelope straight from the handler.
 *
 * WHY (F-02). Agents `JSON.parse(content[0].text)` and expect
 * `{ok:false, error:{code, machine_code:"validation_error", message}, toolName,
 * issues, hint}`. SDK v1 validates input BEFORE the handler runs and answers a
 * failure with prose (its InvalidParams error message, see
 * zod-envelope-remap.ts for the exact text), so the envelope used to be
 * produced by zod-envelope-remap.ts rewriting the whole response body after
 * the fact, keyed on that exact prefix. SDK v2 drops the error-code part of the
 * prefix, so the remap would silently stop firing, and it forces every
 * response to be buffered whole. (This file deliberately never spells the
 * SDK's text; input-validation.test.ts checks.) Validating here makes the
 * envelope independent of the SDK's error text; the remap stays only as a
 * fallback for a tool registered some other way.
 *
 * HOW. `withInputValidation(server)` is a registration wrapper (a Proxy on
 * `registerTool`, like forSurface). For every tool with an inputSchema it:
 *   1. registers the tool with its REAL schema, so tools/list advertises
 *      exactly what it did before (tool-list-schemas.golden.test.ts pins every
 *      entry byte for byte);
 *   2. wraps the handler so it parses the arguments with that schema and
 *      returns the envelope on failure, or calls the tool with the parsed data
 *      (defaults applied, unknown keys stripped — what the SDK passed before);
 *   3. tells the SDK not to validate that tool itself (`skipSdkValidation`),
 *      which is the one SDK-specific line in this file.
 *
 * It must be the INNERMOST wrapper (applied directly to the raw server), so
 * its handler runs first: a bad call was refused before any gate ran (the
 * read-only gate, the feature gate), and still is.
 *
 * THE v2 SWAP changes only `skipSdkValidation`: v2 takes a Standard Schema, so
 * register a schema whose `~standard.validate` passes the input through and
 * whose `~standard.jsonSchema` is the real one, and keep steps 1–2 as they are.
 */

type ToolResult = { content: Array<{ type: "text"; text: string }>; isError: true }

/** The envelope result a failed validation returns, byte for byte what the remap produced. */
export function validationErrorResult(error: unknown, toolName: string): ToolResult {
    const envelope = zodFormatter(error, toolName)
    return { content: [{ type: "text", text: JSON.stringify(envelope, null, 2) }], isError: true }
}

function isZodSchema(v: unknown): v is $ZodType {
    return !!v && typeof v === "object" && "_zod" in v
}

/**
 * The schema the SDK would validate against: a raw shape becomes an object
 * schema (as the SDK's own registration does), a zod schema is used as is.
 * Anything else is left to the SDK.
 */
export function toInputSchema(inputSchema: unknown): $ZodType | null {
    if (!inputSchema || typeof inputSchema !== "object") return null
    if (isZodSchema(inputSchema)) return inputSchema
    const values = Object.values(inputSchema)
    if (values.every(isZodSchema)) return z.object(inputSchema as z.ZodRawShape)
    return null
}

export type InputCheck = { ok: true; data: unknown } | { ok: false; result: ToolResult }

/** Parse a tool's arguments with its schema. Never throws for invalid input. */
export async function checkToolInput(schema: $ZodType, args: unknown, toolName: string): Promise<InputCheck> {
    const parsed = await safeParseAsync(schema, args)
    if (parsed.success) return { ok: true, data: parsed.data }
    return { ok: false, result: validationErrorResult(parsed.error, toolName) }
}

// ── The SDK-specific part ───────────────────────────────────────────────────

type SdkValidator = (tool: unknown, args: unknown, toolName: string) => Promise<unknown>

/** Per raw server: the tools whose input this wrapper validates. */
const validatedHere = new WeakMap<object, Set<string>>()

/**
 * SDK v1 (`@modelcontextprotocol/sdk` 1.29, server/mcp.js) validates in
 * `McpServer.validateToolInput(tool, args, toolName)`, called by its
 * tools/call handler before the tool's handler; its return value is what the
 * handler receives. For the tools validated here it returns the arguments
 * untouched; every other tool keeps the SDK's own validation.
 *
 * Returns false when the installed SDK has no such method; then the SDK
 * validates first (and zod-envelope-remap rewrites its failures, as before)
 * and the handler's check passes on input the SDK already accepted.
 */
export function skipSdkValidation(server: object, names: Set<string>): boolean {
    const s = server as { validateToolInput?: SdkValidator }
    const sdk = s.validateToolInput
    if (typeof sdk !== "function") return false
    s.validateToolInput = function validateToolInputUnlessOurs(this: unknown, tool, args, toolName) {
        if (names.has(toolName)) return Promise.resolve(args)
        return sdk.call(this, tool, args, toolName)
    }
    return true
}

/** Has `withInputValidation` taken over input validation on this raw server? */
export function validatesHere(server: object, toolName: string): boolean {
    return validatedHere.get(server)?.has(toolName) ?? false
}

/**
 * Wrap a RAW McpServer so every tool registered through it validates its own
 * input (see the file comment). Apply it before any other registration
 * wrapper: `forSurface(withAnnotations(withInputValidation(raw)), …)`.
 */
export function withInputValidation(server: McpServer): McpServer {
    let names = validatedHere.get(server)
    if (!names) {
        const own = new Set<string>()
        if (!skipSdkValidation(server, own)) {
            // Nothing to take over; the SDK keeps validating every tool.
            return server
        }
        validatedHere.set(server, own)
        names = own
    }
    const ours = names
    return new Proxy(server, {
        get(target, prop, receiver) {
            if (prop !== "registerTool") return Reflect.get(target, prop, receiver)
            const original = Reflect.get(target, prop, receiver) as (...args: unknown[]) => unknown
            return function registerToolValidated(this: unknown, ...args: unknown[]) {
                const [name, config, handler] = args
                const schema = toInputSchema((config as { inputSchema?: unknown } | undefined)?.inputSchema)
                if (typeof name !== "string" || typeof handler !== "function" || !schema || args.length !== 3) {
                    return original.apply(target, args)
                }
                const tool = handler as (...a: unknown[]) => unknown
                const validated = async function validatedHandler(this: unknown, input: unknown, ...rest: unknown[]) {
                    const check = await checkToolInput(schema, input, name)
                    if (!check.ok) return check.result
                    return tool.call(this, check.data, ...rest)
                }
                const registered = original.apply(target, [name, config, validated])
                ours.add(name)
                return registered
            }
        },
    }) as McpServer
}
