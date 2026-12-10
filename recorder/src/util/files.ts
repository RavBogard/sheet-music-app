import { createHash, randomBytes } from "node:crypto"
import {
    closeSync,
    constants,
    createReadStream,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    openSync,
    readFileSync,
    readSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
    writeSync,
} from "node:fs"
import { basename, dirname, join, sep } from "node:path"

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

/**
 * `path` is a real folder: not a symlink or junction (lstat), and it resolves
 * to exactly where its (trusted) parent says it is. Check this before the
 * service writes, deletes or moves anything in a folder a lower-privileged
 * user can change.
 */
export function isRealDir(path: string): boolean {
    try {
        const st = lstatSync(path)
        if (!st.isDirectory() || st.isSymbolicLink()) return false
        const real = realpathSync.native(path)
        const want = join(realpathSync.native(dirname(path)), basename(path))
        return process.platform === "win32" ? real.toLowerCase() === want.toLowerCase() : real === want
    } catch {
        return false
    }
}

/**
 * Copies through one open handle, so the file read is the file checked:
 * fstat on that handle must show a regular file with one name and the same
 * identity and size as `expected` (an lstat taken before). Creates `dest`
 * new (never overwrites). False, with nothing left at `dest`, otherwise.
 */
export function copyFromHandle(src: string, dest: string, expected: { ino: bigint; size: bigint }): boolean {
    let fd: number
    try {
        fd = openSync(src, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    } catch {
        return false
    }
    let out: number | null = null
    try {
        const st = fstatSync(fd, { bigint: true })
        if (!st.isFile() || st.nlink !== 1n || st.ino !== expected.ino || st.size !== expected.size) return false
        out = openSync(dest, "wx")
        const buf = Buffer.allocUnsafe(1024 * 1024)
        for (;;) {
            const n = readSync(fd, buf, 0, buf.length, null)
            if (n === 0) break
            writeSync(out, buf, 0, n)
        }
        return true
    } catch {
        if (out !== null) {
            closeSync(out)
            out = null
            rmSync(dest, { force: true })
        }
        return false
    } finally {
        if (out !== null) closeSync(out)
        closeSync(fd)
    }
}

export type MoveResult = "moved" | "not_plain" | "failed"

/**
 * Moves a captured file into the recordings folder. Rename first (same
 * volume); on failure, a copy through a checked handle, then the source name
 * is removed. After a rename the file's ACL is reset to the recordings
 * folder's (`secure`); if that fails, the file is replaced by a fresh copy,
 * which takes the folder's ACL. The result is always a plain file.
 */
export function moveCaptured(src: string, dest: string, secure: (path: string) => boolean, rename: (a: string, b: string) => void = renameSync): MoveResult {
    let st
    try {
        st = lstatSync(src, { bigint: true })
    } catch {
        return "failed"
    }
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1n) return "not_plain"
    let renamed = true
    try {
        rename(src, dest)
    } catch {
        renamed = false
    }
    if (!renamed) {
        if (!copyFromHandle(src, dest, { ino: st.ino, size: st.size })) return "failed"
        rmSync(src, { force: true })
        return "moved"
    }
    if (!isPlainFile(dest)) {
        rmSync(dest, { force: true })
        return "not_plain"
    }
    if (secure(dest)) return "moved"
    const moved = lstatSync(dest, { bigint: true })
    const tmp = `${dest}.${randomBytes(4).toString("hex")}.tmp`
    if (!copyFromHandle(dest, tmp, { ino: moved.ino, size: moved.size })) return "failed"
    rmSync(dest, { force: true })
    renameSync(tmp, dest)
    return "moved"
}
