import { NextResponse } from "next/server"
import type { AuthResult } from "@/lib/api-auth"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { requireFeature } from "@/lib/org/features"
import type { StageApiResult, StageCaller } from "./web-api"

/** Shared by the stage-map routes: the caller in the host tenant, the feature gate, the reply. */
export function stageCaller(auth: AuthResult): StageCaller {
    return { uid: auth.uid, orgId: auth.orgId, isBandLeader: auth.isBandLeader }
}

export async function withStage(auth: AuthResult, run: (db: FirebaseFirestore.Firestore, caller: StageCaller) => Promise<StageApiResult>): Promise<NextResponse> {
    const off = await requireFeature(auth.orgId, "stageMaps")
    if (off) return off
    initAdmin()
    const out = await run(getFirestore(), stageCaller(auth))
    return NextResponse.json(out.body, { status: out.status, headers: { "cache-control": "no-store" } })
}

export function setlistIdOf(params: unknown): string {
    const id = (params as { setlistId?: unknown } | undefined)?.setlistId
    return typeof id === "string" && !id.includes("/") ? id : ""
}
