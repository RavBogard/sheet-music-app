import { EVENT_DATE_RE, SERVICE_TYPE_RE, SETLIST_ID_RE, TENANT_RE, cleanName } from "./util/safe"
import type { TodayService } from "./wire"

/**
 * The schedule: each tenant's public `today.json`, read every 15 minutes and
 * kept on disk so a dead network on a Friday still records. Only entries with
 * a start time count: a service with no start time is not recorded.
 */

export interface ScheduledService {
    /** Stable across polls and restarts: tenant, setlist and start. Data only, never a path. */
    key: string
    tenant: string
    setlistId?: string
    name: string
    serviceType?: string
    eventDate: string
    /** Epoch ms of the service's start. */
    startsAt: number
}

export interface ScheduleCacheEntry {
    tenant: string
    fetchedAt: number
    services: ScheduledService[]
}

/** Reads one tenant's today.json body; anything malformed is dropped, never guessed. */
export function parseToday(tenant: string, body: unknown): ScheduledService[] {
    if (!TENANT_RE.test(tenant)) return []
    if (!body || typeof body !== "object") return []
    const services = (body as { services?: unknown }).services
    if (!Array.isArray(services)) return []
    const out: ScheduledService[] = []
    for (const raw of services.slice(0, 100) as TodayService[]) {
        if (!raw || typeof raw !== "object") continue
        const startsAt = typeof raw.startsAt === "string" ? Date.parse(raw.startsAt) : NaN
        if (!Number.isFinite(startsAt)) continue
        if (typeof raw.eventDate !== "string" || !EVENT_DATE_RE.test(raw.eventDate)) continue
        const setlistId = typeof raw.setlistId === "string" && SETLIST_ID_RE.test(raw.setlistId) ? raw.setlistId : undefined
        const serviceType = typeof raw.serviceType === "string" && SERVICE_TYPE_RE.test(raw.serviceType) ? raw.serviceType : undefined
        out.push({
            key: `${tenant}|${setlistId ?? "-"}|${new Date(startsAt).toISOString()}`,
            tenant,
            ...(setlistId ? { setlistId } : {}),
            name: cleanName(raw.name, `Service ${raw.eventDate}`),
            ...(serviceType ? { serviceType } : {}),
            eventDate: raw.eventDate,
            startsAt,
        })
    }
    return out
}

/** Every cached tenant's services that are still listed by the server, soonest first. */
export function mergeSchedule(cache: Record<string, ScheduleCacheEntry>, tenants: string[]): ScheduledService[] {
    const seen = new Set<string>()
    const all: ScheduledService[] = []
    for (const t of tenants) {
        for (const s of cache[t]?.services ?? []) {
            if (seen.has(s.key)) continue
            seen.add(s.key)
            all.push(s)
        }
    }
    return all.sort((a, b) => a.startsAt - b.startsAt)
}
