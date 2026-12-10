import { SERVICE_TYPE_RE, SETLIST_ID_RE, cleanName } from "../util/safe"
import { BRIEF_MAX_CHANNELS, BRIEF_MAX_CUES, BRIEF_MAX_ROWS, BRIEF_ROW_TYPES, BRIEF_TITLE_MAX, type BriefCue, type BriefRow, type ServiceBrief } from "../wire"

/**
 * The service brief and the cues file are UNTRUSTED: whatever the server (or a file
 * on the box) says is checked for shape and capped here, and the result is used as
 * data only (never in a path or an argument list).
 */

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)
const MAX_MS = 4_102_444_800_000 // year 2100

function title(v: unknown): string | null {
    const s = cleanName(v, "")
    return s ? s.slice(0, BRIEF_TITLE_MAX) : null
}

export function parseCues(raw: unknown): BriefCue[] {
    if (!Array.isArray(raw)) return []
    const out: BriefCue[] = []
    for (const c of raw.slice(0, BRIEF_MAX_CUES)) {
        if (!isObj(c) || typeof c.atMs !== "number" || !Number.isFinite(c.atMs) || c.atMs <= 0 || c.atMs > MAX_MS) continue
        const t = title(c.title)
        const momentId = typeof c.momentId === "string" && SETLIST_ID_RE.test(c.momentId) ? c.momentId : undefined
        if (!t && !momentId) continue
        out.push({ atMs: Math.round(c.atMs), ...(momentId ? { momentId } : {}), ...(t ? { title: t } : {}), ...(c.kind === "prayer" ? { kind: "prayer" as const } : { kind: "other" as const }) })
    }
    return out.sort((a, b) => a.atMs - b.atMs)
}

export function parseBrief(raw: unknown): ServiceBrief | null {
    if (!isObj(raw) || raw.v !== 1 || !Array.isArray(raw.rows)) return null
    const rows: BriefRow[] = []
    for (const r of raw.rows.slice(0, BRIEF_MAX_ROWS)) {
        if (!isObj(r) || typeof r.trackId !== "string" || !SETLIST_ID_RE.test(r.trackId)) continue
        const t = title(r.title)
        if (!t) continue
        const type = (BRIEF_ROW_TYPES as readonly unknown[]).includes(r.type) ? (r.type as BriefRow["type"]) : "other"
        const songId = typeof r.songId === "string" && SETLIST_ID_RE.test(r.songId) ? r.songId : undefined
        rows.push({ trackId: r.trackId, title: t, type, ...(songId ? { songId } : {}) })
    }
    const channels: NonNullable<ServiceBrief["channels"]> = []
    if (Array.isArray(raw.channels)) {
        for (const c of raw.channels.slice(0, BRIEF_MAX_CHANNELS)) {
            if (isObj(c) && typeof c.number === "number" && Number.isInteger(c.number) && c.number >= 1 && c.number <= BRIEF_MAX_CHANNELS) {
                const name = cleanName(c.name, "").slice(0, 40)
                if (name) channels.push({ number: c.number, name })
            }
        }
    }
    const serviceType = typeof raw.serviceType === "string" && SERVICE_TYPE_RE.test(raw.serviceType) ? raw.serviceType : undefined
    const speaker = cleanName(raw.speaker, "").slice(0, 80) || undefined
    const cues = parseCues(raw.cues)
    return { v: 1, ...(serviceType ? { serviceType } : {}), ...(speaker ? { speaker } : {}), rows, ...(cues.length ? { cues } : {}), ...(channels.length ? { channels } : {}) }
}
