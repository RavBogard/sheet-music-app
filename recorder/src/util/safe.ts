import { createHash, randomBytes } from "node:crypto"

/**
 * Everything the server or a schedule sends is DATA. Nothing from outside is
 * ever used in a file path, a command line or an OSC address: the agent makes
 * its own ids for those, and checks the few ids it forwards against the
 * server's own patterns.
 */

export const SETLIST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
export const SERVICE_TYPE_RE = /^[A-Za-z0-9_-]{1,40}$/
export const EVENT_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
export const SERVICE_RECORDING_ID_RE = /^srec-[a-f0-9]{20}$/
/** A service item (`<serviceRecordingId>-i<nnn>`), as the app's SERVICE_ITEM_ID_RE. */
export const SERVICE_ITEM_ID_RE = /^srec-[a-f0-9]{20}-i\d{3}$/
export const ITEM_ID_RE = /^(rq|ra)-[a-f0-9]{16}$/
/** The server's ORG_ID_PATTERN with its 2–40 length. */
export const TENANT_RE = /^(?=.{2,40}$)[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/
export const SEMVER_RE = /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/

export function sha256Hex(s: string): string {
    return createHash("sha256").update(s, "utf8").digest("hex")
}

/** A session key the server accepts (`^[A-Za-z0-9._-]{1,64}$`), derived by hashing, never copied. */
export function sessionKeyFor(prefix: "sch" | "req" | "loc", source: string): string {
    return `${prefix}-${sha256Hex(source).slice(0, 24)}`
}

/** The agent's own id for a local recording: time plus random hex. Used for folder names. */
export function newLocalId(nowMs: number): string {
    const d = new Date(nowMs)
    const stamp = d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z").replace("T", "-")
    return `r${stamp}-${randomBytes(3).toString("hex")}`
}

export const LOCAL_ID_RE = /^r\d{8}-\d{6}Z-[a-f0-9]{6}$/

/** A display name for JSON metadata only: trimmed, control characters dropped, capped. */
export function cleanName(raw: unknown, fallback: string): string {
    if (typeof raw !== "string") return fallback
    const s = raw.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 200)
    return s || fallback
}

export function compareSemver(a: string, b: string): number {
    const pa = SEMVER_RE.exec(a)
    const pb = SEMVER_RE.exec(b)
    if (!pa || !pb) throw new Error("not a version")
    for (let i = 1; i <= 3; i++) {
        const d = Number(pa[i]) - Number(pb[i])
        if (d) return d < 0 ? -1 : 1
    }
    return 0
}

export function randomHex(bytes: number): string {
    return randomBytes(bytes).toString("hex")
}
