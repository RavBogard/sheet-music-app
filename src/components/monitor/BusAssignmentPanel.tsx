"use client"

import { useState, useEffect, useCallback } from "react"
import { MonitorConfig, BusAssignment } from "@/types/monitor"
import { fetchTenantPeople } from "@/lib/users-firebase"
import { apiFetch } from "@/lib/api-client"
import { toast } from "sonner"
import { Users, X, ChevronDown } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useMonitorStore } from "@/lib/monitor-store"
import { useAuth } from "@/lib/auth-context"
import { useT } from "@/i18n/client"
import { useFormat } from "@/i18n/format-client"

/** The fields of a person this panel shows and assigns. */
interface RosterUser {
    uid: string
    email: string
    displayName: string
    role: string
}

interface BusAssignmentPanelProps {
    config: MonitorConfig
}

/** Normalize legacy single-assignment to array format. */
function getAssignments(raw: BusAssignment | BusAssignment[] | null | undefined): BusAssignment[] {
    if (!raw) return []
    return Array.isArray(raw) ? raw : [raw]
}

/** How an entry got on its bus: the stage plan, a timed hand override, or a standing hand assignment. */
export function assignmentKind(a: BusAssignment): "stage-map" | "override" | "standing" {
    if (a.source === "stage-map") return "stage-map"
    return typeof a.expiresAt === "number" ? "override" : "standing"
}

/**
 * Sound engineer panel for assigning musicians to monitor buses.
 * Entries that came from the stage plan are shown read-only with their window;
 * a hand override shows when it ends; an entry with no end is a standing one.
 * Supports multiple users per bus (e.g., shared wedge monitor).
 * Only active roles (admin, band_leader, musician) appear in the dropdown.
 */
export function BusAssignmentPanel({ config }: BusAssignmentPanelProps) {
    const t = useT()
    const fmt = useFormat()
    const when = (ms: number) => fmt.date(new Date(ms), { weekday: "short", hour: "numeric", minute: "2-digit" })
    const caption = (a: BusAssignment): string => {
        const kind = assignmentKind(a)
        if (kind === "stage-map") {
            return typeof a.startsAt === "number" && typeof a.expiresAt === "number"
                ? t("monitor.assignFromMapWindow", { from: when(a.startsAt), until: when(a.expiresAt) })
                : t("monitor.assignFromMap")
        }
        return kind === "override" ? t("monitor.assignOverrideUntil", { until: when(a.expiresAt as number) }) : t("monitor.assignStanding")
    }
    const [users, setUsers] = useState<RosterUser[]>([])
    const [openDropdown, setOpenDropdown] = useState<number | null>(null)

    const buses = useMonitorStore(state => state.buses)
    const { user: currentUser } = useAuth()

    useEffect(() => {
        // Multi-tenant phase 2: the roster is the host tenant's people, read
        // through /api/tenant/people (the mixer is CRC's; on another tenant's
        // host this panel is not reachable). A refused read leaves only "me".
        let cancelled = false
        const build = (all: RosterUser[]) => {
            // Only show active roles — exclude member, pending, denied
            const activeRoles = ['admin', 'band_leader', 'musician']
            let filtered = all
                .filter(u => !!u.displayName && activeRoles.includes(u.role))
                .sort((a, b) => (a.displayName || "").localeCompare(b.displayName || ""))

            // Ensure current user is always in the list
            if (currentUser && !filtered.some(u => u.uid === currentUser.uid)) {
                filtered = [{
                    uid: currentUser.uid,
                    email: currentUser.email || '',
                    displayName: currentUser.displayName || currentUser.email?.split('@')[0] || 'Me',
                    role: 'musician',
                }, ...filtered]
            }
            if (!cancelled) setUsers(filtered)
        }
        fetchTenantPeople()
            .then(({ people }) => build(people.map(p => ({
                uid: p.uid,
                email: p.email || '',
                displayName: p.displayName || '',
                role: p.role,
            }))))
            .catch(() => build([]))
        return () => { cancelled = true }
    }, [currentUser])

    // Close dropdown when clicking outside
    useEffect(() => {
        if (openDropdown === null) return
        const handleClick = () => setOpenDropdown(null)
        document.addEventListener("click", handleClick)
        return () => document.removeEventListener("click", handleClick)
    }, [openDropdown])

    // One bus, one person, through the server (a transaction on that slot only;
    // an added entry is a timed manual override). The panel never writes the map.
    const changeBus = useCallback(async (busIdx: number, uid: string, action: "add" | "remove"): Promise<boolean> => {
        try {
            const res = await apiFetch("/api/monitor/bus-assignment", {
                method: "POST",
                body: JSON.stringify({ busIndex: busIdx, uid, action }),
            })
            if (!res.ok) throw new Error(String(res.status))
            return true
        } catch {
            toast.error("Failed to update bus assignment")
            return false
        }
    }, [])

    const addUser = useCallback(async (busIdx: number, user: RosterUser) => {
        const current = getAssignments(config.busAssignments?.[String(busIdx)])
        if (current.some(a => a.userId === user.uid)) return // already assigned
        setOpenDropdown(null)
        if (await changeBus(busIdx, user.uid, "add")) toast.success(`Added ${user.displayName} to Bus ${busIdx}`)
    }, [config.busAssignments, changeBus])

    const removeUser = useCallback(async (busIdx: number, userId: string) => {
        const current = getAssignments(config.busAssignments?.[String(busIdx)])
        const removed = current.find(a => a.userId === userId)
        if ((await changeBus(busIdx, userId, "remove")) && removed) toast.success(`Removed ${removed.userName} from Bus ${busIdx}`)
    }, [config.busAssignments, changeBus])

    const parsedBuses = config.monitorBuses || []

    if (parsedBuses.length === 0) {
        return null
    }

    return (
        <div className="bg-card border border-border rounded-xl p-4">
            <h2 className="text-sm font-medium text-muted-foreground mb-3 flex items-center gap-2">
                <Users className="w-4 h-4" />
                Bus Assignments
            </h2>
            <div className="space-y-3">
                {parsedBuses.map(busIdx => {
                    const assignments = getAssignments(config.busAssignments?.[String(busIdx)])
                    const busName = buses.find(b => b.index === busIdx)?.name
                    const assignedIds = new Set(assignments.map(a => a.userId))
                    const availableUsers = users.filter(u => !assignedIds.has(u.uid))
                    const isOpen = openDropdown === busIdx

                    return (
                        <div key={busIdx} className="space-y-1.5">
                            <div className="shrink-0 text-sm font-medium text-foreground">
                                {busName && busName !== `Bus ${busIdx}`
                                    ? `${busName} \u2014 Bus ${busIdx}`
                                    : `Bus ${busIdx}`}
                            </div>

                            {/* Assigned user chips */}
                            <div className="flex flex-wrap gap-1.5">
                                {assignments.map(a => {
                                    const kind = assignmentKind(a)
                                    return (
                                        <span
                                            key={a.userId}
                                            data-testid={`assignment-${busIdx}-${a.userId}`}
                                            data-source={kind}
                                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-brand/15 border border-brand/25 text-sm text-foreground"
                                        >
                                            <span className="flex flex-col leading-tight">
                                                <span>{a.userName}</span>
                                                <span data-testid="assignment-caption" className="text-xs text-muted-foreground">{caption(a)}</span>
                                            </span>
                                            {kind !== "stage-map" && (
                                                <Button
                                                    variant="ghost"
                                                    size="icon-xs"
                                                    onClick={() => removeUser(busIdx, a.userId)}
                                                    className="ms-0.5 min-h-[44px] min-w-[44px] hover:bg-brand/20"
                                                    aria-label={t("monitor.assignRemove", { name: a.userName })}
                                                    title={t("monitor.assignRemove", { name: a.userName })}
                                                >
                                                    <X className="w-3 h-3" />
                                                </Button>
                                            )}
                                        </span>
                                    )
                                })}

                                {/* Add user button / dropdown */}
                                <div className="relative">
                                    <Button
                                        variant="ghost"
                                        size="xs"
                                        onClick={(e) => {
                                            e.stopPropagation()
                                            setOpenDropdown(isOpen ? null : busIdx)
                                        }}
                                        className="px-2.5 py-1 rounded-lg border border-dashed border-border text-muted-foreground hover:text-foreground hover:border-muted-foreground"
                                    >
                                        Add
                                        <ChevronDown className="w-3 h-3" />
                                    </Button>

                                    {isOpen && availableUsers.length > 0 && (
                                        <div
                                            className="absolute top-full left-0 mt-1 z-50 w-56 max-h-48 overflow-y-auto rounded-lg border border-border bg-popover shadow-lg"
                                            onClick={e => e.stopPropagation()}
                                        >
                                            {availableUsers.map(u => (
                                                <Button
                                                    key={u.uid}
                                                    variant="ghost"
                                                    size="sm"
                                                    onClick={() => addUser(busIdx, u)}
                                                    className="w-full justify-start rounded-none px-3 py-2 h-auto"
                                                >
                                                    {u.displayName}
                                                </Button>
                                            ))}
                                        </div>
                                    )}
                                    {isOpen && availableUsers.length === 0 && (
                                        <div className="absolute top-full left-0 mt-1 z-50 w-56 rounded-lg border border-border bg-popover shadow-lg px-3 py-2 text-sm text-muted-foreground">
                                            All users assigned
                                        </div>
                                    )}
                                </div>
                            </div>
                        </div>
                    )
                })}
            </div>
        </div>
    )
}
