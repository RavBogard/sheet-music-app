import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads"

import { Aborted } from "./wav"
import { analyse, type AnalysisInput, type AnalysisResult } from "./analysis"

/**
 * Finding the parts can be slow on a long service with a long transcript. It runs in a worker
 * thread of the SAME bundle (the agent is one .cjs file: the worker is that file started with a
 * `workerData` switch, see `analysisWorkerMain` in main.ts), so the agent's main loop (heartbeats,
 * a recording's start) is never held by it. A deadline and the yield signal terminate the worker.
 * Unit tests call `analyse` in-process through `analyseInProcess`.
 */
const TAG = "crAnalysisJob"

export type AnalysisRunner = (inp: AnalysisInput, opts: { timeoutMs: number; signal: AbortSignal }) => Promise<AnalysisResult>

/** In-process: the same code, with the soft deadline (title evidence stops, the rest finishes). */
export const analyseInProcess: AnalysisRunner = async (inp, opts) => {
    if (opts.signal.aborted) throw new Aborted("aborted")
    return analyse({ ...inp, deadlineMs: Date.now() + Math.floor(opts.timeoutMs * 0.8) })
}

/** Runs `analyse` in a worker started from `file` (the agent bundle). Messages are fixed text. */
export function workerRunner(file: string): AnalysisRunner {
    return (inp, opts) =>
        new Promise<AnalysisResult>((resolve, reject) => {
            if (opts.signal.aborted) return reject(new Aborted("aborted"))
            let worker: Worker
            try {
                // `env: {}`: the worker must not see CR_RECORDER_LAUNCHED and start another agent.
                worker = new Worker(file, { workerData: { [TAG]: { ...inp, deadlineMs: Date.now() + Math.floor(opts.timeoutMs * 0.8) } }, env: {}, resourceLimits: { maxOldGenerationSizeMb: 512 } })
            } catch {
                return reject(new Error("analysis failed"))
            }
            let settled = false
            const finish = (fn: () => void) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                opts.signal.removeEventListener("abort", onAbort)
                void worker.terminate().catch(() => undefined)
                fn()
            }
            const timer = setTimeout(() => finish(() => reject(new Error("analysis timed out"))), opts.timeoutMs)
            const onAbort = () => finish(() => reject(new Aborted("aborted")))
            opts.signal.addEventListener("abort", onAbort, { once: true })
            worker.once("message", (m: { ok?: boolean; result?: AnalysisResult }) => finish(() => (m?.ok && m.result ? resolve(m.result) : reject(new Error("analysis failed")))))
            worker.once("error", () => finish(() => reject(new Error("analysis failed"))))
            worker.once("exit", () => finish(() => reject(new Error("analysis failed"))))
        })
}

/** True when this thread was started by `workerRunner`. Called at the top of main.ts. */
export function isAnalysisWorker(): boolean {
    return !isMainThread && !!(workerData as Record<string, unknown> | null)?.[TAG]
}

/** The worker's whole job: analyse, post the result (never an error text: it could quote a title), exit. */
export function analysisWorkerMain(): void {
    const inp = (workerData as Record<string, AnalysisInput>)[TAG]
    try {
        // Maps survive structured cloning.
        parentPort!.postMessage({ ok: true, result: analyse(inp) })
    } catch {
        parentPort!.postMessage({ ok: false })
    }
}
