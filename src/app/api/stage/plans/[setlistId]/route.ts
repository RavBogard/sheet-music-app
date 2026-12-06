import { createApiHandler } from "@/lib/api-wrapper"
import { setlistIdOf, withStage } from "@/lib/stage/route-helpers"
import { getStagePlanPage } from "@/lib/stage/web-api"

// The plan page's data (reload after a conflict). Any member of the host tenant.
export const GET = createApiHandler(
    async (ctx) => withStage(ctx.auth, (db, caller) => getStagePlanPage(db, caller, setlistIdOf(ctx.params))),
    { role: "member" },
)
