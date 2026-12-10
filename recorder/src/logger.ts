import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"

import type { ServerApi } from "./server-api"
import type { Clock } from "./util/time"
import { LOG_BYTES_PER_CALL, LOG_LINE_MAX, LOG_LINES_PER_CALL, type RecorderLogSource } from "./wire"

/**
 * One log for the agent: a daily local file, and a buffer shipped to
 * `/api/recorder/logs`. A line about a session carries that session's tenant
 * (the server shows it only to that tenant); a line about the machine carries
 * none. Device tokens are scrubbed from every line, wherever it came from.
 */

export interface LogLine {
    source: RecorderLogSource
    text: string
    tenant?: string
}

const TOKEN_RE = /crrec_[A-Za-z0-9._-]+/g
const BEARER_RE = /(bearer\s+)[A-Za-z0-9._~+/=-]+/gi

export function scrub(text: string): string {
    return text.replace(TOKEN_RE, "crrec_[redacted]").replace(BEARER_RE, "$1[redacted]")
}

/** What gets shipped: one line, scrubbed, at most 400 characters. */
export function capLine(text: string): string {
    const s = scrub(text)
    return s.length > LOG_LINE_MAX ? s.slice(0, LOG_LINE_MAX) : s
}

export class Logger {
    private buffer: LogLine[] = []
    private readonly maxBuffer = 3000

    constructor(
        private readonly clock: Clock,
        private readonly dir: string | null,
        private readonly echo: boolean = false,
    ) {
        if (dir) mkdirSync(dir, { recursive: true })
    }

    /** A line about the machine: no tenant. */
    machine(text: string, source: RecorderLogSource = "agent"): void {
        this.write({ source, text })
    }

    /** A line about one tenant's session. */
    session(tenant: string, text: string, source: RecorderLogSource = "agent"): void {
        this.write({ source, text, tenant })
    }

    write(line: LogLine): void {
        const at = new Date(this.clock.now()).toISOString()
        const text = scrub(`${at} ${line.text}`)
        const entry: LogLine = { source: line.source, text, ...(line.tenant ? { tenant: line.tenant } : {}) }
        this.buffer.push(entry)
        if (this.buffer.length > this.maxBuffer) this.buffer.splice(0, this.buffer.length - this.maxBuffer)
        const local = `${text}${line.tenant ? ` [${line.tenant}]` : ""} (${line.source})`
        if (this.dir) {
            try {
                appendFileSync(join(this.dir, `agent-${at.slice(0, 10)}.log`), local + "\n")
            } catch {
                /* a full disk must not stop recording */
            }
        }
        if (this.echo) console.log(local)
    }

    pending(): readonly LogLine[] {
        return this.buffer
    }

    /**
     * Ships buffered lines: batches of one source and one tenant, at most
     * 200 lines and 64 KB each, at most `maxCalls` calls (the server allows 12
     * a minute). Lines a call could not deliver stay for the next flush.
     */
    async flush(api: ServerApi, maxCalls = 3): Promise<number> {
        let sent = 0
        for (let call = 0; call < maxCalls && this.buffer.length; call++) {
            const head = this.buffer[0]
            const batch: string[] = []
            let bytes = 200
            let i = 0
            while (i < this.buffer.length && batch.length < LOG_LINES_PER_CALL) {
                const l = this.buffer[i]
                if (l.source !== head.source || l.tenant !== head.tenant) break
                const t = capLine(l.text)
                const size = Buffer.byteLength(JSON.stringify(t), "utf8") + 1
                if (bytes + size > LOG_BYTES_PER_CALL) break
                batch.push(t)
                bytes += size
                i++
            }
            const res = await api.logs({ source: head.source, lines: batch, ...(head.tenant ? { tenant: head.tenant } : {}) })
            if (!res.ok && res.retryable) break
            // Sent, or refused for good (a bad tenant, a bad body): either way these lines are done.
            this.buffer.splice(0, i)
            sent += res.ok ? batch.length : 0
        }
        return sent
    }
}
