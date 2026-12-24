# Read one chart of staff notation into MusicXML

Your work folder is given as WORK. It holds `page-N.png` (the chart's pages, 1800 px wide) and `chart.pdf`.
Write `WORK/out.musicxml`. Do not open or read `chart.pdf` yourself: the checker reads it for you.

## Read
- Crop and zoom with Python PIL (2x or more, about two crops per system) and read every note at large size before encoding it. Do not read notes off the full page.
- Encode exactly what is printed, in MusicXML 4 `score-partwise`, `<divisions>` large enough for the shortest note:
  pitches at written pitch, durations with `<type>` and `<dot/>` on every note and rest, `<beam>` where notes are beamed, ties (`<tie>` and `<tied>`), tuplets (`<time-modification>`), rests (a whole-bar rest as `<rest measure="yes"/>`), grace notes (`<grace/>`), clefs, key and time signatures and their changes, repeats, endings, segno/coda/D.S. marks, tempo and expression words as `<direction>`, chord symbols as `<harmony>` (root, kind with `text=` exactly as printed, bass), lyrics as `<lyric number="V">` with `<syllabic>` and `<text>` (every verse line).
- One `<part>` per printed staff line of the system, top to bottom. A piano grand staff is one part with `<staves>2</staves>`, `<staff>` and `<backup>`. Notes on one stem use `<chord/>`.
- A multi-bar rest ("4" over a thick bar) is that many separate whole-bar-rest measures.
- A pickup bar, or any bar that is deliberately short, gets `implicit="yes"`. Rhythm slashes are notes with `<notehead>slash</notehead>` on the middle line.
- A bar printed longer than the time signature with no new signature shown (free rhythm): encode it as printed, then run `python3 -I scripts/chart-source/hidden_time.py WORK/out.musicxml`, which gives such bars a hidden time signature of their real length.
- Small cue-size notes that take real time are ordinary notes with `<type size="cue">`.
- Title in `<work-title>`, composer/arranger in `<creator>`.

## Check, and fix
Run: `bash scripts/chart-source/check.sh WORK`
It prints (1) whether every bar adds up, and (2) a comparison of your reading with the PDF's own drawing data: every notehead's pitch and note value in order, rest and dot counts, lyric words and chord roots.
- For each difference it lists, go back to the image at that place (measure number, system, x position in PDF points where the page is 595 wide), zoom in, and look again. Fix your reading where the page shows you were wrong.
- The PDF data is nearly always right about pitch and note value. But do not copy it blindly: if, zoomed in, the page clearly supports your reading (the checker has limits: octave lines, clef changes, unusual layouts), leave your reading and report that difference.
- "printed words the reading does not hold" is a list to account for: titles, credits, tempo words and bar numbers are fine; a lyric word in that list is a lyric you missed.
- Repeat until the check prints PASS, or you have looked closely at every remaining difference. At most 6 rounds.

## Report (under 120 words, nothing else)
PASS or not; measures; anything you could not settle (measure and what); anything printed that MusicXML could not hold; rounds used.
