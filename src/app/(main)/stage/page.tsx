import { notFound, redirect } from "next/navigation"
import { getT } from "@/i18n/server"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { getServerUser } from "@/lib/server-auth"
import { renderStageSvg } from "@/lib/stage/render"
import { listLayouts, listRooms } from "@/lib/stage/store"
import { seatingSummary } from "@/lib/stage/derive"

export const dynamic = "force-dynamic"

/**
 * Stage maps — the tenant's rooms and their saved layouts, each with a small
 * drawing. Read only: rooms and layouts are authored in Claude (MCP).
 * The drawings are the shared renderer's SVG (every text in it is escaped).
 */
export default async function StageRoomsPage() {
    const user = await getServerUser()
    if (!user) redirect("/login")
    if (!user.isMember) notFound()
    initAdmin()
    const db = getFirestore()
    const [rooms, layouts, t] = await Promise.all([listRooms(db, user.orgId), listLayouts(db, user.orgId), getT(user.orgId)])

    return (
        <div className="mx-auto w-full max-w-[1400px] px-4 py-3" data-testid="stage-rooms-page">
            <header className="mb-3">
                <h1 className="text-base font-extrabold leading-tight">{t("stage.roomsTitle")}</h1>
                <p className="tnum text-[12px] font-medium text-muted-foreground">{t("stage.roomsMeta", { rooms: rooms.length, layouts: layouts.length })}</p>
            </header>
            {rooms.length === 0 ? (
                <p className="rounded-[10px] border border-border bg-card p-4 text-[13px] text-muted-foreground" data-testid="stage-rooms-empty">
                    {t("stage.roomsEmpty")}
                </p>
            ) : (
                rooms.map((room) => {
                    const own = layouts.filter((l) => l.roomId === room.id)
                    return (
                        <section key={room.id} className="mb-5" data-testid={`stage-room-${room.id}`}>
                            <h2 className="mb-2 border-b-2 border-rule pb-1 text-[12px] font-extrabold uppercase tracking-[0.1em]">
                                {room.name}
                                {room.venue ? <span className="ms-2 font-semibold normal-case tracking-normal text-muted-foreground">{room.venue}</span> : null}
                            </h2>
                            {own.length === 0 ? (
                                <p className="text-[13px] text-muted-foreground">{t("stage.layoutsNone")}</p>
                            ) : (
                                <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                                    {own.map((l) => {
                                        const chairs = seatingSummary(l).total
                                        return (
                                            <li key={l.id} className="overflow-hidden rounded-[10px] border border-border bg-card" data-testid={`stage-layout-${l.id}`}>
                                                <div
                                                    className="bg-white [&_svg]:block [&_svg]:h-auto [&_svg]:w-full"
                                                    aria-hidden="true"
                                                    dangerouslySetInnerHTML={{ __html: renderStageSvg(room, l, { view: "full", meta: { layoutName: l.name } }) }}
                                                />
                                                <div className="px-3 py-2">
                                                    <p className="text-[14px] font-bold">{l.name}</p>
                                                    <p className="tnum text-[12px] text-muted-foreground">
                                                        {[t("stage.chairsTotal", { n: chairs }), ...(l.serviceTypes ?? [])].join(" · ")}
                                                    </p>
                                                </div>
                                            </li>
                                        )
                                    })}
                                </ul>
                            )}
                        </section>
                    )
                })
            )}
        </div>
    )
}
