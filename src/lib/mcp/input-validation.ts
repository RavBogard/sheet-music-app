import type { McpServer, StandardSchemaWithJSON } from "@/lib/mcp/sdk"
import { z } from "zod"
import { safeParseAsync, type $ZodType } from "zod/v4/core"
import { zodFormatter } from "@/lib/mcp/error-envelopes"

/**
 * Tool input validation, done by us, with the tool's own zod schema, so a bad
 * call gets the house `validation_error` envelope straight from the handler.
 *
 * WHY (F-02). Agents `JSON.parse(content[0].text)` and expect
 * `{ok:false, error:{code, machine_code:"validation_error", message}, toolName,
 * issues, hint}`. The SDK validates input BEFORE the handler runs and answers a
 * failure with its own prose. The envelope used to be produced by a
 * response-body rewrite keyed on SDK v1's exact text (zod-envelope-remap.ts,
 * retired with the move to SDK v2, whose text differs). (This file
 * deliberately never spells the SDK's text; input-validation.test.ts checks.)
 * Validating here makes the envelope independent of the SDK's error text, and
 * no response is buffered to produce it.
 *
 * HOW. `withInputValidation(server)` is a registration wrapper (a Proxy on
 * `registerTool`, like forSurface). For every tool with an inputSchema it:
 *   1. registers the tool with its REAL schema, so tools/list advertises
 *      exactly what it did before (tool-list-schemas.golden.test.ts pins every
 *      entry byte for byte);
 *   2. wraps the handler so it parses the arguments with that schema and
 *      returns the envelope on failure, or calls the tool with the parsed data
 *      (defaults applied, unknown keys stripped — what the SDK passed before);
 *   3. hands the SDK a pass-through schema (`passThroughSchema`): a Standard
 *      Schema whose validate step returns the input unchanged and whose JSON
 *      Schema is the real schema's, so the SDK's own check can never refuse
 *      first and tools/list still advertises the real schema.
 *
 * It must be the INNERMOST wrapper (applied directly to the raw server), so
 * its handler runs first: a bad call was refused before any gate ran (the
 * read-only gate, the feature gate), and still is.
 *
 * Every tool on every surface is registered this way; transport-parity.test.ts
 * checks that a bad call on each surface gets the envelope.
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

// ── The SDK-facing part ─────────────────────────────────────────────────────

/** Per raw server: the tools whose input this wrapper validates. */
const validatedHere = new WeakMap<object, Set<string>>()

type StandardJsonSchema = {
    input: (options: { target: string }) => Record<string, unknown>
    output: (options: { target: string }) => Record<string, unknown>
}

/**
 * The schema handed to the SDK for a tool validated here (SDK v2,
 * `@modelcontextprotocol/server`): a Standard Schema whose `validate` returns
 * the input unchanged — the SDK's own check (McpServer.validateToolInput) then
 * always passes and the tool's validating handler is the only check — and
 * whose `jsonSchema` is the REAL schema's (zod >= 4.2 implements
 * `~standard.jsonSchema`), so tools/list, and the SDK's pre-dispatch
 * `x-mcp-header` scan, see exactly the schema they would have seen.
 */
export function passThroughSchema(real: $ZodType): StandardSchemaWithJSON {
    const std = (real as unknown as { "~standard": { jsonSchema?: StandardJsonSchema } })["~standard"]
    const json = std?.jsonSchema
    if (!json || typeof json.input !== "function" || typeof json.output !== "function") {
        throw new Error("input-validation: the tool's zod schema has no ~standard.jsonSchema (zod >= 4.2 is required)")
    }
    return {
        "~standard": {
            version: 1,
            vendor: "crc-input-validation",
            validate: (value: unknown) => ({ value }),
            jsonSchema: {
                input: (options: { target: string }) => json.input.call(json, options),
                output: (options: { target: string }) => json.output.call(json, options),
            },
        },
    } as unknown as StandardSchemaWithJSON
}

/** Has `withInputValidation` taken over input validation on this raw server? */
export function validatesHere(server: object, toolName: string): boolean {
    return validatedHere.get(server)?.has(toolName) ?? false
}

interface ToolState {
    name: string
    schema: $ZodType
    tool: (...a: unknown[]) => unknown
}

type ToolUpdates = { name?: string | null; paramsSchema?: unknown; callback?: unknown } & Record<string, unknown>

/**
 * The SDK's own input check passes everything for a tool validated here, so
 * the tool must never end up with a handler or schema this wrapper does not
 * check. The SDK's RegisteredTool.update() can swap both (and its
 * disable/enable/remove go through update too). So update is replaced on
 * every tool registered here:
 *   - a new `callback` becomes the tool behind the same validating wrapper;
 *   - a new `paramsSchema` becomes the schema the wrapper validates against
 *     (and is handed to the SDK as a pass-through schema, so tools/list shows
 *     it); a schema this wrapper cannot read throws instead of being
 *     half-applied;
 *   - a rename or removal moves the skip-the-SDK entry with the tool.
 */
function guardUpdate(registered: unknown, state: ToolState, validated: unknown, ours: Set<string>): void {
    const reg = registered as { update?: (u: ToolUpdates) => unknown } | null | undefined
    if (!reg || typeof reg.update !== "function") return
    const sdkUpdate = reg.update
    reg.update = function guardedUpdate(this: unknown, updates: ToolUpdates) {
        const u: ToolUpdates = { ...updates }
        let nextSchema = state.schema
        let nextTool = state.tool
        if (u.paramsSchema !== undefined) {
            const s = toInputSchema(u.paramsSchema)
            if (!s) throw new Error(`${state.name}: update({ paramsSchema }) needs a zod shape or schema; this tool's input is validated by input-validation.ts`)
            nextSchema = s
            u.paramsSchema = passThroughSchema(s)
        }
        if (u.callback !== undefined) {
            if (typeof u.callback !== "function") throw new Error(`${state.name}: update({ callback }) needs a function`)
            nextTool = u.callback as (...a: unknown[]) => unknown
            u.callback = validated
        }
        const result = sdkUpdate.call(this, u)
        state.schema = nextSchema
        state.tool = nextTool
        if (u.name !== undefined && u.name !== state.name) {
            ours.delete(state.name)
            if (typeof u.name === "string" && u.name) {
                ours.add(u.name)
                state.name = u.name
            }
        }
        return result
    }
}

/**
 * Wrap a RAW McpServer so every tool registered through it validates its own
 * input (see the file comment). Apply it before any other registration
 * wrapper: `forSurface(withAnnotations(withInputValidation(raw)), …)`.
 */
export function withInputValidation(server: McpServer): McpServer {
    let ours = validatedHere.get(server)
    if (!ours) {
        ours = new Set<string>()
        validatedHere.set(server, ours)
    }
    const names = ours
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
                // Mutable on purpose: a later `update()` swaps these (guardUpdate).
                const state: ToolState = { name, schema, tool: handler as (...a: unknown[]) => unknown }
                const validated = async function validatedHandler(this: unknown, input: unknown, ...rest: unknown[]) {
                    const check = await checkToolInput(state.schema, input, state.name)
                    if (!check.ok) return check.result
                    return state.tool.call(this, check.data, ...rest)
                }
                const sdkConfig = { ...(config as Record<string, unknown>), inputSchema: passThroughSchema(schema) }
                const registered = original.apply(target, [name, sdkConfig, validated])
                names.add(name)
                guardUpdate(registered, state, validated, names)
                return registered
            }
        },
    }) as McpServer
}
