import { execFile } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/**
 * Where the device token lives. The token is the box's only credential; it is
 * never logged, never put on a command line, and never written anywhere but
 * here.
 *
 * Windows: DPAPI (CurrentUser scope of the service account) through Windows
 * PowerShell's ProtectedData, so only that account can decrypt the file. The
 * token goes to PowerShell on stdin; the script is a fixed string with no
 * values spliced in. No native module is needed.
 * Elsewhere (tests, CI): a plain file with mode 0600.
 * Either way the folder's ACL must allow only the service account and
 * Administrators (README: "Token file").
 */

export interface TokenStore {
    read(): Promise<string | null>
    write(token: string): Promise<void>
    clear(): Promise<void>
    /** A token file is present, whether or not it can be read: "already paired". */
    exists(): boolean
}

export const DEVICE_TOKEN_RE = /^crrec_rcdr-[a-f0-9]{16}\.[A-Za-z0-9_-]{43}$/

/** Plain file, owner-only mode. Used on non-Windows and in tests. */
export class FileTokenStore implements TokenStore {
    constructor(private readonly path: string) {}

    exists(): boolean {
        return existsSync(this.path)
    }

    async read(): Promise<string | null> {
        if (!existsSync(this.path)) return null
        const t = readFileSync(this.path, "utf8").trim()
        return DEVICE_TOKEN_RE.test(t) ? t : null
    }

    async write(token: string): Promise<void> {
        if (!DEVICE_TOKEN_RE.test(token)) throw new Error("not a device token")
        mkdirSync(dirname(this.path), { recursive: true })
        const tmp = `${this.path}.tmp`
        writeFileSync(tmp, token, { mode: 0o600 })
        renameSync(tmp, this.path)
        try {
            chmodSync(this.path, 0o600)
        } catch {
            /* Windows ignores modes; the folder ACL is what protects it there. */
        }
    }

    async clear(): Promise<void> {
        rmSync(this.path, { force: true })
    }
}

/** Runs a program with fixed arguments and the given stdin; resolves stdout. */
export type StdinRunner = (file: string, args: readonly string[], stdin: string) => Promise<string>

export const runWithStdin: StdinRunner = (file, args, stdin) =>
    new Promise((resolve, reject) => {
        const child = execFile(file, [...args], { windowsHide: true, timeout: 30_000, maxBuffer: 64 * 1024 }, (err, stdout) => {
            if (err) reject(new Error(`${file} failed`)) // never echo stdin or stderr: either may hold the token
            else resolve(String(stdout))
        })
        child.stdin?.end(stdin)
    })

const PS_ARGS = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command"] as const

/** Fixed scripts; the secret arrives on stdin only. */
export const DPAPI_PROTECT =
    "Add-Type -AssemblyName System.Security; $t=[Console]::In.ReadToEnd().Trim(); " +
    "$b=[System.Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($t),$null,'CurrentUser'); " +
    "[Convert]::ToBase64String($b)"
export const DPAPI_UNPROTECT =
    "Add-Type -AssemblyName System.Security; $c=[Console]::In.ReadToEnd().Trim(); " +
    "$b=[System.Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String($c),$null,'CurrentUser'); " +
    "[Text.Encoding]::UTF8.GetString($b)"

/** DPAPI-protected file (Windows). Unverified until hardware: needs Windows PowerShell 5.1. */
export class DpapiTokenStore implements TokenStore {
    constructor(
        private readonly path: string,
        private readonly run: StdinRunner = runWithStdin,
        private readonly powershell = "powershell.exe",
    ) {}

    exists(): boolean {
        return existsSync(this.path)
    }

    async read(): Promise<string | null> {
        if (!existsSync(this.path)) return null
        const blob = readFileSync(this.path, "utf8").trim()
        if (!/^[A-Za-z0-9+/=]+$/.test(blob)) return null
        const t = (await this.run(this.powershell, [...PS_ARGS, DPAPI_UNPROTECT], blob)).trim()
        return DEVICE_TOKEN_RE.test(t) ? t : null
    }

    async write(token: string): Promise<void> {
        if (!DEVICE_TOKEN_RE.test(token)) throw new Error("not a device token")
        const blob = (await this.run(this.powershell, [...PS_ARGS, DPAPI_PROTECT], token)).trim()
        if (!/^[A-Za-z0-9+/=]+$/.test(blob)) throw new Error("DPAPI returned nothing usable")
        mkdirSync(dirname(this.path), { recursive: true })
        const tmp = `${this.path}.tmp`
        writeFileSync(tmp, blob)
        renameSync(tmp, this.path)
    }

    async clear(): Promise<void> {
        rmSync(this.path, { force: true })
    }
}

export function defaultTokenStore(path: string): TokenStore {
    return process.platform === "win32" ? new DpapiTokenStore(path) : new FileTokenStore(path)
}
