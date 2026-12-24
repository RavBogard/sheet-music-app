// Prints whether every bar of a MusicXML file adds up, with the same check the app uses before it stores a source.
import fs from "fs"
import { checkMusicXml } from "../../src/lib/music/musicxml-check"

for (const file of process.argv.slice(2)) {
    const r = checkMusicXml(fs.readFileSync(file, "utf8"))
    console.log(r.ok ? "OK" : "BAD", JSON.stringify(r.ok ? r.stats : r.errors))
}
