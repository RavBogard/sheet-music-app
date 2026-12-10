// @vitest-environment node
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { describe, expect, it } from "vitest"

import { Logger, capLine, scrub } from "../logger"
import { pairFromDropFile } from "../main"
import { HttpServerApi, safeTodayUrl, type FetchLike } from "../server-api"
import { FakeClock, FakeServer, tempDir, testConfig } from "../testing/fakes"
import { DpapiTokenStore, FileTokenStore, type StdinRunner } from "../token-store"

const TOKEN = `crrec_rcdr-0123456789abcdef.${"A".repeat(43)}`

describe("device token", () => {
    it("file store round-trips and refuses anything not shaped like a token", async () => {
        const dir = tempDir()
        const s = new FileTokenStore(join(dir, "secrets", "device-token"))
        expect(await s.read()).toBeNull()
        await s.write(TOKEN)
        expect(await s.read()).toBe(TOKEN)
        await expect(s.write("not a token")).rejects.toThrow()
    })

    it("DPAPI store hands the token to PowerShell on stdin, never on the command line", async () => {
        const calls: Array<{ args: readonly string[]; stdin: string }> = []
        const run: StdinRunner = async (_f, args, stdin) => {
            calls.push({ args, stdin })
            return args.join(" ").includes("Unprotect") ? TOKEN : "QUJD"
        }
        const dir = tempDir()
        const s = new DpapiTokenStore(join(dir, "tok"), run)
        await s.write(TOKEN)
        expect(readFileSync(join(dir, "tok"), "utf8")).toBe("QUJD")
        expect(await s.read()).toBe(TOKEN)
        for (const c of calls) expect(c.args.join(" ")).not.toContain("crrec_")
        expect(calls[0].stdin).toBe(TOKEN)
    })

    it("is sent only as a bearer header, and never appears in an error", async () => {
        const seen: Array<{ url: string; headers: Record<string, string> }> = []
        const fetchImpl: FetchLike = async (url, init) => {
            seen.push({ url, headers: init.headers })
            return { status: 401, text: async () => JSON.stringify({ error: "invalid_token" }) }
        }
        const api = new HttpServerApi("https://app.example", () => TOKEN, "1.0.0", fetchImpl)
        const res = await api.config()
        expect(res).toMatchObject({ ok: false, status: 401, code: "invalid_token" })
        expect(JSON.stringify(res)).not.toContain("crrec_")
        expect(seen[0].headers.authorization).toBe(`Bearer ${TOKEN}`)
        await api.today("https://other-tenant.example/today.json")
        expect(seen[1].headers.authorization).toBeUndefined()
    })

    it("is scrubbed from every log line", () => {
        expect(scrub(`oops ${TOKEN} and Bearer abc.def`)).not.toMatch(/crrec_rcdr|abc\.def/)
        const log = new Logger(new FakeClock(0), null)
        log.machine(`header was Bearer ${TOKEN}`)
        expect(log.pending()[0].text).not.toContain(TOKEN)
        expect(capLine("x".repeat(1000))).toHaveLength(400)
    })

    it("pairs from the drop file: the code file is removed, the token stored, neither logged", async () => {
        const dir = tempDir()
        const c = testConfig(dir)
        writeFileSync(join(dir, "pairing-code.txt"), "ABCDE-FGHJK-LMNPQ-RSTUV\n")
        const store = new FileTokenStore(join(dir, "tok"))
        const log = new Logger(new FakeClock(0), null)
        let sentCode = ""
        const ok = await pairFromDropFile(c, dir, store, log, async (_u, code) => {
            sentCode = code
            return { ok: true, status: 200, data: { recorderId: "rcdr-0123456789abcdef", token: TOKEN, name: "Booth", site: "synagogue", tenants: ["crc"] } }
        })
        expect(ok).toBe(true)
        expect(sentCode).toBe("ABCDE-FGHJK-LMNPQ-RSTUV")
        expect(existsSync(join(dir, "pairing-code.txt"))).toBe(false)
        expect(await store.read()).toBe(TOKEN)
        for (const l of log.pending()) expect(l.text).not.toMatch(/crrec_rcdr|ABCDE-FGHJK/)
    })
})

describe("server data", () => {
    it("reads the schedule only over https", () => {
        expect(safeTodayUrl("https://crc.example/today.json")).toBeTruthy()
        expect(safeTodayUrl("http://crc.example/today.json")).toBeNull()
        expect(safeTodayUrl("file:///etc/passwd")).toBeNull()
        expect(safeTodayUrl("https://user:pw@crc.example/today.json")).toBeNull()
    })

    it("a log call for a tenant the recorder does not list is not retried forever", async () => {
        const server = new FakeServer()
        const log = new Logger(new FakeClock(0), null)
        log.session("ghost", "line about a tenant the server will refuse")
        log.machine("machine line")
        await log.flush(server)
        expect(log.pending()).toHaveLength(0)
        expect(server.logCalls.map((c) => c.tenant)).toEqual([undefined])
    })
})
