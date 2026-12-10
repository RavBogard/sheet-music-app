import { NextResponse } from "next/server"
import { z } from "zod"

import { createApiHandler } from "@/lib/api-wrapper"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { requireFeature } from "@/lib/org/features"
import { checkRateLimit } from "@/lib/rate-limit"
import { adminError, issuePairingCode, requireAdminOfAll } from "@/lib/service-recordings/admin"
import { opError } from "@/lib/service-recordings/op-response"
import { checkAccess, listRecordersFor } from "@/lib/service-recordings/ops"
import { FEATURE } from "@/lib/service-recordings/device-auth"
import { MAX_RECORDER_TENANTS, RECORDERS, nowIso } from "@/lib/service-recordings/store"
import { newRecorderId } from "@/lib/service-recordings/tokens"
import type { Recorder } from "@/types/service-recording"

export const dynamic = "force-dynamic"

const Body = z
    .object({
        name: z.string().trim().min(1).max(80),
        site: z.string().trim().min(1).max(80),
        tenants: z.array(z.string().min(1).max(40)).min(1).max(MAX_RECORDER_TENANTS),
    })
    .strict()

/**
 * POST /api/recorders {name, site, tenants[]}
 *
 * Creates a recorder (`pending`) and returns a one-time pairing code, shown
 * once, valid 15 minutes, single use. The caller must be admin of the host
 * tenant AND of every tenant listed (checked against each tenant's
 * membership), with the feature on for each.
 */
export const POST = createApiHandler<unknown, typeof Body>(
    async (ctx) => {
        const off = await requireFeature(ctx.auth.orgId, FEATURE)
        if (off) return off
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited

        const body = ctx.body!
        const tenants = [...new Set(body.tenants)]
        const denied = await requireAdminOfAll(ctx.auth.uid, tenants)
        if (denied) return denied

        if (!initAdmin()) return adminError("server_not_ready", 503)
        const db = getFirestore()
        const recorderId = newRecorderId()
        const recorder: Recorder = {
            id: recorderId,
            name: body.name,
            site: body.site,
            tenants,
            status: "pending",
            agentVersion: null,
            lastHeartbeatAt: null,
            lastSelfCheck: null,
            freeDiskBytes: null,
            uploadQueue: null,
            state: null,
            createdAt: nowIso(),
            createdBy: ctx.auth.uid,
        }
        const issued = await db.runTransaction(async (tx) => {
            tx.create(db.collection(RECORDERS).doc(recorderId), recorder)
            return issuePairingCode(tx, db, recorderId, ctx.auth.uid, null, null)
        })
        return NextResponse.json(
            { recorderId, pairingCode: issued.pairingCode, expiresAt: issued.expiresAt },
            { status: 201, headers: { "cache-control": "no-store" } },
        )
    },
    { role: "admin", schema: Body },
)

/**
 * GET /api/recorders
 *
 * The recorders that list the host tenant, for its band leaders, admins and
 * sound engineers: name, site, status, agent version, last heartbeat and
 * self-check, free disk, upload queue, recording, next recording, alert.
 * Never the token hash, never another tenant's requests. Clients cannot list
 * `recorders` through the rules; pages get them here.
 */
export const GET = createApiHandler(
    async (ctx) => {
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited
        if (!initAdmin()) return adminError("server_not_ready", 503)
        const db = getFirestore()
        const denied = await checkAccess(db, ctx.auth.uid, ctx.auth.orgId, "staff")
        if (denied) return opError(denied)
        const recorders = await listRecordersFor(db, ctx.auth.orgId)
        return NextResponse.json({ recorders }, { headers: { "cache-control": "no-store" } })
    },
    { role: "member" },
)
