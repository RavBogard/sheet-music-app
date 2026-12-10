import { createHash, randomBytes } from "node:crypto"
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs"
import { dirname, sep } from "node:path"

import { Crc32c } from "./crc32c"

/** Writes JSON through a temp file and a rename, so a power cut never leaves half a file. */
export function writeJsonAtomic(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true })
    const tmp = `${path}.${randomBytes(4).toString("hex")}.tmp`
    writeFileSync(tmp, JSON.stringify(value, null, 2))
    renameSync(tmp, path)
}

/** Reads JSON, or `fallback` when the file is missing or unreadable. */
export function readJson<T>(path: string, fallback: T): T {
    if (!existsSync(path)) return fallback
    try {
        return JSON.parse(readFileSync(path, "utf8")) as T
    } catch {
        return fallback
    }
}

export interface FileDigest {
    size: number
    sha256: string
    crc32c: string
}

/** One pass over a file: size, SHA-256 (hex) and CRC32C (base64, big-endian). */
export async function digestFile(path: string): Promise<FileDigest> {
    const sha = createHash("sha256")
    const crc = new Crc32c()
    let size = 0
    for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
        const b = chunk as Buffer
        sha.update(b)
        crc.update(b)
        size += b.length
    }
    return { size, sha256: sha.digest("hex"), crc32c: crc.base64() }
}

/**
 * A plain regular file: not a symlink or other link, and exactly one name
 * (a hard link would let a file elsewhere be moved, read or deleted as ours).
 */
export function isPlainFile(path: string): boolean {
    try {
        const st = lstatSync(path)
        return st.isFile() && !st.isSymbolicLink() && st.nlink <= 1
    } catch {
        return false
    }
}

/** `path` resolves (links followed) to somewhere strictly inside `dir`. */
export function isInside(path: string, dir: string): boolean {
    try {
        const r = realpathSync(path)
        const d = realpathSync(dir)
        return r.startsWith(d.endsWith(sep) ? d : d + sep)
    } catch {
        return false
    }
}
