"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Sheet, SheetContent, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { useT } from "@/i18n/client"
import type { PlanOp } from "@/lib/stage/ops"
import type { StagePageView } from "@/lib/stage/view"
import type { StageItem } from "@/types/stage"

/**
 * Stage maps — the small property sheet for one item (tap in edit mode, or
 * the item list). Saves as edit_stage_plan ops: update_item for the item's own
 * fields, set_person for who stands at a position.
 */

export const KIND_KEY: Record<StageItem["kind"], string> = {
    position: "stage.kindPosition",
    wedge: "stage.kindWedge",
    seating: "stage.kindSeating",
    furniture: "stage.kindFurniture",
    gear: "stage.kindGear",
    power: "stage.kindPower",
    cable: "stage.kindCable",
    label: "stage.kindLabel",
}

const FIELD = "block text-[12px] font-semibold text-muted-foreground mb-1"

function itemName(item: StageItem, view: StagePageView): string {
    switch (item.kind) {
        case "position":
            return view.plan.people[item.id]?.name || item.role
        case "label":
            return item.text
        case "wedge":
            return view.room.patch.outputs.find((o) => o.id === item.outputId)?.label ?? item.id
        case "seating":
            return item.label || item.id
        default:
            return item.label || item.id
    }
}

export function itemDisplayName(item: StageItem, view: StagePageView): string {
    return itemName(item, view)
}

export function opsForItemForm(item: StageItem, view: StagePageView, form: Record<string, string>): PlanOp[] | null {
    const ops: PlanOp[] = []
    const patch: Record<string, unknown> = {}
    const text = (k: string) => (form[k] ?? "").trim()
    switch (item.kind) {
        case "position": {
            if (!text("role")) return null
            if (text("role") !== item.role) patch.role = text("role")
            if (text("notes") !== (item.notes ?? "")) patch.notes = text("notes") || null
            const before = view.plan.people[item.id]?.name ?? ""
            if (text("person") !== before) ops.push({ op: "set_person", itemId: item.id, person: text("person") ? { name: text("person") } : null })
            break
        }
        case "wedge":
            if (text("outputId") && text("outputId") !== item.outputId) patch.outputId = text("outputId")
            break
        case "seating": {
            const rows = Number(text("rows"))
            const chairs = text("chairs")
                .split(/[,\s]+/)
                .filter(Boolean)
                .map(Number)
            if (!Number.isInteger(rows) || rows < 1 || rows > 200 || !chairs.length || chairs.some((n) => !Number.isInteger(n) || n < 0 || n > 400)) return null
            if (text("label") !== (item.label ?? "")) patch.label = text("label") || null
            if (rows !== item.rows) patch.rows = rows
            if (chairs.join(",") !== item.chairs.join(",")) patch.chairs = chairs
            break
        }
        case "label":
            if (!text("text")) return null
            if (text("text") !== item.text) patch.text = text("text")
            break
        case "furniture":
        case "gear":
            if (!text("label")) return null
            if (text("label") !== item.label) patch.label = text("label")
            break
        case "power":
        case "cable":
            if (text("label") !== (item.label ?? "")) patch.label = text("label") || null
            break
    }
    if (Object.keys(patch).length) ops.unshift({ op: "update_item", itemId: item.id, patch })
    return ops
}

function initialForm(item: StageItem, view: StagePageView): Record<string, string> {
    switch (item.kind) {
        case "position":
            return { role: item.role, person: view.plan.people[item.id]?.name ?? "", notes: item.notes ?? "" }
        case "wedge":
            return { outputId: item.outputId }
        case "seating":
            return { label: item.label ?? "", rows: String(item.rows), chairs: item.chairs.join(", ") }
        case "label":
            return { text: item.text }
        default:
            return { label: item.label ?? "" }
    }
}

export function ItemSheet({ item, view, busy, onClose, onSave }: { item: StageItem | null; view: StagePageView; busy: boolean; onClose: () => void; onSave: (ops: PlanOp[]) => void }) {
    const t = useT()
    return (
        <Sheet open={!!item} onOpenChange={(open) => !open && onClose()}>
            <SheetContent side="right" className="w-full max-w-sm" data-testid="stage-item-sheet">
                {item && <ItemForm key={item.id} item={item} view={view} busy={busy} onSave={onSave} t={t} onClose={onClose} />}
            </SheetContent>
        </Sheet>
    )
}

function ItemForm({ item, view, busy, onSave, onClose, t }: { item: StageItem; view: StagePageView; busy: boolean; onSave: (ops: PlanOp[]) => void; onClose: () => void; t: ReturnType<typeof useT> }) {
    const [form, setForm] = useState<Record<string, string>>(() => initialForm(item, view))
    const [invalid, setInvalid] = useState(false)
    const field = (key: string, labelKey: string, opts: { inputMode?: "numeric" | "text"; hint?: string } = {}) => (
        <div className="mb-3">
            <label className={FIELD} htmlFor={`stage-f-${key}`}>
                {t(labelKey)}
            </label>
            <Input
                id={`stage-f-${key}`}
                data-testid={`stage-field-${key}`}
                value={form[key] ?? ""}
                inputMode={opts.inputMode}
                onChange={(e) => setForm({ ...form, [key]: e.target.value })}
            />
            {opts.hint && <p className="mt-1 text-[12px] text-muted-foreground">{opts.hint}</p>}
        </div>
    )
    const submit = (e: React.FormEvent) => {
        e.preventDefault()
        const ops = opsForItemForm(item, view, form)
        if (!ops) {
            setInvalid(true)
            return
        }
        if (!ops.length) {
            onClose()
            return
        }
        onSave(ops)
    }
    return (
        <form onSubmit={submit} className="flex h-full flex-col gap-2 p-4">
            <SheetHeader>
                <SheetTitle className="text-base font-extrabold">{t("stage.sheetTitle", { name: itemName(item, view) })}</SheetTitle>
                <p className="text-[12px] text-muted-foreground">{t(KIND_KEY[item.kind])}</p>
            </SheetHeader>
            <div className="mt-2">
                {item.kind === "position" && (
                    <>
                        {field("person", "stage.fieldPerson")}
                        {field("role", "stage.fieldRole")}
                        {field("notes", "stage.fieldNotes")}
                    </>
                )}
                {item.kind === "wedge" && (
                    <div className="mb-3">
                        <label className={FIELD} htmlFor="stage-f-outputId">
                            {t("stage.fieldMix")}
                        </label>
                        <select
                            id="stage-f-outputId"
                            data-testid="stage-field-outputId"
                            className="h-11 w-full rounded-lg border border-input bg-card px-3 text-[15px]"
                            value={form.outputId}
                            onChange={(e) => setForm({ ...form, outputId: e.target.value })}
                        >
                            {!view.room.patch.outputs.some((o) => o.id === form.outputId) && <option value={form.outputId}>{t("stage.mixUnknown")}</option>}
                            {view.room.patch.outputs.map((o) => (
                                <option key={o.id} value={o.id}>
                                    {o.bus !== undefined ? `${o.bus} · ${o.label}` : o.label}
                                </option>
                            ))}
                        </select>
                    </div>
                )}
                {item.kind === "seating" && (
                    <>
                        {field("label", "stage.fieldLabel")}
                        {field("rows", "stage.fieldRows", { inputMode: "numeric" })}
                        {field("chairs", "stage.fieldChairs", { hint: t("stage.fieldChairsHint") })}
                    </>
                )}
                {item.kind === "label" && field("text", "stage.fieldLabel")}
                {(item.kind === "furniture" || item.kind === "gear" || item.kind === "power" || item.kind === "cable") && field("label", "stage.fieldLabel")}
                {invalid && (
                    <p role="alert" className="text-[13px] text-warning-line">
                        {t("stage.fieldInvalid")}
                    </p>
                )}
            </div>
            <SheetFooter className="mt-auto gap-2">
                <Button type="button" variant="outline" onClick={onClose}>
                    {t("stage.cancel")}
                </Button>
                <Button type="submit" disabled={busy} data-testid="stage-item-save">
                    {t("stage.save")}
                </Button>
            </SheetFooter>
        </form>
    )
}
