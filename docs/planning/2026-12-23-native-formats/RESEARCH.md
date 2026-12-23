# Native formats: research notes

Date: 2026-12-23. Read-only research. Nothing was written to any library or setlist.

## How this was done

- **CRC and Nava Tehila:** all 866 charts in the default library view were downloaded through the
  app's own MCP endpoint into a session scratch folder, and every one of the 795 PDFs was opened by
  a script (page count, the program that made it, fonts, text, how much of the page is a picture).
  No PDF failed to open.
- **By eye:** 101 charts, picked across every group, were rendered and looked at.
- **Use:** all 103 setlists from 2026-01-03 to 2027-09-18 were read to count which charts the band
  is actually handed.
- **Brothers Lazaroff:** the library list only (names, types, parts, sizes). **Its chart files were
  not opened**, so nothing below says what is inside them.
- **Trials:** 6 notated lead sheets and 12 chord charts were converted from page images alone, then
  checked. The outputs stayed in the scratch folder.

## What the CRC library holds

866 charts: 795 PDF, 68 plain text, 2 MusicXML, 1 image. So 92% of the library is PDF.

| What the PDF is | Count | Notes |
|---|---|---|
| Notation exported from a notation program (real vector music) | 334 | 204 from MuseScore, 58 Sibelius, 23 Finale. Every one in the eye sample (30 of 30) is a single-staff lead sheet: melody, chord symbols, lyrics. |
| A picture of a page | 299 | 254 are scanned pages of the published *Shireinu* songbook, each stamped with a one-copy licence line. The rest: handwritten faxes, screenshots of web chord charts, pictures of Nava Tehila sheets. |
| A text document | 133 | 111 are chord charts (chords over lyrics). The rest are lyric sheets and a few misfiled notation sheets. |
| Other vector pages with staff lines | 20 | Mostly Nava Tehila lead sheets with outlined fonts. |
| Unclear | 9 | Mixed. |

Pages: 564 one page, 160 two pages, 71 three or more.

By collection: the core book is 89 notation and 9 text. The supplemental (*Shireinu*) collection is
254 scans and 18 notation. Nava Tehila (141, owned by the `navatehila` tenant) is 67 text, 43
notation, 17 outlined lead sheets and 10 pictures.

There are already hand-made variants: 120 titles have more than one chart (335 charts in all), and
58 names carry a key or instrument marker such as "(Bb)", "(Eb)" or "C Lead".

## What the band actually uses

Across 93 setlists (2,267 rows, 1,123 of them tied to a chart), 271 different charts were used.

| Kind | Chart uses |
|---|---|
| Notation exported from a notation program | 643 |
| Text-document PDFs | 134 |
| Plain-text charts | 129 |
| Pictures of pages | 133 |
| Other | 17 |

- **MuseScore exports alone: 70 charts, 558 uses. That is over half of everything the band is
  handed.**
- 32 of the 40 most-used charts are notation exports.
- 80% of all use comes from the top 111 charts.
- The *Shireinu* scans are 254 charts but only 26 of them were used.

The first guess going in was that chord charts dominate. The data says the opposite: notated lead
sheets dominate both the shelf and the stand.

## Where the sources are

A chart exported from MuseScore has a MuseScore file behind it. A Drive search found three such
files visible to Daniel, owned by the arrangers (Greg Dallas, Bryn Sentnor). The rest are presumably
on the arrangers' own machines. **Not checked:** whether the arrangers still have them.

## What the app does today

- The viewer already knows seven kinds of chart: PDF, audio, text, MusicXML, image, ChordPro, and
  unknown. Anything without a recorded type opens as PDF.
- MusicXML opens in a live notation view (OpenSheetMusicDisplay) that already has Retry and a
  watchdog (PERF-08), transposition, and a part picker with presets (PERF-15). Night mode (PERF-12)
  is not built.
- Authored charts already work the right way: a structured chord-chart source is kept on the row
  and a house-style PDF is rendered from it.
- The PDF workarounds from the old-model era are still there: chord detection by OCR with an overlay
  that paints transposed chords on top of the page, and a one-prompt "read this music" route that
  says "first page only".
- The print packet does not render MusicXML. It lists such charts in an appendix and tells the user
  to export a PDF and upload that.

### A defect found on the way

The app converts an uploaded MuseScore file to MusicXML with its own stylesheet. The one chart in
the library that went through it came out with **no lyrics, no dotted rhythms, no key signature,
and every chord symbol reading C major** (the printed chart is in two sharps with D, A, Em and G
chords). The other MusicXML chart in the library was exported by MuseScore itself and is intact.
So today, uploading a MuseScore file quietly damages it. This must be fixed or blocked before any
source collection starts.

## Trial 1: chord charts to ChordPro (12 charts, 23 pages)

Converted from page images by a mid-tier model, 10 to 15 seconds of machine time per chart.

- Nine charts have a text layer to check against. **In all nine every chord symbol is right**
  (214 of 214; the one mismatch is a source chart that prints two chords run together, which the
  conversion correctly split).
- Lyrics matched the PDF text closely; the differences found were hyphens and punctuation, not
  words. This was a word-list comparison, not a full proofread.
- **Weak spot: where a chord sits inside a word.** With proportional fonts the converter estimated
  the syllable. It listed these itself, a handful per chart. With monospaced charts placement was
  exact.
- Three charts are screenshots with no text layer (12 pages, one with guitar tab). They converted
  and read correctly by eye, but there is nothing to check them against by machine.
- One chart has Hebrew-script lyrics. Chords were all right; placement inside Hebrew words is
  approximate.

## Trial 2: notated lead sheets to MusicXML (6 sheets, 166 bars)

Converted from page images by Opus: about one minute of machine time and roughly 135,000 tokens per
sheet. The six: two plain house MuseScore sheets, one two-verse sheet with repeats and cues, one
with a meter change in most bars, one scanned *Shireinu* page with a coda, and one handwritten fax.

| Check | Result |
|---|---|
| Every bar adds up to its time signature | 166 of 166 |
| Chord symbols against the PDF text (4 vector sheets) | 107 of 107 roots right |
| Lyric syllables against the PDF text (4 vector sheets) | All present. Two sheets differ only in how run-together syllables were split. |
| **A second, independent transcription of each sheet, compared note by note** | **776 notes and rests, 0 differences**, including the scan and the handwritten fax |
| Each one engraved again and compared with the original by eye | No wrong note found |

What was *not* right, all minor and all reported by the converter itself:

- Open-ended ending brackets and "repeat back to the top with no start-repeat sign" need a
  judgment call about where they end.
- Unusual chord spellings (`C(add9)`, `A(sus`) came out with doubled or dropped parentheses.
- A few lyric placements under melismas were judged from spacing.
- Hairpins and "rit." positions are approximate.

**Limits of this result.** Six sheets is a small sample, chosen to be varied, not random. Two
transcriptions agreeing does not prove both are right: the same model could misread the same spot
twice. The eye check was done on reduced renderings. None of the six has two staves; trial 3 covers that.

## Trial 3: the least standard PDFs (5 charts, 10 pages, 327 bars)

Added after Daniel pointed out that the original files are often gone, so reading the PDF has to
be the main route and has to cope with odd PDFs. Five of the least standard charts in the library,
each read twice from page images by Opus, the two readings compared note by note.

| Chart type | Pages | Bars | Notes | Differences between readings |
|---|---|---|---|---|
| A cropped strip the survey could not classify: chords over diamond noteheads (used 11 times) | 1 | 36 | 36 | 0 |
| A lead sheet with outlined fonts, so no usable text in the PDF | 4 | 94 | 473 | 0 |
| A phone photo of a two-voice sheet | 2 | 41 | 274 | 0 |
| A two-staff piano part (first two of four pages) | 2 | 81 | 661 | 0 |
| A handwritten sheet from an office scanner, with the page edge cut off | 1 | 34 | 103 | 0 |

**1,547 notes, 0 differences. Every bar adds up.** About one to two and a half minutes and
150,000 to 200,000 tokens per reading.

Both readers of each chart reported the same doubtful spots without seeing each other's work: a
note and a syllable cut off at the page edge (both inferred the same note from a parallel bar), an
accidental carried through a bar, tangled slurs, a repeat sign with no partner, and text written
across a barline. Those lists are what a proofreader would be handed.

Across trials 2 and 3: 11 charts, 493 bars, 2,323 notes, no difference between two independent
readings.

**Limits.** These checks compare two readings by the same model, so a shared misreading would not
show. Dynamics, slurs and text placement were not compared, only notes, rests and rhythm. The piano
part was half a piece. No choir score and nothing longer than four pages was tried; the library has
a 14-page and a 170-page score.

## Brothers Lazaroff (list only)

213 charts: 161 PDF, 45 text, 4 MusicXML, 3 images. 51 rows carry an instrument part (tenor sax 11,
trumpet in Bb 11, alto sax 10, and so on); 42 names carry a key or instrument marker. 77 part
groups cover 118 rows; the largest has 7 parts of one arrangement. Several arrangements name the
same arranger whose MuseScore files turned up in Drive. This is the tenant where "one score, many
parts" would remove the most duplicate files.

## What the old workarounds were for

| Workaround | Why it existed | Still needed? |
|---|---|---|
| OCR chord detection and a painted overlay to transpose a PDF | Models could not produce a trustworthy source | Only for charts that stay PDF |
| "First page only" music reading | Reading notation was unreliable | No. The trial read whole sheets with no wrong note found |
| Hand-made Bb, Eb and C copies of the same chart | No source to transpose | No, once a chart has a source |
| "Export to PDF and re-upload" for MusicXML in packets | No server-side engraving | No. An engraver ran in this research on a plain Linux box |
