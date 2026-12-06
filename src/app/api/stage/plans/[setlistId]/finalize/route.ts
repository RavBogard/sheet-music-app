import { createApiHandler } from "@/lib/api-wrapper"
import { setlistIdOf, withStage } from "@/lib/stage/route-helpers"
import { FinalizeBody, finalizeStagePlanWeb } from "@/lib/stage/web-api"

// Mark final (after the page's confirm dialog): store.finalizePlan, then the
// change notice, which sends only while the tenant's emailEnabled is on.
export const POST = createApiHandler(
    async (ctx) => withStage(ctx.auth, (db, caller) => finalizeStagePlanWeb(db, caller, setlistIdOf(ctx.params), ctx.body!)),
    { role: "member", schema: FinalizeBody },
)
