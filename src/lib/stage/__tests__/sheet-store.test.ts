import { describe, expect, it, vi } from "vitest"

vi.mock("firebase-admin/storage", () => ({ getStorage: () => ({}) }))
vi.mock("@/lib/chart-render/render-client", () => ({ renderViaRoute: vi.fn() }))

import { storeStageSheet, stageSheetPrefix, type SheetBucket } from "../sheet"

function makeBucket(existing: string[], failDelete: string[] = []) {
    const deleted: string[] = []
    const saved: string[] = []
    const bucket: SheetBucket = {
        file: (path) => ({
            save: async () => {
                saved.push(path)
            },
            getSignedUrl: async () => ["https://signed.example/x"],
        }),
        getFiles: async ({ prefix }) => [
            existing
                .filter((n) => n.startsWith(prefix))
                .map((name) => ({
                    name,
                    delete: async () => {
                        if (failDelete.includes(name)) throw new Error("boom")
                        deleted.push(name)
                    },
                })),
        ],
    }
    return { bucket, deleted, saved }
}

describe("storeStageSheet clean-up", () => {
    const old = `${stageSheetPrefix("crc", "plan1")}1-aaaa.pdf`
    const otherPlan = `${stageSheetPrefix("crc", "plan2")}1-bbbb.pdf`
    const otherOrg = `${stageSheetPrefix("bl", "plan1")}1-cccc.pdf`
    const lookalike = `${stageSheetPrefix("crc", "plan10")}1-dddd.pdf`

    it("deletes the plan's old sheets and only those", async () => {
        const { bucket, deleted, saved } = makeBucket([old, otherPlan, otherOrg, lookalike])
        const out = await storeStageSheet("crc" as never, "plan1", Buffer.from("pdf"), {}, bucket)
        expect(deleted).toEqual([old])
        expect(saved).toHaveLength(1)
        expect(saved[0].startsWith("stage-sheets/crc/plan1/")).toBe(true)
        expect(out.storagePath).toBe(saved[0])
    })

    it("keeps a sheet whose download link is still good", async () => {
        const fresh = `${stageSheetPrefix("crc", "plan1")}${Date.now() - 60_000}-eeee.pdf`
        const { bucket, deleted } = makeBucket([old, fresh])
        await storeStageSheet("crc" as never, "plan1", Buffer.from("pdf"), {}, bucket)
        expect(deleted).toEqual([old])
    })

    it("still stores the new sheet when a delete or the listing fails", async () => {
        const failing = makeBucket([old], [old])
        await expect(storeStageSheet("crc" as never, "plan1", Buffer.from("pdf"), {}, failing.bucket)).resolves.toMatchObject({ downloadUrl: expect.any(String) })
        const noList = makeBucket([])
        noList.bucket.getFiles = async () => {
            throw new Error("list failed")
        }
        await expect(storeStageSheet("crc" as never, "plan1", Buffer.from("pdf"), {}, noList.bucket)).resolves.toBeDefined()
        expect(noList.saved).toHaveLength(1)
    })
})
