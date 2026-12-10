import { readFileSync } from "node:fs"

import type { ProcessRunner } from "./runner"
import type { TranscriptSegment } from "./analysis"
import { whisperArgs } from "./ffmpeg"

/**
 * The transcript step is pluggable. The default does nothing. The whisper.cpp
 * implementation runs a local binary on the vocal and lectern channels only.
 * The text it returns stays in the session's work folder on this box: it is
 * never uploaded, never logged and never put in the manifest.
 */
export interface Transcriber {
    readonly name: string
    /** Reads `audioPath` (16 kHz mono WAV of the vocal and lectern channels) and returns timed text, or null. */
    transcribe(audioPath: string, outBase: string, signal?: AbortSignal): Promise<TranscriptSegment[] | null>
}

export class NoneTranscriber implements Transcriber {
    readonly name = "none"
    async transcribe(): Promise<null> {
        return null
    }
}

/** The only text an unusable whisper output may produce: JSON.parse errors quote their input, which is the transcript. */
export const WHISPER_UNREADABLE = "whisper output unreadable"

export const WHISPER_TIMEOUT_MS = 6 * 60 * 60 * 1000

export class WhisperCppTranscriber implements Transcriber {
    readonly name = "whisper"
    constructor(
        private readonly cfg: { binary: string; model: string; language: string },
        private readonly runner: ProcessRunner,
        private readonly timeoutMs = WHISPER_TIMEOUT_MS,
    ) {}

    async transcribe(audioPath: string, outBase: string, signal?: AbortSignal): Promise<TranscriptSegment[] | null> {
        const res = await this.runner.run(this.cfg.binary, whisperArgs(this.cfg.model, audioPath, outBase, this.cfg.language), { timeoutMs: this.timeoutMs, signal })
        if (res.aborted) throw new Error("aborted")
        // The binary's output is never copied into an error: it could echo text.
        if (res.code !== 0) throw new Error(res.timedOut ? "whisper timed out" : `whisper exited with ${res.code}`)
        let text: string
        try {
            text = readFileSync(`${outBase}.json`, "utf8")
        } catch {
            throw new Error(WHISPER_UNREADABLE)
        }
        return parseWhisperJson(text)
    }
}

/** whisper.cpp `-oj`: { transcription: [{ offsets: { from, to } (ms), text }] }. */
export function parseWhisperJson(text: string): TranscriptSegment[] {
    let raw: { transcription?: Array<{ offsets?: { from?: number; to?: number }; text?: unknown }> }
    try {
        raw = JSON.parse(text)
    } catch {
        throw new Error(WHISPER_UNREADABLE)
    }
    if (typeof raw !== "object" || raw === null || (raw.transcription !== undefined && !Array.isArray(raw.transcription))) throw new Error(WHISPER_UNREADABLE)
    const out: TranscriptSegment[] = []
    for (const s of (raw.transcription ?? []).slice(0, 200_000)) {
        const from = s.offsets?.from
        const to = s.offsets?.to
        if (typeof from !== "number" || typeof to !== "number" || typeof s.text !== "string") continue
        out.push({ startSec: from / 1000, endSec: to / 1000, text: s.text.trim().slice(0, 2000) })
    }
    return out
}
