import { createApiHandler } from "@/lib/api-wrapper"
import { setlistIdOf, withStage } from "@/lib/stage/route-helpers"
import { EditPlanBody, editStagePlanWeb } from "@/lib/stage/web-api"

// Edit the week's plan with the edit_stage_plan ops: store.editPlan with expectedRev.
export const POST = createApiHandler(
    async (ctx) => withStage(ctx.auth, (db, caller) => editStagePlanWeb(db, caller, setlistIdOf(ctx.params), ctx.body!)),
    { role: "member", schema: EditPlanBody },
)
