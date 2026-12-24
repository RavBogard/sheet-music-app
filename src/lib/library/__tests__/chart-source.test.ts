import { describe, it, expect, vi, beforeEach } from 'vitest'

const saved: Record<string, Buffer> = {}
vi.mock('@/lib/firebase-storage', () => ({
  getChartSourceStoragePath: (id: string) => `library/sources/${id}.musicxml`,
  uploadChartSourceToStorage: vi.fn(async (id: string, buf: Buffer) => {
    saved[`library/sources/${id}.musicxml`] = buf
    return `library/sources/${id}.musicxml`
  }),
  downloadFromStoragePath: vi.fn(async (p: string) =>
    saved[p] ? { success: true, data: { buffer: saved[p], contentType: 'x' } } : { success: false, reason: 'not_found', message: '' },
  ),
  deleteStorageObjectAtPath: vi.fn(async (p: string) => {
    delete saved[p]
  }),
}))

import { loadChartSource, readChartSourceRecord, removeChartSource, rowTakesSource, saveChartSource } from '../chart-source'

/** Made-up music only. */
const bar = (dur: number) => `<measure><attributes><divisions>1</divisions><time><beats>4</beats><beat-type>4</beat-type></time></attributes><note><pitch><step>C</step><octave>4</octave></pitch><duration>${dur}</duration></note></measure>`
const xml = (dur = 4) => `<score-partwise><part-list><score-part id="P1"><part-name>Voice</part-name></score-part></part-list><part id="P1">${bar(dur)}${bar(4)}${bar(4)}</part></score-partwise>`

function fakeDb() {
  const rows: Record<string, Record<string, unknown>> = { f1: { mimeType: 'application/pdf', name: 'Tune.pdf' } }
  const db = {
    collection: () => ({
      doc: (id: string) => ({
        update: async (patch: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(patch)) {
            if (v && typeof v === 'object' && v.constructor?.name?.includes('Delete')) delete rows[id][k]
            else rows[id][k] = v
          }
        },
      }),
    }),
  }
  return { db: db as never, rows }
}

describe('chart source', () => {
  beforeEach(() => {
    for (const k of Object.keys(saved)) delete saved[k]
  })

  it('stores a source that adds up, beside the row, and reads it back', async () => {
    const { db, rows } = fakeDb()
    const r = await saveChartSource(db, 'f1', 'crc', 'u1', rows.f1, { musicXml: xml(), origin: 'pdf-reading', readings: 2, readingDifferences: 0 })
    expect(r.ok).toBe(true)
    const record = readChartSourceRecord(rows.f1)
    expect(record).toMatchObject({ kind: 'musicxml', storagePath: 'library/sources/f1.musicxml', origin: 'pdf-reading', measures: 3, notes: 3, readings: 2, proofed: false })
    expect(record).not.toHaveProperty('fifths')
    expect(rows.f1.mimeType).toBe('application/pdf')
    expect((await loadChartSource(rows.f1))?.musicXml).toBe(xml())
  })

  it('refuses music that does not add up and stores nothing', async () => {
    const { db, rows } = fakeDb()
    const r = await saveChartSource(db, 'f1', 'crc', 'u1', rows.f1, { musicXml: xml(5), origin: 'hand' })
    expect(r).toMatchObject({ ok: false, code: 'not_valid' })
    expect(rows.f1.chartSource).toBeUndefined()
    expect(Object.keys(saved)).toEqual([])
  })

  it('refuses a PDF reading whose readings still disagree', async () => {
    const { db, rows } = fakeDb()
    const r = await saveChartSource(db, 'f1', 'crc', 'u1', rows.f1, { musicXml: xml(), origin: 'pdf-reading', readings: 2, readingDifferences: 3 })
    expect(r).toMatchObject({ ok: false, code: 'readings_disagree' })
    expect(Object.keys(saved)).toEqual([])
  })

  it('removes the source and leaves the chart', async () => {
    const { db, rows } = fakeDb()
    await saveChartSource(db, 'f1', 'crc', 'u1', rows.f1, { musicXml: xml(), origin: 'hand' })
    expect(await removeChartSource(db, 'f1', rows.f1)).toBe(true)
    expect(rows.f1.chartSource).toBeUndefined()
    expect(Object.keys(saved)).toEqual([])
    expect(rows.f1.name).toBe('Tune.pdf')
  })

  it('only sits beside PDF and image charts', () => {
    expect(rowTakesSource({ mimeType: 'application/pdf' })).toBe(true)
    expect(rowTakesSource({ mimeType: 'image/jpeg' })).toBe(true)
    expect(rowTakesSource({ mimeType: 'application/xml' })).toBe(false)
    expect(rowTakesSource({ mimeType: 'text/plain' })).toBe(false)
  })
})
