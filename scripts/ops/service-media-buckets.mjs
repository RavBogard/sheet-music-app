#!/usr/bin/env node
/**
 * service-media-buckets.mjs — the two Cloud Storage buckets service recording
 * uploads into (slice A1).
 *
 *   private  stems, masters and every unreleased file. Uniform bucket-level
 *            access, public access prevention ENFORCED. Lifecycle: objects
 *            stored COLDLINE (stems and masters are written COLDLINE by
 *            /api/recorder/upload-session) move to ARCHIVE at 365 days.
 *   public   released public media. Uniform access, public read by object
 *            name (allUsers legacyObjectReader: no listing), CORS for GET / HEAD / Range from the app hosts.
 *
 * DRY RUN BY DEFAULT. It only CREATES a bucket that does not exist; for one
 * that exists it prints how it differs from the plan and changes nothing.
 *
 *     node scripts/ops/service-media-buckets.mjs --private <name> --public <name>
 *     node scripts/ops/service-media-buckets.mjs --private <name> --public <name> --apply
 *
 * Options: --location <loc> (default US-CENTRAL1).
 * Credentials come from `.env.local` (FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY,
 * the firebase-adminsdk service account), as in scripts/set-storage-cors.mjs.
 * Afterwards set SERVICE_MEDIA_PRIVATE_BUCKET and SERVICE_MEDIA_PUBLIC_BUCKET
 * on Vercel to the two names.
 */

import { readFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_ENV_FILE = resolve(__dirname, "..", "..", ".env.local")

export const EXIT_CODES = Object.freeze({ OK: 0, USAGE: 1, MISSING_ENV: 2, FAILED: 4 })

/** The app hosts that may read public media from a browser. */
export const APP_ORIGINS = Object.freeze([
    "https://centralreform.live",
    "https://www.centralreform.live",
    "https://brotherslazaroff.live",
    "https://www.brotherslazaroff.live",
])

/**
 * Read one object by its name, nothing else: roles/storage.objectViewer would
 * also let anyone LIST the bucket's object names.
 */
export const PUBLIC_READ_ROLE = "roles/storage.legacyObjectReader"

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/

/** Parses argv; returns { error } on bad usage. */
export function parseArgs(argv) {
    const get = (flag) => {
        const i = argv.indexOf(flag)
        return i >= 0 ? argv[i + 1] : undefined
    }
    const privateName = get("--private")
    const publicName = get("--public")
    const location = (get("--location") ?? "US-CENTRAL1").toUpperCase()
    if (!privateName || !publicName) return { error: "Both --private <name> and --public <name> are required." }
    for (const n of [privateName, publicName]) {
        if (!BUCKET_NAME_RE.test(n)) return { error: `Not a valid bucket name: ${n}` }
    }
    if (privateName === publicName) return { error: "The private and public buckets must differ." }
    return { privateName, publicName, location, apply: argv.includes("--apply") }
}

/** What each bucket should look like. Pure. */
export function planBuckets({ privateName, publicName, location }) {
    return [
        {
            role: "private",
            name: privateName,
            create: {
                location,
                storageClass: "STANDARD",
                iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "enforced" },
                lifecycle: {
                    rule: [
                        {
                            action: { type: "SetStorageClass", storageClass: "ARCHIVE" },
                            condition: { age: 365, matchesStorageClass: ["COLDLINE"] },
                        },
                    ],
                },
            },
            publicRead: false,
        },
        {
            role: "public",
            name: publicName,
            create: {
                location,
                storageClass: "STANDARD",
                iamConfiguration: { uniformBucketLevelAccess: { enabled: true }, publicAccessPrevention: "inherited" },
                cors: [
                    {
                        origin: [...APP_ORIGINS],
                        method: ["GET", "HEAD"],
                        responseHeader: ["Content-Type", "Content-Length", "Content-Range", "Accept-Ranges", "Range", "ETag"],
                        maxAgeSeconds: 3600,
                    },
                ],
            },
            publicRead: true,
            publicReadRole: PUBLIC_READ_ROLE,
        },
    ]
}

/** Human-readable differences between a bucket's metadata and its plan. Pure. */
export function describeDrift(current, plan) {
    const out = []
    const want = plan.create
    const ubla = current?.iamConfiguration?.uniformBucketLevelAccess?.enabled === true
    if (!ubla) out.push("uniform bucket-level access is off")
    const pap = current?.iamConfiguration?.publicAccessPrevention ?? "inherited"
    if (pap !== want.iamConfiguration.publicAccessPrevention) {
        out.push(`public access prevention is ${pap}, plan says ${want.iamConfiguration.publicAccessPrevention}`)
    }
    if (want.lifecycle) {
        const rules = current?.lifecycle?.rule ?? []
        const has = rules.some(
            (r) =>
                r?.action?.type === "SetStorageClass" &&
                r?.action?.storageClass === "ARCHIVE" &&
                Number(r?.condition?.age) === 365 &&
                (r?.condition?.matchesStorageClass ?? []).includes("COLDLINE"),
        )
        if (!has) out.push("no lifecycle rule COLDLINE -> ARCHIVE at 365 days")
    }
    if (want.cors) {
        const cors = current?.cors ?? []
        const covers = cors.some(
            (c) =>
                ["GET", "HEAD"].every((m) => (c?.method ?? []).includes(m)) &&
                APP_ORIGINS.every((o) => (c?.origin ?? []).includes(o) || (c?.origin ?? []).includes("*")),
        )
        if (!covers) out.push("CORS does not allow GET/HEAD from every app host")
    }
    return out
}

function parseEnvText(text) {
    const out = Object.create(null)
    for (const raw of String(text).split(/\r?\n/)) {
        const line = raw.trim()
        if (!line || line.startsWith("#")) continue
        const eq = line.indexOf("=")
        if (eq < 0) continue
        let val = line.slice(eq + 1).trim()
        if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) val = val.slice(1, -1)
        out[line.slice(0, eq).trim()] = val
    }
    return out
}

async function loadCredentials(envPath) {
    let env = {}
    try {
        env = parseEnvText(await readFile(envPath, "utf8"))
    } catch {
        // fall back to the process environment
    }
    const clientEmail = env.FIREBASE_CLIENT_EMAIL || process.env.FIREBASE_CLIENT_EMAIL
    const rawKey = env.FIREBASE_PRIVATE_KEY || process.env.FIREBASE_PRIVATE_KEY
    if (!clientEmail || !rawKey) return null
    return {
        clientEmail,
        privateKey: rawKey.replace(/\\n/g, "\n"),
        projectId: env.FIREBASE_PROJECT_ID || env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "crcmusiccharts",
    }
}

export async function main(argv = []) {
    const args = parseArgs(argv)
    if (args.error) {
        process.stderr.write(`${args.error}\n`)
        return EXIT_CODES.USAGE
    }
    const plans = planBuckets(args)
    process.stdout.write(`${args.apply ? "APPLY" : "DRY RUN"} — location ${args.location}\n`)

    const creds = await loadCredentials(DEFAULT_ENV_FILE)
    if (!creds) {
        process.stderr.write("Missing FIREBASE_CLIENT_EMAIL / FIREBASE_PRIVATE_KEY (.env.local or environment).\n")
        for (const p of plans) process.stdout.write(`\nwould ensure ${p.role} bucket gs://${p.name}:\n${JSON.stringify(p.create, null, 2)}\n`)
        return EXIT_CODES.MISSING_ENV
    }

    const { cert, getApps, initializeApp } = await import("firebase-admin/app")
    const { getStorage } = await import("firebase-admin/storage")
    const app =
        getApps().find((a) => a.name === "service-media-buckets") ??
        initializeApp({ credential: cert(creds), projectId: creds.projectId }, "service-media-buckets")
    const storage = getStorage(app)

    let failed = false
    for (const p of plans) {
        const bucket = storage.bucket(p.name)
        let exists
        try {
            ;[exists] = await bucket.exists()
        } catch (err) {
            process.stderr.write(`gs://${p.name}: could not check (${err?.message ?? String(err)})\n`)
            failed = true
            continue
        }
        if (exists) {
            const [meta] = await bucket.getMetadata()
            const drift = describeDrift(meta, p)
            process.stdout.write(`\ngs://${p.name} (${p.role}) exists; left unchanged.${drift.length ? "\n  differs from plan:\n  - " + drift.join("\n  - ") : " Matches the plan."}\n`)
            continue
        }
        process.stdout.write(`\ngs://${p.name} (${p.role}) is absent; would create:\n${JSON.stringify(p.create, null, 2)}\n`)
        if (p.publicRead) process.stdout.write(`  and grant allUsers ${PUBLIC_READ_ROLE} (read an object by name; no listing)\n`)
        if (!args.apply) continue
        try {
            await bucket.create(p.create)
            if (p.publicRead) {
                const [policy] = await bucket.iam.getPolicy({ requestedPolicyVersion: 3 })
                policy.bindings = [...(policy.bindings ?? []), { role: p.publicReadRole, members: ["allUsers"] }]
                await bucket.iam.setPolicy(policy)
            }
            process.stdout.write(`  CREATED gs://${p.name}\n`)
        } catch (err) {
            process.stderr.write(`  create gs://${p.name} failed: ${err?.message ?? String(err)}\n`)
            failed = true
        }
    }
    if (!args.apply) process.stdout.write("\nDRY RUN — nothing written. Re-run with --apply to create the absent buckets.\n")
    return failed ? EXIT_CODES.FAILED : EXIT_CODES.OK
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main(process.argv.slice(2))
        .then((code) => {
            process.exitCode = code
        })
        .catch((err) => {
            process.stderr.write(`Unexpected error: ${err?.stack ?? String(err)}\n`)
            process.exitCode = EXIT_CODES.FAILED
        })
}
