import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { filterIndex } from "@/lib/archive/fold"
import { buildArchiveIndex, getServicePage } from "@/lib/archive/read"
import { richError } from "@/lib/mcp/errors"
import { getTenantAccess, hasTenantRole } from "@/lib/org/access"
import { hasFeature } from "@/lib/org/features"
import { isValidOrgId } from "@/lib/org/org-id"
import type { OrgId } from "@/lib/org/types"

/**
 * Service recording D1: the read tools over the Archive (feature
 * `serviceRecordings`, tenant-tools.ts). They read through the same readers as
 * the pages (src/lib/archive/read.ts), so they return only released services of
 * the caller's own tenant, only playable (live) items, and no storage paths,
 * stems or other tenant's ids. The caller must be a signed-in member of the
 * tenant, the same people who may open the Archive on a members-only tenant.
 */

type Firestore = ReturnType<typeof getFirestore>

async function gate(db: Firestore, uid: string, org: OrgId) {
    if (!isValidOrgId(org)) return richError("invalid_tenant", "Unknown organization.", { errorCode: 400 })
    const a = await getTenantAccess(uid, org, { db })
    if (!hasTenantRole(a, "member")) return richError("forbidden_role", "Only members of this organization can read the recording archive.", { errorCode: 403 })
    if (!(await hasFeature(org, "serviceRecordings"))) {
        return richError("feature_off", "Service recording is switched off for this organization.", { errorCode: 404 })
    }
    return null
}

export interface ListServiceRecordingsArgs {
    year?: number
    query?: string
    limit?: number
}

export async function listServiceRecordingsTool(uid: string, args: ListServiceRecordingsArgs, org: OrgId) {
    initAdmin()
    const db = getFirestore()
    const denied = await gate(db, uid, org)
    if (denied) return denied
    const index = await buildArchiveIndex(db, org, "members")
    const q = (args.query ?? "").trim()
    const found = filterIndex(index.services, { query: q, year: args.year ?? null, serviceType: null })
    const limit = Math.min(Math.max(args.limit ?? 50, 1), 200)
    return { ok: true, total: found.length, services: found.slice(0, limit) }
}

export async function getServiceRecordingTool(uid: string, args: { serviceRecordingId: string }, org: OrgId) {
    initAdmin()
    const db = getFirestore()
    const denied = await gate(db, uid, org)
    if (denied) return denied
    const page = await getServicePage(db, org, "members", args.serviceRecordingId)
    if (!page) return richError("not_found", "No released service recording with that id in this organization.", { errorCode: 404 }, "List them with list_service_recordings.")
    return { ok: true, ...page }
}
