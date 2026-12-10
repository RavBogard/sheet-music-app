import "server-only"

import { createHash, randomBytes, timingSafeEqual } from "node:crypto"

/**
 * Service recording: the recorder's secrets. A pairing code is typed or pasted
 * once by a person; a device token is what the recorder then sends on every
 * device call. Only SHA-256 hashes of either are ever stored.
 */

/** No 0/O/1/I: a person may type it. 32 symbols = 5 bits each. */
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const CODE_GROUPS = 4
const CODE_GROUP_LEN = 5
/** 20 symbols × 5 bits = 100 bits. */
export const PAIRING_CODE_LEN = CODE_GROUPS * CODE_GROUP_LEN
export const PAIRING_CODE_TTL_MS = 15 * 60 * 1000

export const RECORDER_ID_RE = /^rcdr-[a-f0-9]{16}$/
const TOKEN_PREFIX = "crrec_"
/** `crrec_<recorderId>.<43 chars of base64url = 32 random bytes>` */
const TOKEN_RE = /^crrec_(rcdr-[a-f0-9]{16})\.([A-Za-z0-9_-]{43})$/

export function sha256Hex(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex")
}

export function newRecorderId(): string {
    return `rcdr-${randomBytes(8).toString("hex")}`
}

/** `ABCDE-FGHJK-LMNPQ-RSTUV`. Each symbol is drawn without modulo bias (256 = 8 × 32). */
export function newPairingCode(): string {
    const bytes = randomBytes(PAIRING_CODE_LEN)
    let out = ""
    for (let i = 0; i < PAIRING_CODE_LEN; i++) {
        if (i > 0 && i % CODE_GROUP_LEN === 0) out += "-"
        out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length]
    }
    return out
}

/** Upper-case, dashes and spaces dropped; null when it cannot be a code. */
export function normalizePairingCode(raw: unknown): string | null {
    if (typeof raw !== "string" || raw.length > 64) return null
    const s = raw.toUpperCase().replace(/[\s-]/g, "")
    if (s.length !== PAIRING_CODE_LEN) return null
    for (const ch of s) if (!CODE_ALPHABET.includes(ch)) return null
    return s
}

/** The pairing code's lookup id: SHA-256 of the normalized code. */
export function pairingCodeId(normalized: string): string {
    return sha256Hex(`pair:${normalized}`)
}

/** The rate-limit bucket for guesses at one code: its first group. */
export function pairingCodePrefix(normalized: string): string {
    return normalized.slice(0, CODE_GROUP_LEN)
}

export function newDeviceToken(recorderId: string): string {
    return `${TOKEN_PREFIX}${recorderId}.${randomBytes(32).toString("base64url")}`
}

/** The recorder id a token claims, or null when it is not shaped like a device token. */
export function parseDeviceToken(token: string): { recorderId: string } | null {
    const m = TOKEN_RE.exec(token)
    return m ? { recorderId: m[1] } : null
}

export function deviceTokenHash(token: string): string {
    return sha256Hex(token)
}

/** Constant-time compare of two hex digests. */
export function hashesEqual(a: string, b: unknown): boolean {
    if (typeof b !== "string" || a.length !== b.length) return false
    return timingSafeEqual(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"))
}
