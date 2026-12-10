import { afterEach, describe, expect, it } from "vitest"

import { GET } from "@/app/media/[file]/route"
import { publicMediaUrl } from "@/lib/service-recordings/media"

const ID = "crc-2026-12-04-3fa9c1d2e4b5"
const call = (file: string) => GET(new Request("https://x.test/media/" + file), { params: Promise.resolve({ file }) })

afterEach(() => {
    delete process.env.SERVICE_MEDIA_PUBLIC_BUCKET
})

describe("/media/<id>.<ext>", () => {
    it("404 when the bucket env var is unset", async () => {
        delete process.env.SERVICE_MEDIA_PUBLIC_BUCKET
        expect((await call(`${ID}.mp3`)).status).toBe(404)
    })

    it("redirects to the fixed host with only the bucket and the validated name", async () => {
        process.env.SERVICE_MEDIA_PUBLIC_BUCKET = "gs://crc-public-media"
        const res = await call(`${ID}.mp3`)
        expect(res.status).toBe(302)
        expect(res.headers.get("location")).toBe(`https://storage.googleapis.com/crc-public-media/${ID}.mp3`)
    })

    it("404 for names that fail validation, including open-redirect and traversal tries", async () => {
        process.env.SERVICE_MEDIA_PUBLIC_BUCKET = "crc-public-media"
        for (const bad of [
            "x.mp3",
            `${ID}.exe`,
            `${ID}`,
            `${ID}.`,
            `../${ID}.mp3`,
            `${ID}/..%2f.mp3`,
            `//evil.example/${ID}.mp3`,
            `https://evil.example/${ID}.mp3`,
            `${ID}.mp3?x=1`,
            `${ID.toUpperCase()}.mp3`,
            `${ID}.mp3\n`,
        ]) {
            expect((await call(bad)).status, bad).toBe(404)
        }
    })

    it("a malformed bucket name never builds a URL", () => {
        for (const b of ["", "evil.com/x", "a b", "-x", "x..y", "http://evil", "UPPER", "a", "bucket#frag", "u@evil.com"]) {
            expect(publicMediaUrl(b, `${ID}.mp3`), b).toBeNull()
        }
        expect(publicMediaUrl("ok-bucket", `${ID}.mp3`)).toBe(`https://storage.googleapis.com/ok-bucket/${ID}.mp3`)
    })
})
