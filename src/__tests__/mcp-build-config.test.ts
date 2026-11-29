// @vitest-environment node
/**
 * The production build's memory guard (2026-11-29).
 *
 * Vercel's standard build container has 8 GB. With Sentry configured there
 * (NEXT_PUBLIC_SENTRY_DSN set), withSentryConfig adds a `webpack` function to
 * the Next config, and Next then turns OFF its webpack build worker by
 * default (`webpackBuildWorker === undefined && !config.webpack`). The
 * webpack compilation's heap (about 5.5-6.4 GB with source maps) then stays
 * alive in the main process while the TypeScript check runs beside it (about
 * 2.3 GB): the build peaked at 7.4-7.7 GB on 6821314 and 7.8-8.0 GB after the
 * MCP transport swap, and Vercel killed it (SIGKILL, out of memory). CI and
 * local builds never saw it: without a DSN there is no Sentry webpack config,
 * so the worker was on.
 *
 * `experimental.webpackBuildWorker: true` runs the compilation in a worker
 * that exits before the TypeScript check, whatever wraps the config: the same
 * Vercel-like build peaks at about 6.6 GB. This test fails if that switch, or
 * the externalised MCP packages, are dropped, with or without Sentry.
 */
import { afterEach, describe, expect, it, vi } from "vitest"

const MCP_EXTERNALS = ["@modelcontextprotocol/server", "@modelcontextprotocol/core", "@modelcontextprotocol/ext-apps", "mcp-handler"]

async function loadConfig(dsn: string | undefined) {
    vi.resetModules()
    vi.stubEnv("NEXT_PUBLIC_SENTRY_DSN", dsn ?? "")
    const mod = await import("../../next.config")
    return mod.default as { experimental?: { webpackBuildWorker?: boolean }; serverExternalPackages?: string[]; webpack?: unknown }
}

afterEach(() => {
    vi.unstubAllEnvs()
})

describe("next.config: the build stays inside Vercel's memory", () => {
    for (const [label, dsn] of [
        ["without Sentry (CI, local)", undefined],
        ["with Sentry (Vercel)", "https://public@o0.ingest.sentry.io/0"],
    ] as const) {
        it(`${label}: the webpack build worker is forced on, and the MCP stack is external`, async () => {
            const config = await loadConfig(dsn)
            if (dsn) expect(typeof config.webpack, "Sentry adds a webpack function: the case that turned the worker off").toBe("function")
            expect(config.experimental?.webpackBuildWorker).toBe(true)
            for (const p of MCP_EXTERNALS) expect(config.serverExternalPackages, p).toContain(p)
        })
    }
})
