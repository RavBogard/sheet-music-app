import type { Metadata } from "next"
import { notFound } from "next/navigation"
import { StageLists } from "@/components/stage/StageLists"
import { getT } from "@/i18n/server"
import { eventWord } from "@/lib/org/vocab"
import { getFirestore, initAdmin } from "@/lib/firebase-admin"
import { loadSharedStage } from "@/lib/stage/page-data"
import { renderStageSvg } from "@/lib/stage/render"
import type { StageView } from "@/types/stage"
import { PrintButton } from "./PrintButton"

export const dynamic = "force-dynamic"

export const metadata: Metadata = {
    robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
    referrer: "no-referrer",
}

const VIEWS: Array<{ view: StageView; key: string }> = [
    { view: "full", key: "stage.viewFull" },
    { view: "facilities", key: "stage.viewFacilities" },
    { view: "sound", key: "stage.viewSound" },
]

/**
 * Stage maps — the public share page (no sign-in; the link is the key). Looked
 * up by share id through the Admin SDK only, in the plan's own tenant (never
 * the host's). It shows the plan's content and nothing else: the drawing in
 * three views, the lists, and the room, layout, service, revision and "as
 * of". Unknown id: a plain 404. The drawings are the shared renderer's SVG,
 * every text in which is escaped.
 */
export default async function SharedStagePage({ params }: { params: Promise<{ shareId: string }> }) {
    const { shareId } = await params
    initAdmin()
    const shared = await loadSharedStage(getFirestore(), shareId)
    if (!shared) notFound()
    const t = await getT(shared.orgId)
    const v = shared.view
    const meta = { layoutName: v.plan.layoutName, serviceDate: v.setlist.serviceDate, eventWord: eventWord(shared.orgId), revision: v.plan.revision, status: v.plan.status, asOf: v.asOf }
    const line = [
        v.room.name,
        v.plan.layoutName,
        v.setlist.serviceDate ? t("stage.metaService", { date: v.setlist.serviceDate }) : "",
        t("stage.metaRevision", { n: v.plan.revision }),
        v.plan.status === "final" ? t("stage.statusFinal") : t("stage.statusDraft"),
        v.asOf ? t("stage.metaAsOf", { time: v.asOf }) : "",
    ]
        .filter(Boolean)
        .join(" · ")

    return (
        <main className="mx-auto w-full max-w-[1400px] bg-background px-4 py-4 text-foreground print:max-w-none print:p-0" data-testid="stage-shared-page">
            <style>{`@media print{@page{size:landscape;margin:0.35in}.stage-print-page{break-after:page;page-break-after:always}.stage-print-page:last-child{break-after:auto;page-break-after:auto}}`}</style>
            <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0">
                    <h1 className="text-base font-extrabold leading-tight">{v.setlist.name || t("stage.sharedTitle")}</h1>
                    <p className="tnum text-[12px] font-medium text-muted-foreground" data-testid="stage-meta">
                        {line}
                    </p>
                </div>
                <PrintButton label={t("stage.print")} />
            </header>
            {VIEWS.map(({ view, key }) => (
                <section key={view} className="stage-print-page mb-6" data-testid={`stage-shared-${view}`}>
                    <h2 className="mb-2 text-[12px] font-bold uppercase tracking-[0.08em] text-muted-foreground">{t(key)}</h2>
                    <div
                        className="overflow-hidden rounded-[10px] border border-border bg-white [&_svg]:block [&_svg]:h-auto [&_svg]:w-full"
                        role="img"
                        aria-label={t(key)}
                        dangerouslySetInnerHTML={{ __html: renderStageSvg(v.room, v.plan, { view, meta }) }}
                    />
                </section>
            ))}
            <section className="stage-print-page">
                <StageLists view={v} which="full" t={t} showWarnings={false} />
            </section>
        </main>
    )
}
