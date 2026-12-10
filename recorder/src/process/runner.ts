import { spawn } from "node:child_process"
import os from "node:os"

/**
 * Runs an external program (ffmpeg, whisper.cpp). Always an argument array, never a
 * shell; a deadline that kills a hung child; an abort signal (a recording started:
 * stop at once); output kept to a small tail. Nothing from the server is ever in
 * `file` or `args`.
 */
export interface RunResult {
    code: number | null
    stdout: string
    stderr: string
    timedOut: boolean
    aborted: boolean
}

export interface RunOptions {
    timeoutMs: number
    signal?: AbortSignal
}

export interface ProcessRunner {
    run(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult>
}

const TAIL_BYTES = 256 * 1024

export class ExecRunner implements ProcessRunner {
    run(file: string, args: readonly string[], opts: RunOptions): Promise<RunResult> {
        return new Promise((resolve) => {
            if (opts.signal?.aborted) return resolve({ code: null, stdout: "", stderr: "", timedOut: false, aborted: true })
            let stdout = ""
            let stderr = ""
            let timedOut = false
            let aborted = false
            let child
            try {
                child = spawn(file, [...args], { shell: false, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
            } catch (err) {
                return resolve({ code: null, stdout: "", stderr: (err as Error).message, timedOut: false, aborted: false })
            }
            // Behind the recorder, the mixer and the machine's other work. Best effort: a refusal changes nothing.
            try {
                if (child.pid !== undefined) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL)
            } catch {
                /* already gone, or not allowed */
            }
            const tail = (cur: string, chunk: Buffer) => {
                const next = cur + chunk.toString("utf8")
                return next.length > TAIL_BYTES ? next.slice(next.length - TAIL_BYTES) : next
            }
            child.stdout.on("data", (c: Buffer) => (stdout = tail(stdout, c)))
            child.stderr.on("data", (c: Buffer) => (stderr = tail(stderr, c)))
            const kill = () => {
                try {
                    child.kill("SIGKILL")
                } catch {
                    /* already gone */
                }
            }
            const timer = setTimeout(() => {
                timedOut = true
                kill()
            }, opts.timeoutMs)
            const onAbort = () => {
                aborted = true
                kill()
            }
            opts.signal?.addEventListener("abort", onAbort, { once: true })
            const done = (code: number | null) => {
                clearTimeout(timer)
                opts.signal?.removeEventListener("abort", onAbort)
                resolve({ code, stdout, stderr, timedOut, aborted })
            }
            child.on("error", (err) => {
                stderr += err.message
                done(null)
            })
            child.on("close", (code) => done(code))
        })
    }
}
