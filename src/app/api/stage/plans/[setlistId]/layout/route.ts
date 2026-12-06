import { createApiHandler } from "@/lib/api-wrapper"
import { setlistIdOf, withStage } from "@/lib/stage/route-helpers"
import { ChooseLayoutBody, chooseStageLayout } from "@/lib/stage/web-api"

// Make (or remake) the setlist's plan from a layout: store.setPlan, as set_stage_plan.
export const POST = createApiHandler(
    async (ctx) => withStage(ctx.auth, (db, caller) => chooseStageLayout(db, caller, setlistIdOf(ctx.params), ctx.body!)),
    { role: "member", schema: ChooseLayoutBody },
)
