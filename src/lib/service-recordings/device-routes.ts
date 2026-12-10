import "server-only"

import type { NextResponse } from "next/server"

import { getOrgConfig } from "@/lib/org/get-org-config"
import { codeOrgConfig } from "@/lib/org/config-code"
import { hasFeature } from "@/lib/org/features"
import { FEATURE, deviceError } from "@/lib/service-recordings/device-auth"
import type { Recorder } from "@/types/service-recording"

/** The recorder's tenants with the feature on, in its own order. */
export async function tenantsOn(recorder: Recorder): Promise<string[]> {
    const out: string[] = []
    for (const t of recorder.tenants ?? []) if (await hasFeature(t, FEATURE)) out.push(t)
    return out
}

/** 404 feature_off when the feature is off for every tenant the recorder lists. */
export async function anyTenantOn(recorder: Recorder): Promise<NextResponse | null> {
    return (await tenantsOn(recorder)).length ? null : deviceError("feature_off", 404)
}

/** The tenant's public today.json, on its primary host (null when the tenant has no config). */
export async function todayUrlFor(orgId: string): Promise<string | null> {
    let config = null
    try {
        config = await getOrgConfig(orgId)
    } catch {
        config = null
    }
    const host = (config ?? codeOrgConfig(orgId))?.domains.primary
    return host ? `https://${host}/today.json` : null
}
