import { describe, it, expect } from 'vitest'
import { checkMusicXml } from '../musicxml-check'

/** Made-up music only. */
const n = (dur: number, extra = '') => `<note><pitch><step>C</step><octave>4</octave></pitch><duration>${dur}</duration>${extra}</note>`
const attrs = `<attributes><divisions>2</divisions><key><fifths>-1</fifths></key><time><beats>4</beats><beat-type>4</beat-type></time></attributes>`
const part = (id: string, measures: string) => `<part id="${id}">${measures}</part>`
const doc = (parts: string, ids = ['P1']) =>
  `<?xml version="1.0"?><score-partwise><part-list>${ids.map((i) => `<score-part id="${i}"><part-name>${i}</part-name></score-part>`).join('')}</part-list>${parts}</score-partwise>`
const m = (inner: string, attr = '') => `<measure ${attr}>${inner}</measure>`

describe('checkMusicXml', () => {
  it('accepts bars that add up and counts what is in them', () => {
    const r = checkMusicXml(
      doc(part('P1', m(attrs + `<harmony><root><root-step>F</root-step></root><kind>major</kind></harmony>` + n(4, '<lyric><text>la</text></lyric>') + n(4)) + m(n(8)))),
    )
    expect(r).toEqual({
      ok: true,
      stats: { parts: 1, partNames: ['P1'], measures: 2, notes: 3, lyrics: 1, chordSymbols: 1, fifths: -1 },
    })
  })

  it('refuses a bar that is too long', () => {
    const r = checkMusicXml(doc(part('P1', m(attrs + n(8)) + m(n(8) + n(2)) + m(n(8)))))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors[0]).toMatch(/measure 2: holds 5 beats, the time signature allows 4/)
  })

  it('refuses a short bar in the middle unless it is marked implicit', () => {
    const short = (attr: string) => doc(part('P1', m(attrs + n(8)) + m(n(4), attr) + m(n(8))))
    expect(checkMusicXml(short('')).ok).toBe(false)
    expect(checkMusicXml(short('implicit="yes"')).ok).toBe(true)
  })

  it('allows a pickup bar at the start', () => {
    expect(checkMusicXml(doc(part('P1', m(attrs + n(2)) + m(n(8))))).ok).toBe(true)
  })

  it('follows chords, voices and grace notes without counting them twice', () => {
    const bar =
      attrs +
      n(4) +
      `<note><chord/><pitch><step>E</step><octave>4</octave></pitch><duration>4</duration></note>` +
      `<note><grace/><pitch><step>D</step><octave>4</octave></pitch></note>` +
      n(4) +
      `<backup><duration>8</duration></backup>` +
      `<note><rest/><duration>8</duration></note>`
    expect(checkMusicXml(doc(part('P1', m(bar)))).ok).toBe(true)
  })

  it('refuses parts whose bars differ', () => {
    const r = checkMusicXml(
      doc(part('P1', m(attrs + n(8)) + m(n(8))) + part('P2', m(attrs + n(8))), ['P1', 'P2']),
    )
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.errors.join(' ')).toMatch(/P2 has 1 measures; P1 has 2/)
  })

  it('refuses compressed files and things that are not scores', () => {
    expect(checkMusicXml('PK\u0003\u0004...').ok).toBe(false)
    expect(checkMusicXml('<html></html>').ok).toBe(false)
    expect(checkMusicXml(doc(part('P1', m(attrs + `<note><rest/><duration>8</duration></note>`)))).ok).toBe(false)
  })
})
