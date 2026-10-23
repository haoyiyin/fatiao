export type CsvGrid = string[][]

/* ── line ending ── */
export function detectLineEnding(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n'
}

/* ── RFC4180 escape ── */
export function csvEscapeCell(value: string): string {
  // A value that STARTS with U+FEFF must be quoted: written bare it is byte-identical to a
  // file-level BOM followed by the rest of the cell, so parseCsv's BOM strip would eat a real
  // character of the user's text (qa-1024 #10, csv-roundtrip-5). The file-level strip stays.
  if (
    value.includes(',') ||
    value.includes('"') ||
    value.includes('\n') ||
    value.includes('\r') ||
    value.charCodeAt(0) === 0xfeff
  ) {
    return `"${value.replace(/"/g, '""')}"`
  }
  return value
}

/* ── RFC4180 parse ── */
// strict RFC4180 state machine — does NOT strip spaces, does NOT use regex on OOXML
export function parseCsv(text: string): CsvGrid {
  // strip BOM
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  if (text === '') return []
  const rows: CsvGrid = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  const n = text.length
  while (i < n) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < n && text[i + 1] === '"') {
          field += '"'
          i += 2
        } else {
          inQuotes = false
          i++
        }
      } else {
        field += ch
        i++
      }
    } else {
      if (ch === '"') {
        // only opening quote counts if field is empty — otherwise treat as literal
        // (tolerate stray quote inside unquoted field)
        if (field === '') {
          inQuotes = true
          i++
        } else {
          field += ch
          i++
        }
      } else if (ch === ',') {
        row.push(field)
        field = ''
        i++
      } else if (ch === '\r') {
        row.push(field)
        rows.push(row)
        row = []
        field = ''
        if (i + 1 < n && text[i + 1] === '\n') i += 2
        else i++
      } else if (ch === '\n') {
        row.push(field)
        rows.push(row)
        row = []
        field = ''
        i++
      } else {
        field += ch
        i++
      }
    }
  }
  // flush last field/row (file not ending with newline)
  // need to distinguish trailing newline already flushed: that left row=[] and field=''
  // vs. incomplete row. If we ended right after a newline, don't push extra empty row.
  const endedWithNewline = n > 0 && (text[n - 1] === '\n' || text[n - 1] === '\r')
  if (!endedWithNewline || field !== '' || row.length > 0) {
    row.push(field)
    rows.push(row)
  }
  return rows
}

export function serializeCsv(grid: CsvGrid, opts?: { lineEnding?: string }): string {
  if (grid.length === 0) return ''
  const eol = opts?.lineEnding ?? '\r\n'
  return grid.map(r => r.map(csvEscapeCell).join(',')).join(eol) + eol
}

/* ── TSV (clipboard) ── */
export function parseTsv(text: string): CsvGrid {
  if (text === '') return [[]]
  // normalize CRLF
  const norm = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  // trim single trailing newline injected by copy (Excel adds \n at end)
  const hasTrailing = norm.endsWith('\n')
  const body = hasTrailing ? norm.slice(0, -1) : norm
  if (body === '') return [[]]
  // handle quoted TSV (rare): use state machine with \t delimiter + quotes
  const rows: CsvGrid = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0
  const n = body.length
  while (i < n) {
    const ch = body[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < n && body[i + 1] === '"') { field += '"'; i += 2 }
        else { inQuotes = false; i++ }
      } else { field += ch; i++ }
    } else {
      if (ch === '"' && field === '') { inQuotes = true; i++ }
      else if (ch === '\t') { row.push(field); field = ''; i++ }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++ }
      else { field += ch; i++ }
    }
  }
  row.push(field)
  rows.push(row)
  return rows
}

export function serializeTsv(grid: CsvGrid): string {
  // no quoting needed for TSV unless tab/newline/quote present — use same quoting rule
  const esc = (v: string) => {
    if (v.includes('\t') || v.includes('\n') || v.includes('\r') || v.includes('"')) {
      return `"${v.replace(/"/g, '""')}"`
    }
    return v
  }
  return grid.map(r => r.map(esc).join('\t')).join('\n')
}

/* ── helpers ── */
function maxCols(grid: CsvGrid): number {
  let m = 0
  for (const r of grid) if (r.length > m) m = r.length
  return m
}

function padRow(row: string[], width: number): string[] {
  if (row.length >= width) return row.slice(0, width)
  const out = row.slice()
  while (out.length < width) out.push('')
  return out
}

export function normalizeGrid(grid: CsvGrid): CsvGrid {
  const w = maxCols(grid)
  if (w === 0) return grid.map(r => [...r])
  return grid.map(r => padRow([...r], w))
}

/* ── region ── */
export function getRegion(grid: CsvGrid, r0: number, c0: number, r1: number, c1: number): CsvGrid {
  const rr0 = Math.min(r0, r1), rr1 = Math.max(r0, r1)
  const cc0 = Math.min(c0, c1), cc1 = Math.max(c0, c1)
  const out: CsvGrid = []
  for (let r = rr0; r <= rr1; r++) {
    const row = grid[r] ?? []
    const nr: string[] = []
    for (let c = cc0; c <= cc1; c++) nr.push(row[c] ?? '')
    out.push(nr)
  }
  return out
}

export function setRegion(grid: CsvGrid, atRow: number, atCol: number, region: CsvGrid): CsvGrid {
  if (region.length === 0 || region[0].length === 0) return grid.map(r => [...r])
  const rh = region.length
  const rw = Math.max(...region.map(r => r.length))
  const needRows = atRow + rh
  const needCols = atCol + rw
  const curCols = Math.max(maxCols(grid), needCols)
  const out: CsvGrid = grid.map(r => padRow([...r], curCols))
  while (out.length < needRows) out.push(Array(curCols).fill(''))
  // ensure existing rows padded
  for (let r = 0; r < out.length; r++) if (out[r].length < curCols) out[r] = padRow(out[r], curCols)
  for (let r = 0; r < rh; r++) {
    for (let c = 0; c < rw; c++) {
      out[atRow + r][atCol + c] = region[r][c] ?? ''
    }
  }
  return out
}

/* ── row/col ops (pure, immutable) ── */
export function insertRowAt(grid: CsvGrid, at: number): CsvGrid {
  const w = Math.max(maxCols(grid), 1)
  const idx = Math.max(0, Math.min(at, grid.length))
  const normalized = normalizeGrid(grid)
  // if was empty
  if (normalized.length === 0) return [Array(w).fill('')]
  const rowWidth = Math.max(w, maxCols(normalized))
  // ensure all rows padded
  const padded = normalized.map(r => padRow(r, rowWidth))
  padded.splice(idx, 0, Array(rowWidth).fill(''))
  return padded
}

export function deleteRowAt(grid: CsvGrid, at: number): CsvGrid | null {
  if (grid.length <= 1) return null
  if (at < 0 || at >= grid.length) return grid.map(r => [...r])
  const out = grid.map(r => [...r])
  out.splice(at, 1)
  return out
}

export function insertColAt(grid: CsvGrid, at: number): CsvGrid {
  if (grid.length === 0) return [[''], ['']]
  const w = maxCols(grid)
  const idx = Math.max(0, Math.min(at, w))
  return grid.map(r => {
    const padded = padRow([...r], w)
    padded.splice(idx, 0, '')
    return padded
  })
}

export function deleteColAt(grid: CsvGrid, at: number): CsvGrid | null {
  const w = maxCols(grid)
  if (w <= 1) return null
  if (at < 0 || at >= w) return grid.map(r => [...r])
  return grid.map(r => {
    const padded = padRow([...r], w)
    padded.splice(at, 1)
    return padded
  })
}

export function moveRowAt(grid: CsvGrid, from: number, to: number): CsvGrid {
  const n = grid.length
  if (n === 0) return []
  const copy = grid.map(r => [...r])
  if (!Number.isInteger(from) || !Number.isInteger(to)) return copy
  if (from < 0 || from >= n) return copy
  const clampedTo = Math.max(0, Math.min(to, n - 1))
  if (from === clampedTo) return copy
  const [row] = copy.splice(from, 1)
  copy.splice(clampedTo, 0, row)
  return copy
}

export function moveColAt(grid: CsvGrid, from: number, to: number): CsvGrid {
  const w = maxCols(grid)
  if (w === 0) return grid.map(r => [...r])
  if (!Number.isInteger(from) || !Number.isInteger(to)) return grid.map(r => [...r])
  if (from < 0 || from >= w) return grid.map(r => [...r])
  const clampedTo = Math.max(0, Math.min(to, w - 1))
  if (from === clampedTo) return grid.map(r => [...r])
  const padded = grid.map(r => padRow([...r], w))
  for (const row of padded) {
    const [cell] = row.splice(from, 1)
    row.splice(clampedTo, 0, cell)
  }
  return padded
}

/* convert between spreadsheet draft shape and grid */
export function gridFromDraft(columns: string[], rows: string[][]): CsvGrid {
  if (columns.length === 0 && rows.length === 0) return [['']]
  const width = Math.max(columns.length, ...rows.map(r => r.length), 1)
  const head = padRow(columns.length ? columns : Array(width).fill(''), width)
  const body = rows.map(r => padRow(r, width))
  if (body.length === 0) return [head]
  return [head, ...body]
}

export function draftFromGrid(grid: CsvGrid): { columns: string[]; rows: string[][] } {
  if (grid.length === 0) return { columns: [''], rows: [] }
  const w = maxCols(grid)
  const padded = grid.map(r => padRow([...r], w))
  return { columns: padded[0], rows: padded.slice(1) }
}

/* ── edit gesture ── */
// Replace-on-type like Excel: a printable key on a selected cell opens the editor seeded with
// that character. Pure so the rule is unit-tested without a DOM (CsvEditor.tsx only wires it to
// the event). Returns null when the key must NOT seed an edit (Enter/Tab/arrows/Delete are nav
// or clear; a modifier means a browser/app shortcut, never text).
export function editSeedFromKey(
  key: string,
  mods: { ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean; isComposing?: boolean } = {},
): string | null {
  if (mods.ctrlKey || mods.metaKey || mods.altKey || mods.isComposing) return null
  if (typeof key !== 'string' || key.length !== 1) return null
  return key
}

// The grid takes focus on mount so arrows/Tab work before the first click — but never by stealing
// it from a dialog opened over the editor or from a field the user is already typing in.
// Takes the three facts CsvEditor reads off `document.activeElement` (plain predicate, no DOM).
export function shouldTakeGridFocus(target: {
  inDialog?: boolean
  tagName?: string
  isContentEditable?: boolean
}): boolean {
  if (target.inDialog) return false
  if ((target.tagName ?? '').toUpperCase() === 'INPUT' || (target.tagName ?? '').toUpperCase() === 'TEXTAREA') return false
  if (target.isContentEditable) return false
  return true
}
