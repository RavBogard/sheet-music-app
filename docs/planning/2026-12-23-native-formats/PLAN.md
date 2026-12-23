# Native formats: plan and roadmap

Date: 2026-12-23. Proposed, not approved. Read `RESEARCH.md` for the evidence.

## The short answer

Yes, with one correction. PDF-first was a workaround for models that could not be trusted to read
or write music. That limit is gone: in the trial, six lead sheets were read from page images with
no wrong note found in 776. But the best move is not "convert the PDFs". Over half of what the band
plays was exported from MuseScore, so a perfect source already exists somewhere for most of it.

**Recommendation: source first, PDF always kept.**

Every chart gets a source where one can be had. The PDF stays on every row as the fallback and as
what prints. Nothing that works on Friday night depends on the new path until it has earned it.

## What each kind of chart should become

| Kind | Size | Route | Risk |
|---|---|---|---|
| House lead sheets exported from MuseScore, Sibelius or Finale | 334 charts, 643 uses | Ask the arrangers for the source files. No reading needed, nothing lost. | Low, once the upload converter is fixed |
| The same, where no source can be found | Unknown until we ask | Transcribe from the PDF, with the machine checks below | Low to medium |
| Chord charts (text PDFs and plain text) | About 180 charts, 263 uses | Convert to the chord-chart source the authored-chart path already uses | Low. Chord placement inside words needs a glance |
| *Shireinu* scans | 254 charts, 26 used | Stay PDF for now. See the licence question | A rights question, not a technical one |
| Handwritten sheets, screenshots, odd pictures | About 45 | Stay PDF unless one is used often | None |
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

**Proposed cut-off for transcription** (the "decide from the trial" ruling): go ahead for
single-staff lead sheets. The trial found no wrong note in 166 bars, and the cost is about a
minute and roughly 270,000 tokens per sheet for the double transcription. Do not transcribe
anything with two or more staves until a separate trial has measured it.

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
- Fix or block the MuseScore upload converter. Today it drops lyrics, dots, the key and the chords.
  Until it is right, the app should take a MusicXML export instead and say why.
- Let a chart row carry a source next to its PDF, the way authored charts already carry theirs.
  Perform keeps opening the PDF.
- Teach the print packet to engrave a MusicXML chart instead of sending it to the appendix.
- Proof: the two MusicXML charts already in the library open, print and transpose correctly.

**Step 2. Chord charts.** Convert the chord charts the band actually uses, most-used first, through
the authored-chart path. Each keeps its old PDF. Proof: the chord check above, plus a glance at the
placements the converter flags.

**Step 3. House lead sheets from their sources.** Ask the arrangers for the MuseScore files of the
70 charts that make up 558 uses. Attach each as the row's source and check it against the PDF. From
then on, Bb, Eb and C copies come from the source. Existing hand-made copies are retired only one
title at a time, and only when Daniel approves that title.

**Step 4. Live view as a switch.** Night mode, note size, and transposition for notation in
Perform, behind the per-iPad switch. It must work offline and fall back to the PDF if drawing
fails. Proof: four services in a row with the switch on for at least one player and no fallback.

**Step 5. Transcribe what has no source.** Used charts whose source cannot be found get the double
transcription and the checks above. Most-used first.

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

## OPEN: decisions for Daniel

| # | Decision | Recommendation | Owner |
|---|---|---|---|
| 1 | Approve "source first, PDF always kept" as the direction | Yes | Daniel |
| 2 | Band view: A by default with B as a per-iPad switch? | Yes | Daniel |
| 3 | *Shireinu*: does the one-copy licence allow making a new edition of a page (a transcription)? | Leave as PDF until answered | Daniel, with the publisher's terms |
| 4 | Will Bryn, Greg and David send their MuseScore files, and who asks? | Daniel asks; a shared Drive folder receives them | Daniel |

## OPEN: not yet known

- How many arranger source files still exist. Owner: whoever asks in decision 4.
- What is inside the Brothers Lazaroff files. Owner: Claude, in step 6, with a token for that site.
- How transcription does on two-staff or choir scores. Owner: Claude, before any such chart is
  converted.
- Whether the app's live notation view can be made to look like the house style. Owner: Claude, in
  step 4.
