import crypto from "crypto"
import { FieldValue, Timestamp } from "firebase-admin/firestore"
import { writeInputHash } from "@/lib/mcp/write-receipts"
import { logger } from "@/lib/logger"

/**
 * Two calls with a sealed, single-use preview token for MCP actions that reach
 * other people or cannot be undone (the owner's ruling, 2026-11). The server
 * enforces the two calls; it cannot verify that a person said yes in between
 * (the tool descriptions and agent guides tell the agent to wait for it).
 * A confirmed tool runs in two calls:
 *
 *   1. without `confirmToken`: every check the real call makes, nothing
 *      written or sent, and a preview of exactly what would happen plus a
 *      `confirmToken`;
 *   2. the same arguments plus that `confirmToken`: the token is opened,
 *      checked against this call, spent, and the action runs.
 *
 * The token is sealed with AES-256-GCM under a key derived (HKDF-SHA256, its
 * own info label) from the server's SESSION_ROLE_SECRET, so it is opaque to the
 * client and any change to it fails the authentication tag. It names the
 * caller's uid, the tenant, the tool, a hash of the canonical arguments (every
 * argument but `confirmToken`, and for notify_band also `dryRun`), a random id
 * and an expiry ten minutes out. A token presented on any other call (another
 * person, tenant, tool or argument set) is refused, and so is one already
 * spent: the spend is a Firestore `create()` of `mcp_confirm_spent/{id}`,
 * which only one caller can win, made BEFORE the action runs.
 *
 * Works on every MCP client: it is two ordinary tool calls, nothing in the
 * protocol beyond them.
 */

/** The tools that need the yes. Mixer tools are out of scope until the owner rules on them. */
export const CONFIRM_TOOLS = [
    "notify_band",
    "delete_setlist",
    "delete_chart",
    "delete_template",
    "delete_contact",
    "finalize_stage_plan",
    "enable_stage_emails",
    "undo_usual_mix",
] as const
export type ConfirmTool = (typeof CONFIRM_TOOLS)[number]

export const CONFIRM_TOKEN_TTL_MS = 10 * 60 * 1000
/** Spent records outlive their token by this much, so instances whose clocks differ a little still agree. */
export const CONFIRM_SPENT_GRACE_MS = 5 * 60 * 1000
export const CONFIRM_SPENT_COLLECTION = "mcp_confirm_spent"
/** Upper bound accepted on the wire; real tokens are about 250 characters. */
export const CONFIRM_TOKEN_MAX_LENGTH = 1024

const TOKEN_PREFIX = "c1."
const AAD = Buffer.from("crl-mcp-confirm-token/v1", "utf8")
const HKDF_SALT = Buffer.from("crl-mcp-confirm", "utf8")
const HKDF_INFO_PREFIX = "mcp confirm token sealing key v1; deployment="

export interface ConfirmBinding {
    uid: string
    org: string
    tool: ConfirmTool
    /** confirmArgsHash of the call's arguments. */
    argsHash: string
}

/**
 * What the preview saw, sealed into the token and handed back to the real
 * call, so the confirmed call acts only on the state the person was shown:
 *  - `version`: the setlist version (notify_band, delete_setlist); a setlist
 *    edited since is refused as stale_version;
 *  - `digest`: a sha256 of what the preview showed (notify_band: the resolved
 *    delivery set; the other deletes: the fields the preview displays); a
 *    difference is refused (recipients_changed / changed_since_preview).
 */
export interface ConfirmPin {
    version?: number
    digest?: string
}

interface SealedPayload {
    /** token id (spent-record key) */
    j: string
    u: string
    o: string
    t: string
    h: string
    /** expiry, epoch ms */
    x: number
    /** the pinned setlist version, when the preview had one */
    v?: number
    /** the pinned preview digest, when the preview had one */
    d?: string
}

/** The signing secret is missing where a stable key is required. Nothing may run. */
export class ConfirmKeyUnavailableError extends Error {
    constructor() {
        super("The server has no confirmation key configured.")
        this.name = "ConfirmKeyUnavailableError"
    }
}

let processLocalKey: Buffer | null = null

/**
 * The sealing key. Derived from SESSION_ROLE_SECRET, which env.mjs already
 * requires on Vercel Production, so no new variable has to be set. The
 * deployment environment (VERCEL_ENV: production, preview, development; off
 * Vercel "local") is part of the derivation, so a token minted on a preview
 * deployment that shares the secret and the database never opens in
 * production, and the other way round.
 *
 * Without the secret: on Vercel (production or preview, where calls land on
 * different instances) this throws and the confirmed tools refuse; it never
 * falls back to a constant. Off Vercel (tests, a local dev server, one
 * process) a random key made once per process stands in, so tokens work
 * within that process and nowhere else.
 */
export function confirmKey(): Buffer {
    const secret = process.env.SESSION_ROLE_SECRET
    if (secret) {
        const info = Buffer.from(HKDF_INFO_PREFIX + (process.env.VERCEL_ENV || "local"), "utf8")
        return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secret, "utf8"), HKDF_SALT, info, 32))
    }
    if (process.env.VERCEL_ENV) throw new ConfirmKeyUnavailableError()
    if (!processLocalKey) processLocalKey = crypto.randomBytes(32)
    return processLocalKey
}

/** The arguments a token is bound to: everything but the token itself (and the omitted keys). */
export function confirmArgsHash(args: Record<string, unknown>, omit: readonly string[] = []): string {
    const rest: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(args)) {
        if (k === "confirmToken" || omit.includes(k)) continue
        rest[k] = v
    }
    return writeInputHash(rest)
}

function b64url(buf: Buffer): string {
    return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")
}

function fromB64url(s: string): Buffer | null {
    if (!/^[A-Za-z0-9_-]+$/.test(s)) return null
    const buf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64")
    // Canonical encodings only: the last character's unused bits may not vary,
    // so exactly one string is a given token.
    return b64url(buf) === s ? buf : null
}

export interface MintedConfirmToken {
    confirmToken: string
    expiresAt: string
}

/** Seal a token for exactly this caller, tenant, tool and argument set. Throws ConfirmKeyUnavailableError. */
export function mintConfirmToken(
    binding: ConfirmBinding,
    now: number = Date.now(),
    pin: ConfirmPin = {},
): MintedConfirmToken {
    const key = confirmKey()
    const exp = now + CONFIRM_TOKEN_TTL_MS
    const payload: SealedPayload = {
        j: crypto.randomBytes(16).toString("hex"),
        u: binding.uid,
        o: binding.org,
        t: binding.tool,
        h: binding.argsHash,
        x: exp,
        ...(typeof pin.version === "number" ? { v: pin.version } : {}),
        ...(typeof pin.digest === "string" ? { d: pin.digest } : {}),
    }
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv)
    cipher.setAAD(AAD)
    const ct = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()])
    const tag = cipher.getAuthTag()
    return {
        confirmToken: TOKEN_PREFIX + b64url(Buffer.concat([iv, ct, tag])),
        expiresAt: new Date(exp).toISOString(),
    }
}

export type OpenedConfirmToken =
    | { ok: true; id: string; expiresAtMs: number; pin: ConfirmPin }
    | { ok: false; reason: "invalid" | "expired" | "mismatch" }

/** Open a token and check it against this call. Throws ConfirmKeyUnavailableError. */
export function openConfirmToken(
    token: string,
    binding: ConfirmBinding,
    now: number = Date.now(),
): OpenedConfirmToken {
    const key = confirmKey()
    if (typeof token !== "string" || !token.startsWith(TOKEN_PREFIX) || token.length > CONFIRM_TOKEN_MAX_LENGTH) {
        return { ok: false, reason: "invalid" }
    }
    const raw = fromB64url(token.slice(TOKEN_PREFIX.length))
    if (!raw || raw.length < 12 + 16 + 2) return { ok: false, reason: "invalid" }
    let payload: SealedPayload
    try {
        const iv = raw.subarray(0, 12)
        const tag = raw.subarray(raw.length - 16)
        const ct = raw.subarray(12, raw.length - 16)
        const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv)
        decipher.setAAD(AAD)
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8")
        payload = JSON.parse(plain) as SealedPayload
    } catch {
        return { ok: false, reason: "invalid" }
    }
    if (
        !payload ||
        typeof payload.j !== "string" ||
        !/^[0-9a-f]{32}$/.test(payload.j) ||
        typeof payload.x !== "number" ||
        (payload.v !== undefined && !Number.isInteger(payload.v)) ||
        (payload.d !== undefined && (typeof payload.d !== "string" || !/^[0-9a-f]{64}$/.test(payload.d)))
    ) {
        return { ok: false, reason: "invalid" }
    }
    if (
        payload.u !== binding.uid ||
        payload.o !== binding.org ||
        payload.t !== binding.tool ||
        payload.h !== binding.argsHash
    ) {
        return { ok: false, reason: "mismatch" }
    }
    if (!(now < payload.x)) return { ok: false, reason: "expired" }
    return {
        ok: true,
        id: payload.j,
        expiresAtMs: payload.x,
        pin: {
            ...(typeof payload.v === "number" ? { version: payload.v } : {}),
            ...(typeof payload.d === "string" ? { digest: payload.d } : {}),
        },
    }
}

/** Firestore's ALREADY_EXISTS, as the Admin SDK reports it (gRPC code 6). */
function isAlreadyExists(err: unknown): boolean {
    if (!err || typeof err !== "object") return false
    const e = err as { code?: unknown; message?: unknown }
    return e.code === 6 || e.code === "already-exists" || (typeof e.message === "string" && /ALREADY_EXISTS/.test(e.message))
}

/**
 * Spend a token id. Exactly one caller wins the `create()`; every other one
 * (a replay, the loser of a concurrent double call) gets "already_spent".
 * Expired records are swept here, a few at a time (the store holds one row
 * per confirmed action, and a row is useless once its token has expired).
 */
export async function spendConfirmToken(
    db: FirebaseFirestore.Firestore,
    opened: { id: string; expiresAtMs: number },
    binding: ConfirmBinding,
): Promise<"spent" | "already_spent"> {
    const ref = db.collection(CONFIRM_SPENT_COLLECTION).doc(opened.id)
    try {
        await ref.create({
            tool: binding.tool,
            uid: binding.uid,
            orgId: binding.org,
            spentAt: FieldValue.serverTimestamp(),
            expiresAt: Timestamp.fromMillis(opened.expiresAtMs + CONFIRM_SPENT_GRACE_MS),
        })
    } catch (err) {
        if (isAlreadyExists(err)) return "already_spent"
        throw err
    }
    await sweepSpentConfirmTokens(db)
    return "spent"
}

/** Best effort: delete a few spent records whose token has long expired. Never throws. */
export async function sweepSpentConfirmTokens(db: FirebaseFirestore.Firestore, limit = 20): Promise<number> {
    try {
        const snap = await db
            .collection(CONFIRM_SPENT_COLLECTION)
            .where("expiresAt", "<", Timestamp.now())
            .limit(limit)
            .get()
        if (snap.empty) return 0
        const batch = db.batch()
        snap.docs.forEach((d) => batch.delete(d.ref))
        await batch.commit()
        return snap.size
    } catch (err) {
        logger.warn("[mcp confirm] spent-token sweep failed (non-fatal)", {
            message: err instanceof Error ? err.message : String(err),
        })
        return 0
    }
}

/**
 * The digest a delete preview pins: a sha256 of the fields it showed. The
 * confirmed delete recomputes it from what it reads and refuses on any
 * difference (changedSincePreviewError).
 */
export function previewDigest(fields: Record<string, unknown>): string {
    return writeInputHash(fields)
}
