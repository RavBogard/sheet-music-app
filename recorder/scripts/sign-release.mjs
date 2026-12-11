#!/usr/bin/env node
// Release signing for the recorder agent. Run by the owner on their own computer,
// never on the box, in CI or in Vercel. Node's built-in crypto only.
//
//   node scripts/sign-release.mjs gen-release-key --out <private-key-file>
//       Makes an Ed25519 key pair. Writes the PRIVATE key (PKCS#8 PEM) to the file
//       given, which must not exist yet and must be outside this repository, and
//       prints the PUBLIC key (base64, raw 32 bytes) to paste into
//       src/release-keys.ts. Keep the private key file offline.
//
//   node scripts/sign-release.mjs sign --agent <recorder-agent-X.Y.Z.cjs> [--key <private-key-file>] [--out <dir>]
//       Writes release-manifest.json (product, version, the agent's SHA-256 and
//       size) and release-manifest.sig (Ed25519 over the manifest's exact bytes,
//       base64) beside the agent, or into --out. The private key comes from --key,
//       or the file named by RECORDER_RELEASE_KEY_FILE, or the PEM text in
//       RECORDER_RELEASE_KEY. It is only read, never written or printed.
//
//   node scripts/sign-release.mjs public-key [--key <private-key-file>]
//       Prints the public key of a private key (to check which key is pinned).
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { basename, dirname, join, relative, resolve, isAbsolute } from "node:path"
import { fileURLToPath } from "node:url"

const PRODUCT = "centralreform-recorder"
const AGENT_RE = /^recorder-agent-(\d{1,6}\.\d{1,6}\.\d{1,6})\.cjs$/
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..")

function fail(msg) {
    console.error(`sign-release: ${msg}`)
    process.exit(1)
}

function arg(name) {
    const i = process.argv.indexOf(`--${name}`)
    return i > 0 ? process.argv[i + 1] : undefined
}

function insideRepo(p) {
    const rel = relative(REPO_ROOT, resolve(p))
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel))
}

function rawPublicKey(keyObject) {
    const der = createPublicKey(keyObject).export({ format: "der", type: "spki" })
    return Buffer.from(der.subarray(der.length - 32)).toString("base64")
}

function loadPrivateKey() {
    const file = arg("key") ?? process.env.RECORDER_RELEASE_KEY_FILE
    let pem
    if (file) {
        if (insideRepo(file)) fail("the private key must not be inside the repository")
        pem = readFileSync(file, "utf8")
    } else if (process.env.RECORDER_RELEASE_KEY) pem = process.env.RECORDER_RELEASE_KEY
    else fail("no private key: pass --key <file>, or set RECORDER_RELEASE_KEY_FILE or RECORDER_RELEASE_KEY")
    let key
    try {
        key = createPrivateKey(pem)
    } catch {
        fail("the private key could not be read")
    }
    if (key.asymmetricKeyType !== "ed25519") fail("the private key is not an Ed25519 key")
    return key
}

const cmd = process.argv[2]

if (cmd === "gen-release-key") {
    const out = arg("out")
    if (!out) fail("pass --out <private-key-file> (outside this repository, on the owner's own storage)")
    if (insideRepo(out)) fail("refusing to write a private key inside the repository")
    if (existsSync(out)) fail("that file exists; refusing to overwrite a key")
    const { privateKey } = generateKeyPairSync("ed25519")
    writeFileSync(out, privateKey.export({ format: "pem", type: "pkcs8" }), { mode: 0o600, flag: "wx" })
    console.log(`Private key written to ${out}. Keep it offline; never put it on the box, in CI or in Vercel.`)
    console.log("Public key (paste into recorder/src/release-keys.ts):")
    console.log(rawPublicKey(privateKey))
} else if (cmd === "public-key") {
    console.log(rawPublicKey(loadPrivateKey()))
} else if (cmd === "sign") {
    const agent = arg("agent")
    if (!agent) fail("pass --agent <recorder-agent-X.Y.Z.cjs>")
    const m = AGENT_RE.exec(basename(agent))
    if (!m) fail("the agent file must be named recorder-agent-<x.y.z>.cjs")
    const version = m[1]
    const key = loadPrivateKey()
    const bytes = readFileSync(agent)
    const sha256 = createHash("sha256").update(bytes).digest("hex")
    const manifest = Buffer.from(JSON.stringify({ v: 1, product: PRODUCT, version, files: { [basename(agent)]: { sha256, size: bytes.length } } }) + "\n", "utf8")
    const signature = sign(null, manifest, key)
    if (!verify(null, manifest, createPublicKey(key), signature)) fail("the signature did not verify")
    const outDir = arg("out") ?? dirname(agent)
    writeFileSync(join(outDir, "release-manifest.json"), manifest)
    writeFileSync(join(outDir, "release-manifest.sig"), signature.toString("base64") + "\n")
    console.log(`Signed ${basename(agent)} (version ${version}, sha256 ${sha256}, ${bytes.length} bytes)`)
    console.log(`with the key whose public half is ${rawPublicKey(key)}`)
    console.log(`Attach ${join(outDir, "release-manifest.json")} and ${join(outDir, "release-manifest.sig")} to the recorder-v${version} release.`)
} else {
    fail("usage: gen-release-key --out <file> | sign --agent <file> [--key <file>] [--out <dir>] | public-key [--key <file>]")
}
