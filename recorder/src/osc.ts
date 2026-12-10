/**
 * Minimal OSC 1.0 messages (int, float, string arguments), enough to drive
 * Reaper over UDP on 127.0.0.1. Addresses are constants in reaper.ts; nothing
 * from the server ever becomes an address.
 */

export type OscArg = { type: "i"; value: number } | { type: "f"; value: number } | { type: "s"; value: string }

function padded(s: string): Buffer {
    const raw = Buffer.from(s + "\0", "utf8")
    const len = Math.ceil(raw.length / 4) * 4
    const out = Buffer.alloc(len)
    raw.copy(out)
    return out
}

export function encodeOsc(address: string, args: OscArg[] = []): Buffer {
    if (!/^\/[A-Za-z0-9_/]+$/.test(address)) throw new Error("bad OSC address")
    const parts = [padded(address), padded("," + args.map((a) => a.type).join(""))]
    for (const a of args) {
        if (a.type === "i") {
            const b = Buffer.alloc(4)
            b.writeInt32BE(a.value, 0)
            parts.push(b)
        } else if (a.type === "f") {
            const b = Buffer.alloc(4)
            b.writeFloatBE(a.value, 0)
            parts.push(b)
        } else parts.push(padded(a.value))
    }
    return Buffer.concat(parts)
}

function readString(buf: Buffer, at: number): { value: string; next: number } {
    const end = buf.indexOf(0, at)
    if (end < 0) throw new Error("unterminated OSC string")
    return { value: buf.toString("utf8", at, end), next: Math.ceil((end + 1) / 4) * 4 }
}

export interface OscMessage {
    address: string
    args: Array<number | string>
}

/** Decodes one message; bundles yield their messages. Throws on garbage. */
export function decodeOsc(buf: Buffer): OscMessage[] {
    if (buf.length >= 16 && buf.toString("utf8", 0, 8) === "#bundle\0") {
        const out: OscMessage[] = []
        let at = 16
        while (at + 4 <= buf.length) {
            const size = buf.readInt32BE(at)
            at += 4
            if (size <= 0 || at + size > buf.length) break
            out.push(...decodeOsc(buf.subarray(at, at + size)))
            at += size
        }
        return out
    }
    const addr = readString(buf, 0)
    if (!addr.value.startsWith("/")) throw new Error("not OSC")
    if (addr.next >= buf.length) return [{ address: addr.value, args: [] }]
    const tags = readString(buf, addr.next)
    let at = tags.next
    const args: Array<number | string> = []
    for (const t of tags.value.slice(1)) {
        if (t === "i") {
            args.push(buf.readInt32BE(at))
            at += 4
        } else if (t === "f") {
            args.push(buf.readFloatBE(at))
            at += 4
        } else if (t === "s") {
            const s = readString(buf, at)
            args.push(s.value)
            at = s.next
        } else break
    }
    return [{ address: addr.value, args }]
}
