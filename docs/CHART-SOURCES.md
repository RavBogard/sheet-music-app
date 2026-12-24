# Chart sources

A PDF chart can carry a **source**: the same music as MusicXML, stored beside the PDF. The PDF stays
the chart. Its bytes, its fileId and every setlist row are untouched, and Perform opens the PDF
unless a player turns on the live view on their own iPad.

What a source gives: real transposition (notes, key signature and chord symbols together), a part
picker for multi-part scores, and notation that can be engraved again.

## Where it lives

- The MusicXML: one Storage object at `library/sources/<fileId>.musicxml`.
- On the `library_index` row: a `chartSource` record (kind, path, size, hash, where it came from,
  parts, bars, notes, how many readings were compared, whether a person proofed it).
- Library lists carry `hasSource: true` for such a row. `list_library` carries a short `source`
  summary.
- `delete_chart` removes the source with the chart. A revision (`revisionOf`) does not carry the
  source over: the source was read from the old PDF.

## The rule for storing one

A source is refused unless every bar adds up (`src/lib/music/musicxml-check.ts`):

- no bar holds more than its time signature;
- a short bar is allowed only first, last, or marked `implicit="yes"`;
- every part has the same bars, of the same lengths;
- for a source read from a PDF, the readings that were compared must agree (`readingDifferences: 0`).

The check does not know what the music should be. It catches a reading that contradicts itself. A
person looking at the PDF is still the only proof that the notes are the right ones; `proofed` says
whether that has happened.

## Tools and routes

- MCP: `set_chart_source`, `get_chart_source`, `remove_chart_source` (admins and band leaders, own
  tenant's charts).
- `GET /api/library/source/<fileId>`: the MusicXML, behind the same gate as the chart's PDF. Not
  CDN-cached, because a source can be corrected in place.

## Live view

`liveViewEnabled` in the persisted `music-storage` store, per device, default off. The toolbar
switch appears only on a chart that has a source. With it on, Perform shows the source in the
notation viewer; if the source fails to load, that chart falls back to its PDF. The viewer asks the
network first (5 seconds) so a corrected source reaches the iPad, and keeps an offline copy.

Not built yet: pre-caching sources with the setlist before a service, night mode, and engraving a
source into print packets.
