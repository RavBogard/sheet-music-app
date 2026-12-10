/**
 * CRC32C (Castagnoli), as Google Cloud Storage checks it: the 4-byte
 * big-endian checksum, base64. Pure TypeScript (no native module).
 */

const TABLE = (() => {
    const t = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
        let c = n
        for (let k = 0; k < 8; k++) c = c & 1 ? 0x82f63b78 ^ (c >>> 1) : c >>> 1
        t[n] = c >>> 0
    }
    return t
})()

/** Running CRC32C: feed chunks with `update`, read with `digest`. */
export class Crc32c {
    private crc = 0xffffffff

    update(buf: Uint8Array): this {
        let c = this.crc
        for (let i = 0; i < buf.length; i++) c = TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
        this.crc = c >>> 0
        return this
    }

    value(): number {
        return (this.crc ^ 0xffffffff) >>> 0
    }

    /** base64 of the big-endian 4 bytes: what GCS reports and the server's CRC32C_RE expects. */
    base64(): string {
        const b = Buffer.alloc(4)
        b.writeUInt32BE(this.value(), 0)
        return b.toString("base64")
    }
}

export function crc32cBase64(buf: Uint8Array): string {
    return new Crc32c().update(buf).base64()
}
