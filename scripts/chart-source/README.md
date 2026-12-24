# Reading a chart PDF into a source

Tools for turning a notation PDF into the MusicXML source that sits beside it
(`docs/CHART-SOURCES.md`). No chart is kept here: work in a folder outside the repo.

1. Put the PDF in a work folder as `chart.pdf`, with its pages as `page-N.png` (1800 px wide).
2. A reader (a Claude session) follows `READER-PROMPT.md` and writes `out.musicxml`.
3. `check.sh <folder>` runs two checks:
   - **Bars add up**: the same check the app runs before it stores a source.
   - **The vector check** (`vcheck.py`): a PDF exported by MuseScore draws every notehead, clef,
     accidental, flag and rest as a font glyph at an exact position, and beams and staff lines as
     shapes. The script reads pitch and note value for every note straight from that, with no
     model involved, and compares them in order with the reading. It also compares rest and dot
     counts, lyric words and chord roots with the PDF's text.
4. When both pass, attach the source with the MCP tool `set_chart_source`.

What the vector check does not see: ties and slurs, tuplet brackets, repeats and endings, which
lyric sits under which note, and the body of a chord symbol beyond its root. Bar arithmetic covers
tuplets; the rest is the reader's reading. It applies only to PDFs that still hold vector notation in
a SMuFL font (MuseScore exports). A scan, a photo, or a Sibelius or Finale export needs two
independent readings compared instead.
