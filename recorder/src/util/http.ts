/**
 * Every HTTP call the agent makes goes through `httpRequest`: one timeout
 * that covers the headers AND the body, and a byte cap enforced while the
 * body streams in (a larger Content-Length is refused before reading). No
 * answer can stall the loop or fill memory.
 */

export interface HttpResponseLike {
    status: number
    headers: { get(name: string): string | null }
    body: ReadableStream<Uint8Array> | null
}

export interface HttpInit {
    method: string
    headers: Record<string, string>
    body?: string | Uint8Array
    signal?: AbortSignal
    redirect?: "follow" | "error" | "manual"
}

export type FetchLike = (url: string, init: HttpInit) => Promise<HttpResponseLike>

export const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit) as unknown as Promise<HttpResponseLike>

export class TooLargeError extends Error {
    constructor() {
        super("answer too large")
    }
}

export class TimeoutError extends Error {
    constructor() {
        super("timed out")
    }
}

export interface HttpAnswer {
    status: number
    headers: { get(name: string): string | null }
    body: Buffer
}

/** Reads a body as a stream, stopping (and cancelling) as soon as it passes `maxBytes`. */
export async function readCapped(res: HttpResponseLike, maxBytes: number): Promise<Buffer> {
    const declared = Number(res.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel().catch(() => undefined)
        throw new TooLargeError()
    }
    if (!res.body) return Buffer.alloc(0)
    const reader = res.body.getReader()
    const chunks: Buffer[] = []
    let total = 0
    for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            throw new TooLargeError()
        }
        chunks.push(Buffer.from(value))
    }
    return Buffer.concat(chunks)
}

/** One request with a timeout over the whole exchange and a cap on the answer. Throws on network, timeout or size. */
export async function httpRequest(fetchImpl: FetchLike, url: string, init: Omit<HttpInit, "signal">, opts: { timeoutMs: number; maxBytes: number }): Promise<HttpAnswer> {
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    // A hard race as well as the abort: even a transport that ignores the signal cannot hang us.
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            ctl.abort()
            reject(new TimeoutError())
        }, opts.timeoutMs)
    })
    const work = (async () => {
        const res = await fetchImpl(url, { ...init, signal: ctl.signal })
        const body = await readCapped(res, opts.maxBytes)
        return { status: res.status, headers: res.headers, body }
    })()
    work.catch(() => undefined) // the loser of the race must not become an unhandled rejection
    try {
        return await Promise.race([work, deadline])
    } finally {
        clearTimeout(timer)
    }
}
