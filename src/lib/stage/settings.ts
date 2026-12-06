import { z } from "zod"

import type { OrgId } from "@/lib/org/types"
import type { StageMapsSettings, StageRecipient } from "@/types/stage"

/**
 * Stage maps settings: who gets the emails, and whether emails go at all.
 * Kept in `org_private/{orgId}.stageMaps`, a server-only document (rules deny
 * every client read and write), never on the public `orgs/{id}` config: the
 * recipient list holds names and email addresses. Read and written only
 * through the Admin SDK by the stage-map tools. Absent or invalid: emails
 * off, no recipients.
 */

type DB = FirebaseFirestore.Firestore

export const ORG_PRIVATE_COLLECTION = "org_private"

export const StageRecipientSchema = z.object({
    name: z.string().min(1),
    email: z.string().email(),
    view: z.enum(["facilities", "sound"]),
})
export const StageMapsSettingsSchema = z.object({
    emailEnabled: z.boolean().default(false),
    recipients: z.array(StageRecipientSchema).default([]),
})

export const STAGE_SETTINGS_DEFAULT: StageMapsSettings = { emailEnabled: false, recipients: [] }

const ref = (db: DB, org: OrgId) => db.collection(ORG_PRIVATE_COLLECTION).doc(org)

function parse(snap: FirebaseFirestore.DocumentSnapshot): StageMapsSettings {
    const raw = snap.exists ? (snap.data() as Record<string, unknown>).stageMaps : undefined
    const parsed = StageMapsSettingsSchema.safeParse(raw ?? {})
    return parsed.success ? parsed.data : { ...STAGE_SETTINGS_DEFAULT, recipients: [] }
}

export async function readStageSettings(db: DB, org: OrgId): Promise<StageMapsSettings> {
    return parse(await ref(db, org).get())
}

/** Read-modify-write in one transaction, so two concurrent calls cannot drop each other's change. */
async function update(db: DB, org: OrgId, change: (current: StageMapsSettings) => StageMapsSettings): Promise<StageMapsSettings> {
    return db.runTransaction(async (tx) => {
        const r = ref(db, org)
        const next = change(parse(await tx.get(r)))
        tx.set(r, { stageMaps: next }, { mergeFields: ["stageMaps"] })
        return next
    })
}

/** Replace the recipient list. Never touches emailEnabled. */
export function writeStageRecipients(db: DB, org: OrgId, recipients: StageRecipient[]): Promise<StageMapsSettings> {
    return update(db, org, (current) => ({ emailEnabled: current.emailEnabled, recipients }))
}

export function writeStageEmailEnabled(db: DB, org: OrgId, enabled: boolean): Promise<StageMapsSettings> {
    return update(db, org, (current) => ({ emailEnabled: enabled, recipients: current.recipients }))
}
