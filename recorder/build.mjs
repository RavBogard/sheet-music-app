// Builds the two release files and their checksum list into dist/:
//
//   recorder-agent-<version>.cjs   the agent, one file, no dependencies (Node 20+)
//   recorder-launcher.cjs          the service's entry point; picks the installed agent version
//   SHA256SUMS.txt                 "<sha256>  <file>" per line (for people; the agent does not trust it)
//
// The workflow attaches all three to a `recorder-v<version>` release. The agent installs an
// update only with the owner's signed release-manifest.json/.sig (scripts/sign-release.mjs).
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(new URL(".", import.meta.url))
const pkg = JSON.parse(readFileSync(join(here, "package.json"), "utf8"))
const version = pkg.version
const dist = join(here, "dist")

if (!process.argv.includes("--checksums-only")) {
    const { build } = await import("esbuild")
    rmSync(dist, { recursive: true, force: true })
    mkdirSync(dist, { recursive: true })
    const common = { bundle: true, platform: "node", target: "node20", format: "cjs", legalComments: "none" }
    await build({
        ...common,
        entryPoints: [join(here, "src/main.ts")],
        outfile: join(dist, `recorder-agent-${version}.cjs`),
        define: { __AGENT_VERSION__: JSON.stringify(version) },
    })
    await build({ ...common, entryPoints: [join(here, "src/launcher.ts")], outfile: join(dist, "recorder-launcher.cjs") })
}

const lines = readdirSync(dist)
    .filter((f) => f.endsWith(".cjs"))
    .sort()
    .map((f) => `${createHash("sha256").update(readFileSync(join(dist, f))).digest("hex")}  ${f}`)
writeFileSync(join(dist, "SHA256SUMS.txt"), lines.join("\n") + "\n")
console.log(lines.join("\n"))
