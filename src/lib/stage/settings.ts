import { StageMapsSchema } from "@/lib/org/config-schema"
import type { OrgId } from "@/lib/org/types"
import type { StageMapsSettings, StageRecipient } from "@/types/stage"

/**
 * Stage maps settings (`orgs/{id}.stageMaps`): who gets the emails, and whether
 * emails go at all. Database-owned: read straight from the org document so the
 * value the admin tools wrote is the value used, whatever ORG_CONFIG_SOURCE
 * says; the seed script never overwrites it. Absent or invalid: emails off, no
 * recipients.
 */

type DB = FirebaseFirestore.Firestore

export const STAGE_SETTINGS_DEFAULT: StageMapsSettings = { emailEnabled: false, recipients: [] }

export async function readStageSettings(db: DB, org: OrgId): Promise<StageMapsSettings> {
    const snap = await db.collection("orgs").doc(org).get()
    const raw = snap.exists ? (snap.data() as Record<string, unknown>).stageMaps : undefined
    const parsed = StageMapsSchema.safeParse(raw ?? {})
    return parsed.success ? parsed.data : { ...STAGE_SETTINGS_DEFAULT }
}

/** Replace the recipient list. Never touches emailEnabled. */
export async function writeStageRecipients(db: DB, org: OrgId, recipients: StageRecipient[]): Promise<StageMapsSettings> {
    const current = await readStageSettings(db, org)
    const next: StageMapsSettings = { emailEnabled: current.emailEnabled, recipients }
    await db.collection("orgs").doc(org).set({ stageMaps: next }, { mergeFields: ["stageMaps"] })
    return next
}

export async function writeStageEmailEnabled(db: DB, org: OrgId, enabled: boolean): Promise<StageMapsSettings> {
    const current = await readStageSettings(db, org)
    const next: StageMapsSettings = { emailEnabled: enabled, recipients: current.recipients }
    await db.collection("orgs").doc(org).set({ stageMaps: next }, { mergeFields: ["stageMaps"] })
    return next
}
