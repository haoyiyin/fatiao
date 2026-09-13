import type { CellValue } from './officeModel'

export type ConvertSpreadsheetResult = {
  ok: boolean
  content: string // csv
  warnings: string[]
  droppedCount: number
  droppedSheets: string[]
  imagesInlined: number
  imagesSkipped: number
  reason?: string
}

function csvEscape(cell: string): string {
  if (cell.includes('"') || cell.includes(',') || cell.includes('\n') || cell.includes('\r')) return '"' + cell.replace(/"/g, '""') + '"'
  return cell
}

function cellString(v: CellValue): string {
  if (v.t === 's') return v.v
  if (v.t === 'n') return String(v.v)
  if (v.t === 'b') return v.v ? 'TRUE' : 'FALSE'
  if (v.t === 'e') return v.v ?? '#ERR'
  return ''
}

export async function convertXlsxToCsv(abs: string): Promise<ConvertSpreadsheetResult> {
  try {
    const { parseSheet } = await import('./parseSheet')
    const model = await parseSheet(abs)
    if (model == null) return { ok: false, content: '', warnings: ['无法解析表格'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: '无法解析表格' }
    if (!model.sheets.length) return { ok: true, content: '', warnings: ['空工作簿'], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0 }
    const first = model.sheets[0]
    const droppedSheets = model.sheets.slice(1).map(s => s.name)
    const warnings: string[] = []
    if (droppedSheets.length) warnings.push(`跳过 ${droppedSheets.length} 张工作表: ${droppedSheets.join(', ')}`)

    // Build dense grid from sparse cells (consistent with parseSheet + renderer)
    const maxRow = first.maxRow
    const maxCol = first.maxCol
    // If no cells but maxRow/Col zero, produce empty
    if (first.cells.length === 0) return { ok: true, content: '', warnings, droppedCount: droppedSheets.length, droppedSheets, imagesInlined: 0, imagesSkipped: 0 }

    const rows: string[][] = Array.from({ length: maxRow + 1 }, () => Array.from({ length: maxCol + 1 }, () => ''))
    for (const c of first.cells) rows[c.row][c.col] = cellString(c.value)

    // Trim trailing empty rows/cols for CSV compactness? Keep as model has them (max bounds reflect content). Do trim fully-empty trailing rows
    let lastRow = rows.length - 1
    while (lastRow >= 0 && rows[lastRow].every(v => v === '')) lastRow--
    if (lastRow < 0) return { ok: true, content: '', warnings, droppedCount: droppedSheets.length, droppedSheets, imagesInlined: 0, imagesSkipped: 0 }
    const trimmed = rows.slice(0, lastRow + 1)
    // Trim trailing empty cols per row? Keep alignment: find max col that has any non-empty
    let lastCol = 0
    for (const r of trimmed) for (let i = r.length - 1; i >= 0; i--) if (r[i] !== '') { if (i > lastCol) lastCol = i; break }
    const finalRows = trimmed.map(r => r.slice(0, lastCol + 1))

    const lines = finalRows.map(r => r.map(csvEscape).join(','))
    const content = lines.join('\n')
    return { ok: true, content, warnings, droppedCount: droppedSheets.length, droppedSheets, imagesInlined: 0, imagesSkipped: 0 }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    return { ok: false, content: '', warnings: [msg], droppedCount: 0, droppedSheets: [], imagesInlined: 0, imagesSkipped: 0, reason: msg }
  }
}
