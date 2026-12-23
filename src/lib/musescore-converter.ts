/**
 * MuseScore File Converter
 *
 * Converts MuseScore files (.mscz, .mscx) to MusicXML.
 * - .mscz is a ZIP holding the score as .mscx, and often one extra .mscx per
 *   extracted part under Excerpts/. The score is the one at the top level.
 * - The conversion itself lives in ./musescore/mscx-to-musicxml. It converts
 *   faithfully or throws; it never returns music whose bars do not add up.
 */

import JSZip from 'jszip'
import { convertMscxToMusicXmlStrict } from './musescore/mscx-to-musicxml'

export { MuseScoreConversionError } from './musescore/mscx-to-musicxml'

/**
 * Extract the score's .mscx XML from a .mscz ZIP archive.
 *
 * @throws Error if the archive holds no .mscx file
 */
export async function extractMscx(buffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(buffer)

  const names = Object.keys(zip.files).filter(
    (name) => name.endsWith('.mscx') && !zip.files[name].dir
  )
  // The full score sits at the top level. Part extracts sit in folders, and a
  // part alone would silently drop every other instrument.
  const mscxFileName =
    names.find((name) => !name.includes('/')) ??
    names.find((name) => !name.startsWith('Excerpts/')) ??
    names[0]

  if (!mscxFileName) {
    throw new Error(
      'No .mscx file found in .mscz archive. The ZIP may be corrupted or not a valid MuseScore file.'
    )
  }

  return zip.files[mscxFileName].async('text')
}

/**
 * Convert MSCX XML to MusicXML (score-partwise).
 *
 * @throws MuseScoreConversionError when the file cannot be converted
 *   faithfully. The message says why and what to upload instead.
 */
export async function convertMscxToMusicXml(
  mscxContent: string
): Promise<string> {
  return convertMscxToMusicXmlStrict(mscxContent).musicXml
}

/**
 * Process any MuseScore file (.mscz or .mscx) into MusicXML.
 *
 * Returns the converted MusicXML, the original buffer for archival storage,
 * and a list of things the conversion left out (slurs, hairpins).
 */
export async function processMuseScoreFile(
  buffer: Buffer,
  extension: 'mscz' | 'mscx'
): Promise<{
  musicXml: string
  originalContent: Buffer
  warnings: string[]
}> {
  const mscxContent =
    extension === 'mscz' ? await extractMscx(buffer) : buffer.toString('utf-8')

  const { musicXml, warnings } = convertMscxToMusicXmlStrict(mscxContent)

  return {
    musicXml,
    originalContent: buffer,
    warnings,
  }
}
