import { execFile } from "node:child_process"
import { mkdirSync, statfsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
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

/** The flag the service drops and the audio supervisor picks up. A fixed name in a fixed folder. */
export const RESTART_AUDIO_FLAG = "restart-audio"
export const controlDir = (dataDir: string) => join(dataDir, "control")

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
        const dir = controlDir(this.dataDir)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, RESTART_AUDIO_FLAG), new Date().toISOString())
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
