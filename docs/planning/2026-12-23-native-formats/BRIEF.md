# Native formats: mission brief

Date: 2026-12-23. Status: research done, plan proposed, nothing built. Nothing here is deployed.

## The question

Daniel: the app is "PDF first", and that choice was made because earlier AI models could not read
or write music reliably. Native music formats should offer real advantages now. Is that right,
and what should we do about it?

## Daniel's rulings (interview, 2026-12-23)

| Slot | Ruling |
|---|---|
| Deliverable | Research notes, plan and roadmap in this folder, plus one readable summary page. |
| Survey | Every PDF checked by machine, about 100 looked at by eye. |
| Tenants | All three: CRC, Nava Tehila, Brothers Lazaroff. |
| What matters | All four: transposing and parts; reading on the iPad (reflow, night mode); writing and editing with Claude; reuse across his projects. |
| Trials | About 12 chord charts to ChordPro and 6 notated lead sheets to MusicXML, each checked against the original. Nothing saved to any library. |
| Notation | Decide from the trial: report the measured error rate and proofreading effort, and propose a cut-off. |
| Band view in Perform | Decide after research: bring both options (a PDF that looks the same, or a live view that reflows) with pictures. |
| Proofing | Machine check first; a person looks at flagged charts and a random sample. |
| Git | A `claude/` branch, pushed. No deploy, nothing on `master`, until Daniel says so. |
| Appetite | Phased, alongside other work. Small steps that each ship. Never blocks the weekly service. |
| Deadline | None. Quality wins. |

## Boundaries (from the repo's rules)

- No liturgical text in this repo. These notes use names, ids and counts only.
- Chart bytes stay out of the repo. The survey copies lived in a session scratch folder and are gone
  when that session ends.
- Never propose which setting or melody the band plays. This work changes how a chart is stored and
  shown, never which chart is chosen.
- The fields Overlays reads through `setlist_reader` are not renamed or retyped.
- A change to a shared surface reaches both tenants.

## Files

- `RESEARCH.md`: what the libraries hold, what the band uses, and what the trials measured.
- `PLAN.md`: the recommendation, the decisions Daniel still owes, and the roadmap.
