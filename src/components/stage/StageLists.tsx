import type { T } from "@/i18n/core"
import { inputList, monitorList, seatingSummary, validate } from "@/lib/stage/derive"
import type { StagePageView } from "@/lib/stage/view"
import type { StageView } from "@/types/stage"

/**
 * Stage maps — the lists beside the drawing (plan page and public share page):
 * input list and monitor mixes for sound, chair counts for room set-up, notes,
 * and the warnings (they inform, never block). No hooks: the share page renders
 * it on the server with the plan tenant's translator, the plan page in the
 * browser with useT().
 */

const H2 = "text-[12px] font-bold uppercase tracking-[0.08em] text-muted-foreground mt-4 mb-1 first:mt-0"
const TABLE = "w-full text-[13px] tnum border-collapse"
const TH = "text-start text-[11px] font-semibold uppercase tracking-[0.06em] text-muted-foreground py-1 pe-2 border-b border-border"
const TD = "py-1.5 pe-2 border-b border-border align-top"

export function StageLists({
    view,
    which,
    t,
    showWarnings = true,
    unsignedIds,
    deskLine,
}: {
    view: StagePageView
    which: StageView
    t: T
    showWarnings?: boolean
    /** Plan page only: position ids whose person has no app account (cannot control the wedge). */
    unsignedIds?: ReadonlySet<string>
    /** Plan page only: the one-line desk-sync status for the sound view. */
    deskLine?: string
}) {
    const sound = which !== "facilities"
    const facilities = which !== "sound"
    const inputs = inputList(view.room, view.plan)
    const monitors = monitorList(view.room, view.plan)
    const seating = seatingSummary(view.plan)
    const warnings = showWarnings ? validate(view.room, view.plan, { checkPeople: true }) : []
    const notes = view.plan.notes
    return (
        <div data-testid="stage-lists" className="text-foreground">
            {sound && (
                <section data-testid="stage-input-list">
                    <h2 className={H2}>{t("stage.listInputs")}</h2>
                    {inputs.inUse.length ? (
                        <table className={TABLE}>
                            <thead>
                                <tr>
                                    <th className={TH}>{t("stage.colCh")}</th>
                                    <th className={TH}>{t("stage.colSource")}</th>
                                    <th className={TH}>{t("stage.colWho")}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {inputs.inUse.map((r) => (
                                    <tr key={r.inputId}>
                                        <td className={`${TD} w-10 font-semibold`}>{r.channel ?? ""}</td>
                                        <td className={TD}>
                                            {r.source}
                                            {r.mic || r.di ? <span className="text-muted-foreground"> · {[r.mic, r.di ? "DI" : ""].filter(Boolean).join(", ")}</span> : null}
                                            {r.extra ? <span className="text-muted-foreground"> · {t("stage.thisWeek")}</span> : null}
                                        </td>
                                        <td className={TD}>{r.usedBy.map((u) => u.person ?? u.label).join(", ")}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : (
                        <p className="text-[13px] text-muted-foreground">{t("stage.noInputs")}</p>
                    )}
                    {inputs.notInUse.length > 0 && (
                        <p className="mt-1 text-[12px] text-muted-foreground">{t("stage.notInUse", { list: inputs.notInUse.map((r) => (r.channel !== undefined ? `${r.channel} ${r.source}` : r.source)).join(", ") })}</p>
                    )}
                </section>
            )}
            {sound && (
                <section data-testid="stage-monitor-list">
                    <h2 className={H2}>{t("stage.listMonitors")}</h2>
                    {deskLine && (
                        <p data-testid="stage-desk-status" className="mb-1 text-[12px] font-medium text-muted-foreground">
                            {deskLine}
                        </p>
                    )}
                    {monitors.length ? (
                        <table className={TABLE}>
                            <thead>
                                <tr>
                                    <th className={TH}>{t("stage.colMix")}</th>
                                    <th className={TH}>{t("stage.colWedge")}</th>
                                    <th className={TH}>{t("stage.colFor")}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {monitors.map((m) => (
                                    <tr key={m.wedgeItemId}>
                                        <td className={`${TD} w-10 font-semibold`}>{m.bus ?? ""}</td>
                                        <td className={TD}>{m.label}</td>
                                        <td className={TD}>
                                            {m.positions.map((p, i) => (
                                                <span key={p.itemId}>
                                                    {i > 0 ? ", " : ""}
                                                    {p.person ?? p.label}
                                                    {unsignedIds?.has(p.itemId) && (
                                                        <span data-testid={`stage-unsigned-${p.itemId}`} className="ms-1 text-[12px] text-muted-foreground">
                                                            ({t("stage.notSignedIn")})
                                                        </span>
                                                    )}
                                                </span>
                                            ))}
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : (
                        <p className="text-[13px] text-muted-foreground">{t("stage.noWedges")}</p>
                    )}
                </section>
            )}
            {facilities && (
                <section data-testid="stage-seating">
                    <h2 className={H2}>
                        {t("stage.listSeating")} · {t("stage.chairsTotal", { n: seating.total })}
                    </h2>
                    {seating.blocks.length ? (
                        <table className={TABLE}>
                            <thead>
                                <tr>
                                    <th className={TH}>{t("stage.colBlock")}</th>
                                    <th className={TH}>{t("stage.colRows")}</th>
                                    <th className={TH}>{t("stage.colChairs")}</th>
                                </tr>
                            </thead>
                            <tbody>
                                {seating.blocks.map((b) => (
                                    <tr key={b.itemId}>
                                        <td className={TD}>{b.label}</td>
                                        <td className={`${TD} w-14`}>{b.rows}</td>
                                        <td className={`${TD} w-16 font-semibold`}>{b.chairs}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    ) : (
                        <p className="text-[13px] text-muted-foreground">{t("stage.noChairs")}</p>
                    )}
                </section>
            )}
            {(notes.general || (facilities && notes.facilities) || (sound && notes.sound)) && (
                <section data-testid="stage-notes">
                    {notes.general && (
                        <>
                            <h2 className={H2}>{t("stage.listNotes")}</h2>
                            <p className="whitespace-pre-wrap text-[13px]">{notes.general}</p>
                        </>
                    )}
                    {facilities && notes.facilities && (
                        <>
                            <h2 className={H2}>{t("stage.notesFacilities")}</h2>
                            <p className="whitespace-pre-wrap text-[13px]">{notes.facilities}</p>
                        </>
                    )}
                    {sound && notes.sound && (
                        <>
                            <h2 className={H2}>{t("stage.notesSound")}</h2>
                            <p className="whitespace-pre-wrap text-[13px]">{notes.sound}</p>
                        </>
                    )}
                </section>
            )}
            {warnings.length > 0 && (
                <section data-testid="stage-warnings">
                    <h2 className={H2}>{t("stage.listWarnings")}</h2>
                    <ul className="space-y-1 text-[13px] text-warning-line">
                        {warnings.map((w, i) => (
                            <li key={`${w.code}-${w.itemId ?? i}`} data-code={w.code}>
                                {w.message}
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </div>
    )
}
