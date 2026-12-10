"use client"

import { usePathname } from "next/navigation"

import { S } from "@/lib/service-recordings/ui-strings"
import { hasAlert } from "@/lib/service-recordings/ui-format"
import { useRecorders } from "./useRecorders"

/**
 * A small dot on the Recorders nav entry when any of the tenant's recorders has
 * an alert. Mounted only inside the entry that shows for leaders and engineers
 * with the feature on, so nobody else makes the request. A slow poll, no listener.
 */
export function RecorderNavAlert() {
    // The app shell also renders around /perform: nothing is fetched or drawn there.
    const onPerform = (usePathname() ?? "").startsWith("/perform")
    const { recorders } = useRecorders(!onPerform, 120_000)
    if (onPerform || !recorders || !hasAlert(recorders)) return null
    return (
        <span data-testid="recorder-nav-alert" role="img" aria-label={S.navAlert} title={S.navAlert} className="ms-1.5 inline-block h-2 w-2 rounded-full bg-destructive align-middle" />
    )
}
