// @vitest-environment node
import { describe, expect, it, vi } from "vitest"

vi.mock("@/lib/org/org-exists", () => ({ primeTenantConfig: vi.fn(async () => undefined) }))
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } }))
// Never the real provider: a test that forgot its mailer must not reach Resend.
vi.mock("resend", () => ({ Resend: vi.fn(() => ({ emails: { send: vi.fn(() => { throw new Error("real Resend called in a test") }) } })) }))

import { composeStageEmails, sendStageEmails, type Mailer, type MailMessage } from "@/lib/stage/email"
import type { StageMapsSettings, StagePlan, StageRecipient } from "@/types/stage"

const recipients: StageRecipient[] = [
    { name: "Pat", email: "pat@example.com", view: "facilities" },
    { name: "Sam", email: "sam@example.com", view: "sound" },
]
const plan = { id: "plan__sl", setlistId: "sl", revision: 2, shareId: "x".repeat(24) } as StagePlan
const emails = composeStageEmails(recipients, {
    setlistName: "Shabbat morning",
    serviceDate: "Dec 12, 2026",
    revision: 2,
    changes: { facilities: ["Left block: 30 → 32 chairs"], sound: ["Mix 2 moved"] },
})

function args(settings: StageMapsSettings) {
    return { orgId: "crc", plan, emails, replyToUid: "u-leader", settings, shareUrl: "https://centralreform.live/stage/s/xxxxxxxxxxxxxxxxxxxxxxxx", setlistName: "Shabbat morning", serviceDate: "Dec 12, 2026" }
}

function recordingMailer(fail?: string) {
    const sent: MailMessage[] = []
    const mailer: Mailer = vi.fn(async (m: MailMessage) => {
        sent.push(m)
        return m.to === fail ? { ok: false as const, reason: "bounced" } : { ok: true as const, id: "id" }
    })
    return { mailer, sent }
}

describe("sendStageEmails", () => {
    it("with emails off sends nothing, whatever the recipients", async () => {
        const { mailer } = recordingMailer()
        const renderPdf = vi.fn(async () => Buffer.from("%PDF"))
        const out = await sendStageEmails(args({ emailEnabled: false, recipients }), { mailer, renderPdf, lookupEmail: async () => "leader@example.com" })
        expect(out.sent).toEqual([])
        expect(mailer).not.toHaveBeenCalled()
        expect(renderPdf).not.toHaveBeenCalled()
    })

    it("with emails on sends each recipient their own view, Reply-To the finalizer, the change list first and the sheet attached", async () => {
        const { mailer, sent } = recordingMailer()
        const renderPdf = vi.fn(async (v: "facilities" | "sound") => Buffer.from(`%PDF ${v}`))
        const out = await sendStageEmails(args({ emailEnabled: true, recipients }), { mailer, renderPdf, lookupEmail: async (uid) => (uid === "u-leader" ? "leader@example.com" : null) })
        expect(out.sent.map((e) => e.to.email)).toEqual(["pat@example.com", "sam@example.com"])
        expect(sent).toHaveLength(2)
        const pat = sent.find((m) => m.to === "pat@example.com")!
        const sam = sent.find((m) => m.to === "sam@example.com")!
        for (const m of sent) {
            expect(m.replyTo).toBe("leader@example.com")
            expect(m.subject).toContain("Shabbat morning")
            expect(m.subject).toContain("Dec 12, 2026")
            expect(m.subject).toContain("revision 2")
            expect(m.html).toContain("/stage/s/")
        }
        // Each reader gets their own view's changes, ahead of the rest of the body, and their own sheet.
        expect(pat.html.indexOf("32 chairs")).toBeLessThan(pat.html.indexOf("/stage/s/"))
        expect(pat.html).not.toContain("Mix 2 moved")
        expect(sam.html).toContain("Mix 2 moved")
        expect(pat.attachments?.[0].content.toString()).toBe("%PDF facilities")
        expect(sam.attachments?.[0].content.toString()).toBe("%PDF sound")
        expect(renderPdf).toHaveBeenCalledTimes(2)
    })

    it("one failed address does not stop the others; a sheet that fails to render is left out", async () => {
        const { mailer, sent } = recordingMailer("pat@example.com")
        const out = await sendStageEmails(args({ emailEnabled: true, recipients }), { mailer, renderPdf: async () => null })
        expect(out.sent.map((e) => e.to.email)).toEqual(["sam@example.com"])
        expect(out.failed?.map((f) => f.email.to.email)).toEqual(["pat@example.com"])
        expect(sent.every((m) => !m.attachments && !m.replyTo)).toBe(true)
    })

    it("with no mail provider configured nothing is sent and every email is reported failed", async () => {
        const out = await sendStageEmails(args({ emailEnabled: true, recipients }), { mailer: null })
        expect(out.sent).toEqual([])
        expect(out.failed).toHaveLength(2)
    })
})
