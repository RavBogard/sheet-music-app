/**
 * What an error may say once it leaves a processing step (status.json, log lines, which
 * reach the server). Only messages this code wrote itself and that cannot carry transcript
 * text, a title or a path pass; anything else (a JSON.parse error quotes its input) becomes
 * a fixed line. Node file errors are reduced to their code.
 */
const FIXED = [
    /^ffmpeg (timed out|exited with \d{1,4})$/,
    /^whisper (timed out|exited with \d{1,4}|output unreadable)$/,
    /^analysis (timed out|failed)$/,
    /^(no readable audio parts|not a WAV file|data before fmt|unsupported WAV format|no data chunk in the first 4 KB|aborted|not a finite number)$/,
    /^(an upload was refused|waiting for uploads|not enough free disk)( \(\d{1,6} GB\))?$/,
    /^(manifest not accepted yet|manifest refused|brief not reachable) \(\d{1,4}\)$/,
]

export function safeErrorMessage(err: unknown): string {
    const e = err as { message?: unknown; code?: unknown } | null
    const m = typeof e?.message === "string" ? e.message : ""
    if (FIXED.some((re) => re.test(m)) && m.length <= 80) return m
    if (typeof e?.code === "string" && /^E[A-Z]{2,12}$/.test(e.code)) return `file error ${e.code}`
    return "step failed"
}
