import { createApiHandler } from "@/lib/api-wrapper"
import { checkRateLimit } from "@/lib/rate-limit"
import { setlistIdOf, withStage } from "@/lib/stage/route-helpers"
import { SheetBody, stageSheetWeb } from "@/lib/stage/web-api"

// The printable sheet (PDF): a 10-minute signed link. Any member.
export const POST = createApiHandler(
    async (ctx) => {
        const limited = await checkRateLimit(ctx.req, "api")
        if (limited) return limited
        return withStage(ctx.auth, (db, caller) => stageSheetWeb(db, caller, setlistIdOf(ctx.params), ctx.body!))
    },
    { role: "member", schema: SheetBody },
)

export const maxDuration = 60
