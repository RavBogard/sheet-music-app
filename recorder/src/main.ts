import { spawn } from "node:child_process"
import { existsSync, readFileSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { createInterface } from "node:readline"

import { Agent } from "./agent"
import { ConfigError, configPathFrom, loadConfig, type LocalConfig } from "./config"
import { Logger } from "./logger"
import { NodePlatform, RESTART_AUDIO_FLAG, RestartWatch, controlDir } from "./platform"
import { analysisWorkerMain, isAnalysisWorker, workerRunner } from "./process/analysis-worker"
import { Processor } from "./process/processor"
import { Recutter } from "./process/recut"
import { ExecRunner } from "./process/runner"
import { NoneTranscriber, WhisperCppTranscriber, type Transcriber } from "./process/transcript"
import { OscReaperDriver } from "./reaper"
import { HttpServerApi, allowLocalHttpForTests, redeemPairingCode } from "./server-api"
import { UnavailableSoundSource } from "./sound"
import { defaultTokenStore, type TokenStore } from "./token-store"
import { GitHubReleaseSource, Updater } from "./updater"
import { HttpResumableTransport, Uploader } from "./uploader"
import { systemClock } from "./util/time"

declare const __AGENT_VERSION__: string | undefined
export const VERSION: string = typeof __AGENT_VERSION__ === "string" ? __AGENT_VERSION__ : "0.0.0"

/**
 * recorder-agent <command> [--config <path>]
 *   run               the Windows service's loop (default)
 *   pair              read a one-time pairing code from stdin, store the device token
 *                     (on Windows the service pairs itself from a drop file instead; see below)
 *   unpair            delete the stored device token (an administrator; the token folder's ACL
 *                     allows nobody else). Needed before the machine can be paired again.
 *   check             one self-check, printed
 *   supervise-reaper  in the `recorder` user's session: keep Reaper running with the service project
 *
 * Config: --config, else %CR_RECORDER_CONFIG%, else %ProgramData%\CentralReform\Recorder\recorder.json.
 */

const configPath = (argv: string[]) => configPathFrom(argv)

const tokenPath = (c: LocalConfig) => join(c.dataDir, "secrets", "device-token")

async function readLine(prompt: string): Promise<string> {
    const rl = createInterface({ input: process.stdin, output: process.stderr })
    try {
        return await new Promise((resolve) => rl.question(prompt, (a) => resolve(a.trim())))
    } finally {
        rl.close()
    }
}

async function pair(c: LocalConfig): Promise<number> {
    if (defaultTokenStore(tokenPath(c)).exists()) {
        console.error('Already paired (a token file exists). Run "unpair" from an elevated prompt first.')
        return 1
    }
    const code = await readLine("Pairing code from the app: ")
    const res = await redeemPairingCode(c.serverUrl, code)
    if (!res.ok) {
        console.error(`Pairing failed: ${res.code}`)
        return 1
    }
    await defaultTokenStore(tokenPath(c)).write(res.data.token)
    console.log(`Paired as ${res.data.recorderId} (${res.data.name}, site ${res.data.site}). The device token is stored; it is never shown.`)
    return 0
}

export const PAIRING_DROP_FILE = "pairing-code.txt"

/**
 * The service pairs itself: an admin writes the one-time code into
 * `pairing-code.txt` beside the config; the service (running as its own
 * account, so DPAPI ties the token to that account) reads it, deletes it,
 * redeems it and stores the token. Neither the code nor the token is logged.
 * When a token is already stored the code is ignored (and deleted): a
 * recorder is re-paired only after an administrator ran `unpair`.
 */
export async function pairFromDropFile(c: LocalConfig, configDir: string, store: TokenStore, log: Logger, redeem = redeemPairingCode): Promise<boolean> {
    const path = join(configDir, PAIRING_DROP_FILE)
    if (!existsSync(path)) return false
    let code = ""
    try {
        code = readFileSync(path, "utf8").trim().slice(0, 64)
    } finally {
        rmSync(path, { force: true })
    }
    if (store.exists()) {
        log.machine(`a pairing code was dropped but ignored: this recorder is already paired. An administrator must run "unpair" first.`)
        return false
    }
    const res = await redeem(c.serverUrl, code)
    if (!res.ok) {
        log.machine(`pairing failed (${res.code}); write a new code to ${PAIRING_DROP_FILE}`)
        return false
    }
    await store.write(res.data.token)
    log.machine(`paired as ${res.data.recorderId} (site ${res.data.site})`)
    return true
}

async function build(c: LocalConfig) {
    const clock = systemClock
    const platform = new NodePlatform(c.dataDir)
    const log = new Logger(clock, join(c.dataDir, "logs"), true)
    const store = defaultTokenStore(tokenPath(c))
    let token: string | null = await store.read().catch(() => null)
    if (!token) log.machine(`no device token yet: write a pairing code to ${PAIRING_DROP_FILE} beside the config`)
    const api = new HttpServerApi(c.serverUrl, () => token, VERSION, undefined, undefined, allowLocalHttpForTests())
    const reaper = new OscReaperDriver({ sendPort: c.reaper.oscSendPort, listenPort: c.reaper.oscListenPort, captureDir: c.reaper.captureDir }, () => platform.killReaper())
    const installDir = process.env.CR_RECORDER_HOME ?? null
    const updater = installDir ? new Updater(new GitHubReleaseSource(), installDir, VERSION) : null
    // The agent and the uploader need each other's answers; bind late.
    let agent: Agent | null = null
    const uploader = new Uploader({
        clock,
        api,
        transport: new HttpResumableTransport(),
        log,
        queuePath: join(c.dataDir, "uploads.json"),
        sessionIdFor: (id) => agent?.sessionIdFor(id) ?? null,
        mayUpload: (item, now) => agent?.mayUpload(item.kind, now) ?? false,
        shouldPause: () => !!agent?.active(),
    })
    const runner = new ExecRunner()
    const transcriber: Transcriber = c.process?.transcript.engine === "whisper" ? new WhisperCppTranscriber(c.process.transcript, runner) : new NoneTranscriber()
    const processor = c.process ? new Processor({ config: c, clock, api, runner, platform, log, uploader, transcriber, mayRun: () => agent?.mayProcess() ?? false, analysisRunner: workerRunner(__filename) }) : null
    const recutter = c.process ? new Recutter({ config: c, clock, api, runner, log, uploader, localFor: (id) => agent?.recutSourceFor(id) ?? null, mayRun: () => agent?.mayRecut() ?? false }) : null
    agent = new Agent({ config: c, clock, api, reaper, sound: new UnavailableSoundSource(), platform, log, uploader, processor, recutter, updater, version: VERSION, installDir })
    return { agent, log, api, reaper, store, refreshToken: async () => (token = await store.read().catch(() => null)) }
}

async function run(c: LocalConfig, configDir: string): Promise<never> {
    const { agent, log, api, reaper, store, refreshToken } = await build(c)
    let stopping = false
    const stop = async () => {
        if (stopping) return
        stopping = true
        log.machine("service stopping (Reaper keeps recording; the next start resumes)")
        agent.save()
        await log.flush(api).catch(() => 0)
        await reaper.close().catch(() => undefined)
        process.exit(0)
    }
    process.on("SIGTERM", () => void stop())
    process.on("SIGINT", () => void stop())
    let ticks = 0
    for (;;) {
        try {
            if (++ticks % 10 === 0 && (await pairFromDropFile(c, configDir, store, log))) await refreshToken()
            if (ticks % 60 === 0) await refreshToken()
            await agent.tick()
        } catch (err) {
            log.machine(`tick failed: ${(err as Error).message}`)
        }
        await new Promise((r) => setTimeout(r, 1000))
    }
}

async function check(c: LocalConfig): Promise<number> {
    const { agent } = await build(c)
    const r = await agent.runSelfCheck("by hand")
    for (const i of r.items) console.log(`${i.ok ? "ok  " : "FAIL"} ${i.name}${i.detail ? ` — ${i.detail}` : ""}`)
    return r.ok ? 0 : 1
}

/**
 * Keeps Reaper running in the recorder user's session, and restarts it when
 * the service drops the restart flag. Both paths come from the local config only.
 */
async function superviseReaper(c: LocalConfig): Promise<never> {
    const { exePath, projectPath } = c.reaper
    // Read-only: this process (user `recorder`) never writes into the service's control folder.
    const restart = new RestartWatch(join(controlDir(c.dataDir), RESTART_AUDIO_FLAG))
    for (;;) {
        if (!existsSync(exePath) || !existsSync(projectPath)) {
            console.error("reaper.exePath or reaper.projectPath does not exist; checking again in 30 s")
            await new Promise((r) => setTimeout(r, 30_000))
            continue
        }
        const started = Date.now()
        await new Promise<void>((resolve) => {
            const child = spawn(exePath, [projectPath], { stdio: "ignore", windowsHide: false })
            const watch = setInterval(() => {
                if (!restart.poll()) return
                console.error("restart asked by the service")
                child.kill()
            }, 2000)
            const done = () => {
                clearInterval(watch)
                resolve()
            }
            child.on("exit", done)
            child.on("error", done)
        })
        console.error(`Reaper exited after ${Math.round((Date.now() - started) / 1000)} s; starting it again`)
        await new Promise((r) => setTimeout(r, 3000))
    }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
    const cmd = argv[0] && !argv[0].startsWith("--") ? argv[0] : "run"
    let c: LocalConfig
    const path = configPath(argv)
    try {
        c = loadConfig(path)
    } catch (err) {
        console.error(err instanceof ConfigError ? err.message : String(err))
        return 2
    }
    if (cmd === "pair") return pair(c)
    if (cmd === "unpair") {
        // Only administrators and the service can write data\secrets: run this elevated.
        const store = defaultTokenStore(tokenPath(c))
        try {
            await store.clear()
        } catch (err) {
            console.error(`Could not delete the token (${(err as Error).message}). Run this from an elevated prompt.`)
            return 1
        }
        if (store.exists()) {
            console.error("The token file is still there. Run this from an elevated prompt.")
            return 1
        }
        console.log("Device token deleted. Drop a new pairing code to pair this recorder again.")
        return 0
    }
    if (cmd === "check") return check(c)
    if (cmd === "supervise-reaper") return superviseReaper(c)
    if (cmd === "run") return run(c, dirname(path))
    console.error(`unknown command ${cmd}`)
    return 2
}

if (isAnalysisWorker()) {
    // This thread is the analysis worker: the agent bundle started with workerData (see process/analysis-worker.ts).
    analysisWorkerMain()
} else if (require.main === module || process.env.CR_RECORDER_LAUNCHED === "1") {
    main().then(
        (code) => process.exit(code),
        (err) => {
            console.error(String(err))
            process.exit(1)
        },
    )
}
