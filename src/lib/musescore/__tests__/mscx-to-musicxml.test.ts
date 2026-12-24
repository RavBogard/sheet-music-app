import { describe, it, expect } from 'vitest'
import JSZip from 'jszip'
import { convertMscxToMusicXmlStrict, MuseScoreConversionError } from '../mscx-to-musicxml'
import { extractMscx } from '../../musescore-converter'
import { checkMusicXml } from '../../music/musicxml-check'

/** A made-up tune. No real chart content belongs in this repo. */
const note = (type: string, pitch: number, tpc: number, extra = '') =>
  `<Chord><durationType>${type}</durationType>${extra}<Note><pitch>${pitch}</pitch><tpc>${tpc}</tpc></Note></Chord>`

const score = (measures: string, opts: { version?: string; part?: string } = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<museScore version="${opts.version ?? '4.60'}">
  <Score>
    <Division>480</Division>
    ${opts.part ?? '<Part id="1"><Staff/><trackName>Voice</trackName><Instrument><longName>Voice</longName></Instrument></Part>'}
    <Staff id="1">
      <VBox><Text><style>title</style><text>Test tune</text></Text></VBox>
      ${measures}
    </Staff>
  </Score>
</museScore>`

const HEAD = `<KeySig><concertKey>2</concertKey></KeySig><TimeSig><sigN>4</sigN><sigD>4</sigD></TimeSig>`

const durations = (xml: string) => [...xml.matchAll(/<duration>(\d+)<\/duration>/g)].map((m) => Number(m[1]))

describe('convertMscxToMusicXmlStrict', () => {
  it('gives eighths, dotted notes and sixteenths their real lengths', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}
        <Rest><durationType>eighth</durationType></Rest>
        ${note('quarter', 66, 20)}
        ${note('eighth', 64, 18)}
        ${note('eighth', 64, 18, '<dots>1</dots>')}
        ${note('16th', 66, 20)}
        ${note('quarter', 62, 16)}
      </voice></Measure>`),
    ).musicXml
    expect(durations(xml)).toEqual([240, 480, 240, 360, 120, 480])
    expect(xml).toContain('<divisions>480</divisions>')
    expect(xml).toContain('<dot/>')
    expect(xml).toContain('<work-title>Test tune</work-title>')
  })

  it('keeps the key signature and spells notes from it', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}${note('whole', 66, 20)}</voice></Measure>`),
    ).musicXml
    expect(xml).toContain('<key><fifths>2</fifths></key>')
    expect(xml).toContain('<pitch><step>F</step><alter>1</alter><octave>4</octave></pitch>')
  })

  it('puts B sharp and C flat in the right octave', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}${note('half', 60, 26)}${note('half', 59, 7)}</voice></Measure>`),
    ).musicXml
    expect(xml).toContain('<step>B</step><alter>1</alter><octave>3</octave>')
    expect(xml).toContain('<step>C</step><alter>-1</alter><octave>4</octave>')
  })

  it('carries lyrics, with verse numbers and syllable joins', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}
        ${note('half', 62, 16, '<Lyrics><syllabic>begin</syllabic><text>la</text></Lyrics><Lyrics><no>1</no><text>doo</text></Lyrics>')}
        ${note('half', 64, 18, '<Lyrics><syllabic>end</syllabic><text>la</text></Lyrics>')}
      </voice></Measure>`),
    ).musicXml
    expect(xml).toContain('<lyric number="1"><syllabic>begin</syllabic><text>la</text></lyric>')
    expect(xml).toContain('<lyric number="2"><syllabic>single</syllabic><text>doo</text></lyric>')
    expect(xml).toContain('<lyric number="1"><syllabic>end</syllabic><text>la</text></lyric>')
  })

  it('reads chord symbols in both the MuseScore 4.1 and 4.6 layouts', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}
        <Harmony><harmonyInfo><root>18</root><name>m7</name></harmonyInfo></Harmony>
        ${note('half', 64, 18)}
        <Harmony><root>16</root><base>20</base></Harmony>
        ${note('half', 62, 16)}
      </voice></Measure>`),
    ).musicXml
    expect(xml).toContain('<root-step>E</root-step></root><kind text="m7">minor-seventh</kind>')
    expect(xml).toContain(
      '<root-step>D</root-step></root><kind text="">major</kind><bass><bass-step>F</bass-step><bass-alter>1</bass-alter></bass>',
    )
  })

  it('writes repeats, endings and ties', () => {
    const tie = (dir: 'next' | 'prev') =>
      `<Spanner type="Tie">${dir === 'next' ? '<Tie/>' : ''}<${dir}><location><measures>${dir === 'next' ? 1 : -1}</measures></location></${dir}></Spanner>`
    const tied = (dir: 'next' | 'prev') =>
      `<Chord><durationType>whole</durationType><Note>${tie(dir)}<pitch>62</pitch><tpc>16</tpc></Note></Chord>`
    const xml = convertMscxToMusicXmlStrict(
      score(`
        <Measure><startRepeat/><voice>${HEAD}
          <Spanner type="Volta"><Volta><endHookType>1</endHookType><beginText>1.</beginText><endings>1</endings></Volta><next><location><measures>1</measures></location></next></Spanner>
          ${tied('next')}</voice></Measure>
        <Measure><endRepeat>2</endRepeat><voice>
          <Spanner type="Volta"><prev><location><measures>-1</measures></location></prev></Spanner>
          ${tied('prev')}</voice></Measure>`),
    ).musicXml
    expect(xml).toContain('<repeat direction="forward"/>')
    expect(xml).toContain('<ending number="1" type="start">1.</ending>')
    expect(xml).toContain('<ending number="1" type="stop"/>')
    expect(xml).toContain('<repeat direction="backward"/>')
    expect(xml).toContain('<tie type="start"/>')
    expect(xml).toContain('<tie type="stop"/>')
  })

  it('handles triplets and a pickup bar', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`
        <Measure len="1/4"><voice>${HEAD}
          <Tuplet><normalNotes>2</normalNotes><actualNotes>3</actualNotes><baseNote>eighth</baseNote></Tuplet>
          ${note('eighth', 62, 16)}${note('eighth', 64, 18)}${note('eighth', 66, 20)}<endTuplet/>
        </voice></Measure>
        <Measure><voice>${note('whole', 62, 16)}</voice></Measure>`),
    ).musicXml
    expect(durations(xml)).toEqual([160, 160, 160, 1920])
    expect(xml).toContain('<measure number="1" implicit="yes">')
    expect(xml).toContain('<actual-notes>3</actual-notes><normal-notes>2</normal-notes>')
  })

  it('writes a transposing instrument at written pitch, in its own key', () => {
    const part = `<Part id="1"><Staff/><trackName>Trumpet</trackName><Instrument><longName>Trumpet in Bb</longName><transposeDiatonic>-1</transposeDiatonic><transposeChromatic>-2</transposeChromatic></Instrument></Part>`
    const xml = convertMscxToMusicXmlStrict(
      score(
        `<Measure><voice><KeySig><concertKey>1</concertKey></KeySig><TimeSig><sigN>4</sigN><sigD>4</sigD></TimeSig>
        <Chord><durationType>whole</durationType><Note><pitch>67</pitch><tpc>15</tpc><tpc2>17</tpc2></Note></Chord>
      </voice></Measure>`,
        { part },
      ),
    ).musicXml
    expect(xml).toContain('<key><fifths>3</fifths></key>')
    expect(xml).toContain('<pitch><step>A</step><octave>4</octave></pitch>')
    expect(xml).toContain('<transpose><diatonic>-1</diatonic><chromatic>-2</chromatic></transpose>')
  })

  it('beams eighth notes', () => {
    const xml = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}${note('eighth', 62, 16).repeat(4)}${note('half', 62, 16)}</voice></Measure>`),
    ).musicXml
    expect(xml.match(/<beam number="1">begin<\/beam>/g)?.length).toBe(1)
    expect(xml.match(/<beam number="1">end<\/beam>/g)?.length).toBe(1)
  })

  it('does not count the bars under a multi-bar rest twice', () => {
    const r = convertMscxToMusicXmlStrict(
      score(`
        <Measure><voice>${HEAD}${note('whole', 62, 16)}</voice></Measure>
        <Measure len="8/4"><multiMeasureRest>2</multiMeasureRest><voice><Rest><durationType>measure</durationType><duration>8/4</duration></Rest></voice></Measure>
        <Measure><voice><Rest><durationType>measure</durationType><duration>4/4</duration></Rest></voice></Measure>
        <Measure><voice><Rest><durationType>measure</durationType><duration>4/4</duration></Rest></voice></Measure>`),
    )
    expect(r.measures).toBe(3)
    expect(durations(r.musicXml)).toEqual([1920, 1920, 1920])
  })

  it('produces music the source checker accepts', () => {
    const r = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}${note('half', 62, 16)}${note('half', 64, 18)}</voice></Measure>`),
    )
    expect(checkMusicXml(r.musicXml).ok).toBe(true)
  })

  it('refuses a score whose bars do not add up', () => {
    const bad = score(`<Measure><voice>${HEAD}${note('quarter', 62, 16)}${note('half', 62, 16)}</voice></Measure>`)
    expect(() => convertMscxToMusicXmlStrict(bad)).toThrow(MuseScoreConversionError)
    expect(() => convertMscxToMusicXmlStrict(bad)).toThrow(/does not add up/)
  })

  it('refuses MuseScore 2 files and says what to do', () => {
    const old = score(`<Measure><voice>${HEAD}${note('whole', 62, 16)}</voice></Measure>`, { version: '2.06' })
    expect(() => convertMscxToMusicXmlStrict(old)).toThrow(/MuseScore 3 or 4/)
  })

  it('reports what it leaves out', () => {
    const r = convertMscxToMusicXmlStrict(
      score(`<Measure><voice>${HEAD}<Spanner type="Slur"><Slur/></Spanner>${note('whole', 62, 16)}</voice></Measure>`),
    )
    expect(r.warnings).toContain('Slurs are not carried over.')
  })
})

describe('extractMscx', () => {
  it('takes the full score, not a part extract', async () => {
    const zip = new JSZip()
    zip.file('Excerpts/Flute/Flute.mscx', '<museScore version="4.10"><Score id="part"/></museScore>')
    zip.file('My tune.mscx', '<museScore version="4.10"><Score id="full"/></museScore>')
    const buffer = Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }))
    expect(await extractMscx(buffer)).toContain('id="full"')
  })
})
