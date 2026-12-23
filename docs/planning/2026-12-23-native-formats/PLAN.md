# Native formats: plan and roadmap

Date: 2026-12-23. Direction approved by Daniel; step 1 may start. Nothing deployed. Read `RESEARCH.md` for the evidence.

## The short answer

Yes, with one correction. PDF-first was a workaround for models that could not be trusted to read
or write music. That limit is gone: in the trial, six lead sheets were read from page images with
no wrong note found in 776. But the best move is not "convert the PDFs". Over half of what the band
plays was exported from MuseScore, so a perfect source already exists somewhere for most of it.

**Correction from Daniel, 2026-12-23:** the original files are often gone. So reading the PDF is
the main route, not the fallback, and it must cope with PDFs that are not standard. A second trial
on the five least standard charts in the library (phone photo, cut-off handwritten scan, outlined
fonts, a two-staff piano part) again found no difference between two independent readings.

**Recommendation: source first, PDF always kept. The source is read from the PDF unless an
original file happens to turn up.**

Every chart gets a source where one can be had. The PDF stays on every row as the fallback and as
what prints. Nothing that works on Friday night depends on the new path until it has earned it.

## What each kind of chart should become

| Kind | Size | Route | Risk |
|---|---|---|---|
| Notated charts of any kind: exports, scans, photos, handwriting | About 650 charts, 780 uses | Read the PDF twice and compare the readings. Use an original file instead when one turns up. | Low for one to four pages. Unmeasured for long scores |
| Chord charts (text PDFs and plain text) | About 180 charts, 263 uses | Convert to the chord-chart source the authored-chart path already uses | Low. Chord placement inside words needs a glance |
| *Shireinu* scans | 254 charts, 26 used | Stay PDF for now. See the licence question | A rights question, not a technical one |
| Brothers Lazaroff per-instrument PDFs | 51 part rows, 77 part groups | One score per arrangement, parts picked in the viewer | Not yet surveyed inside the files |

## How a converted chart is proofed

Daniel's ruling: machine check first, a person looks at flagged charts and a random sample.

A converted chart passes without a person only if all of these hold:

1. Every bar adds up to its time signature.
2. For a PDF with real text: the chord symbols and lyric syllables in the source equal the ones in
   the PDF.
3. For a transcription: two independent transcriptions agree note for note.
4. The source, engraved again, has the same number of bars and systems of content as the original.

Anything that fails goes to a person. Scans and handwriting always go to a person. One chart in ten
that passed is sampled anyway. After the first 30 charts the rule is reviewed against what the
sampling found.

**Proposed cut-off for reading from PDF** (the "decide from the trial" ruling): go ahead for
charts of up to four pages, one or two staves, including scans, photos and handwriting. Across 11
charts and 2,323 notes the two readings never differed. The cost is two to five minutes and
roughly 300,000 to 400,000 tokens per chart for the double reading. Hold back choir scores and
anything longer than four pages until a separate trial has measured them.

**What a person still checks.** Each reading comes with its own list of doubtful spots (a cut-off
edge, a carried accidental, a repeat with no partner). Those go to a person, chart by chart. That
list, not the whole page, is the proofreading job.

## The band view in Perform

Two options. A picture comparing them on the same chart was sent in the session.

- **A. Same-looking PDF.** The source is engraved to a PDF once, and Perform shows that PDF exactly
  as today. Page turns never change. Transposed and instrument copies are made from the source, not
  by hand. No night mode, no reflow.
- **B. Live view.** Perform draws the chart from the source on the iPad. Bigger notes, night mode,
  any key, any part. But the layout changes with the screen: the sample chart went from one page to
  two at a comfortable size, and it does not look like the house MuseScore style.

**Recommendation: A by default, B as a per-iPad switch.** The band keeps the page it knows. A
player who wants night mode or bigger notes turns on live view for themselves, and it is
remembered per iPad like zoom is. B becomes the default only if Daniel later says so.

## Roadmap

Phased, each step ships by itself, none blocks a service. No dates: quality wins.

**Step 0. Rulings (Daniel, no code).** The four decisions at the end of this file.

**Step 1. Stop the damage, and make a source a normal thing for a row to have.**

*Done on this branch, 2026-12-23, not deployed:* the MuseScore upload converter is replaced. It now
keeps lyrics, dots, ties, key, chords, repeats, endings, triplets and transposing parts, and it
refuses a file instead of saving music whose bars do not add up. Checked on three real MuseScore
files: one matched the earlier PDF reading of the same song note for note apart from six notes the
arranger later removed, and all three open in the app's notation viewer. Not yet done in step 1: a
source beside the PDF on a row, and MusicXML in print packets. The one chart damaged by the old
converter still needs converting again from its stored original; that changes live data, so it
waits for Daniel.

- Fix or block the MuseScore upload converter. Today it drops lyrics, dots, the key and the chords.
  Until it is right, the app should take a MusicXML export instead and say why.
- Let a chart row carry a source next to its PDF, the way authored charts already carry theirs.
  Perform keeps opening the PDF.
- Teach the print packet to engrave a MusicXML chart instead of sending it to the appendix.
- Proof: the two MusicXML charts already in the library open, print and transpose correctly.

**Step 2. Chord charts.** Convert the chord charts the band actually uses, most-used first, through
the authored-chart path. Each keeps its old PDF. Proof: the chord check above, plus a glance at the
placements the converter flags.

**Step 3. A "read this PDF" converter in the app.** One job that takes any chart PDF, reads it
twice, runs the checks, and stores the source on the row with its list of doubtful spots. It runs
in the background, never in Perform. Start with the 111 charts that make up 80% of use, most-used
first. From then on, Bb, Eb and C copies come from the source. Existing hand-made copies are
retired only one title at a time, and only when Daniel approves that title. Where an arranger still
has the original file, it replaces the reading.

**Step 4. Live view as a switch.** Night mode, note size, and transposition for notation in
Perform, behind the per-iPad switch. It must work offline and fall back to the PDF if drawing
fails. Proof: four services in a row with the switch on for at least one player and no fallback.

**Step 5. The rest of the shelf, and new uploads.** Run the converter on the remaining used charts,
then offer it on every new PDF upload. Trial long scores and choir scores before including them.

**Step 6. Brothers Lazaroff.** Survey the files first (they were not opened in this research), then
one score per arrangement with the part picker and presets that already exist.

**Step 7. Reuse.** A read-only tool that hands another project a chart's source (key, chords,
form), so Overlays and the other apps stop re-deriving it from PDFs.

## What is deliberately not in this plan

- No bulk conversion of the whole library. 80% of use comes from 111 charts.
- No change to which chart or melody is chosen for a service.
- No change to the fields Overlays reads.
- Nothing is removed. The old-model workarounds (OCR chord overlay, first-page music reading) stay
  until the charts that still need them are converted, then are retired in a separate step.

## Rulings (Daniel, 2026-12-23)

| # | Decision | Ruling |
|---|---|---|
| 1 | Direction: a source for every chart, read from its PDF, PDF always kept | Approved |
| 2 | Band view | PDF by default, live view as a per-iPad switch |
| 3 | *Shireinu* scans | Leave as PDF. Not read into sources until the licence terms are checked |

Still open: whether to ask the arrangers for original files they still have (a bonus, not a
dependency). Owner: Daniel.

## OPEN: not yet known

- What the double reading costs in money per chart at the app's API rates. Owner: Claude, in step 3.
- What is inside the Brothers Lazaroff files. Owner: Claude, in step 6, with a token for that site.
- How reading does on choir scores and on scores longer than four pages. Owner: Claude, before any
  such chart is converted.
- Whether the app's live notation view can be made to look like the house style. Owner: Claude, in
  step 4.
