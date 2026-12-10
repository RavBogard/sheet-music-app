import { execFile, execFileSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import { isRealDir } from "./util/files"
import { uptime } from "node:os"

/**
 * What the agent asks of the operating system. Every command here is a fixed
 * program with fixed arguments: nothing from the server reaches a command
 * line. Windows-only parts sit behind this interface so tests and CI (Linux)
 * use a fake.
 */
export interface Platform {
    freeDiskBytes(path: string): Promise<number | null>
    /** true on mains, false on battery, null when there is no battery to ask (a desktop on a UPS). */
    onMains(): Promise<boolean | null>
    /** Ask the audio supervisor (logon task, user `recorder`) to restart Reaper. */
    killReaper(): Promise<void>
    /**
     * Give a file moved into recordings\ that folder's ACL (a renamed file
     * keeps the ACL it had in capture\, where `recorder` may modify it).
     * False when that could not be done.
     */
    secureFile(path: string): boolean
    /** Ask Windows to restart in 30 seconds. */
    reboot(): Promise<void>
    /** Epoch ms the machine last booted. */
    bootTime(): number
    /** Leave the process so the service wrapper starts it again. */
    exitForRestart(): void
}

function run(file: string, args: readonly string[]): Promise<string> {
    return new Promise((resolve, reject) => {
        execFile(file, [...args], { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 }, (err, stdout) => (err ? reject(new Error(`${file} failed`)) : resolve(String(stdout))))
    })
}

/** Exit code the service wrapper treats as "start me again" (README: service install). */
export const RESTART_EXIT_CODE = 75

/**
 * The restart request: a fixed name in a folder only the service can write
 * (`recorder` may only read it). Each request writes a new value; the
 * supervisor restarts Reaper when the value changes. It never writes or
 * deletes anything here, so the service never writes where `recorder` can.
 */
export const RESTART_AUDIO_FLAG = "restart-audio"
export const controlDir = (dataDir: string) => join(dataDir, "control")

export function requestAudioRestart(dataDir: string): void {
    const dir = controlDir(dataDir)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    if (!isRealDir(dir)) throw new Error("the control folder is not a plain folder (a link or junction?); refusing to write")
    const flag = join(dir, RESTART_AUDIO_FLAG)
    const tmp = `${flag}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmp, `${Date.now()}-${randomBytes(6).toString("hex")}`)
    renameSync(tmp, flag)
}

/** The supervisor's side: reads the request value; true once per new value. Never writes. */
export class RestartWatch {
    private last: string | null
    constructor(private readonly flag: string) {
        this.last = this.read() // a request older than the supervisor is not acted on
    }
    private read(): string | null {
        try {
            return readFileSync(this.flag, "utf8").slice(0, 128)
        } catch {
            return null
        }
    }
    poll(): boolean {
        const v = this.read()
        if (v === null || v === this.last) return false
        this.last = v
        return true
    }
}

export class NodePlatform implements Platform {
    constructor(private readonly dataDir: string) {}

    async freeDiskBytes(path: string): Promise<number | null> {
        try {
            const s = statfsSync(path)
            return Number(s.bavail) * Number(s.bsize)
        } catch {
            return null
        }
    }

    async onMains(): Promise<boolean | null> {
        if (process.platform !== "win32") return null
        try {
            // Win32_Battery.BatteryStatus; no battery → empty output. Unverified until hardware.
            const out = (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "(Get-CimInstance -ClassName Win32_Battery | Select-Object -First 1).BatteryStatus"])).trim()
            if (!out) return null
            // 2 = AC, 6–9 = charging; 1, 4, 5 = discharging. Others say nothing about mains.
            const s = Number(out)
            if ([2, 6, 7, 8, 9].includes(s)) return true
            if ([1, 4, 5].includes(s)) return false
            return null
        } catch {
            return null
        }
    }

    /**
     * The service runs as its own account and may not kill another user's
     * process; the supervisor that started Reaper does it when it sees this flag.
     */
    async killReaper(): Promise<void> {
        requestAudioRestart(this.dataDir)
    }

    /** `icacls <file> /reset`: the file takes the recordings folder's inherited ACL. Unverified until hardware. */
    secureFile(path: string): boolean {
        if (process.platform !== "win32") return true
        try {
            execFileSync("icacls.exe", [path, "/reset", "/q"], { windowsHide: true, timeout: 30_000, stdio: "ignore" })
            return true
        } catch {
            return false
        }
    }

    async reboot(): Promise<void> {
        if (process.platform !== "win32") throw new Error("not on Windows")
        await run("shutdown.exe", ["/r", "/t", "30", "/d", "p:4:1"])
    }

    bootTime(): number {
        return Date.now() - uptime() * 1000
    }

    exitForRestart(): void {
        process.exit(RESTART_EXIT_CODE)
    }
}
