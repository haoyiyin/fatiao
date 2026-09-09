import type { CellValue, SheetModel } from './officeModel'
import { SHEET_MAX_COLS, SHEET_MAX_ROWS } from './officeHtmlSanitize'

// ponytail: inlineStr-only, minimal OOXML. Upgrade to sharedStrings/styles when needing styles/formulas.

function xmlEscape(s: string): string {
  s = s.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;')
}

function sanitizeSheetName(name: string): string {
  let n = name.replace(/[\[\]:*?\/\\]/g, '_').trim()
  if (n.length === 0) n = 'Sheet1'
  if (n.length > 31) n = n.slice(0, 31)
  // Excel disallows leading/trailing apostrophe issues, but underscore is safe
  return n
}

function colLetter(idx: number): string {
  let n = idx
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function cellXml(ref: string, value: CellValue): string {
  if (value.t === 's') {
    const t = xmlEscape(value.v)
    // xml:space preserve keeps leading/trailing spaces
    return `<c r="${xmlEscape(ref)}" t="inlineStr"><is><t xml:space="preserve">${t}</t></is></c>`
  }
  if (value.t === 'n') {
    return `<c r="${xmlEscape(ref)}"><v>${String(value.v)}</v></c>`
  }
  if (value.t === 'b') {
    return `<c r="${xmlEscape(ref)}" t="b"><v>${value.v ? '1' : '0'}</v></c>`
  }
  // t==='e' — emit non-self-closing so parseSheet's <c>...</c> regex matches
  return `<c r="${xmlEscape(ref)}" t="e"></c>`
}

export async function sheetToXlsx(model: SheetModel): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const zip = new (JSZip as unknown as new () => import('jszip'))()

  // Normalize sheets: empty model -> one empty sheet so zip is openable
  const rawSheets = model.sheets.length === 0 ? [{ name: 'Sheet1', cells: [], maxRow: 0, maxCol: 0 }] : model.sheets
  const sheets = rawSheets.map((s, i) => ({
    name: sanitizeSheetName(s.name || `Sheet${i + 1}`),
    cells: s.cells,
  }))

  const ctOverrides = sheets
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('')

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${ctOverrides}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`,
  )
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
  )

  const workbookSheets = sheets.map((s, i) => `<sheet name="${xmlEscape(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')
  zip.file(
    'xl/workbook.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${workbookSheets}</sheets></workbook>`,
  )

  const rels = sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('')
  zip.file(
    'xl/_rels/workbook.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels}</Relationships>`,
  )
  zip.file('xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)

  for (let si = 0; si < sheets.length; si++) {
    const sh = sheets[si]
    // Group cells by row (truncate per SHEET_MAX caps)
    const byRow = new Map<number, string[]>()
    for (const c of sh.cells) {
      if (c.row >= SHEET_MAX_ROWS || c.col >= SHEET_MAX_COLS) continue
      if (c.value.t === 'e') {
        // Error cells: still emit t=e (no value), but skip? emit to preserve but parseSheet maps to t=e
        // We emit them; parseSheet will roundtrip.
      }
      const ref = c.ref || `${colLetter(c.col)}${c.row + 1}`
      const xml = cellXml(ref, c.value)
      const arr = byRow.get(c.row)
      if (arr) arr.push(xml)
      else byRow.set(c.row, [xml])
    }
    const rows = [...byRow.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([rowIdx, cells]) => `<row r="${rowIdx + 1}">${cells.join('')}</row>`)
      .join('')
    zip.file(
      `xl/worksheets/sheet${si + 1}.xml`,
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}</sheetData></worksheet>`,
    )
  }

  const buf = await (zip as unknown as { generateAsync(o: { type: 'nodebuffer' }): Promise<Buffer> }).generateAsync({ type: 'nodebuffer' })
  return Buffer.from(buf)
}
