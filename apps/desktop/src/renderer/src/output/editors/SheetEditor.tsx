import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactContent } from './useArtifactDraft'
import type { CellValue, SheetCell, SheetModel } from '../artifactContent'

interface SheetEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
}

function isSheetEditorContent(
  c: ArtifactContent | null,
): c is { type: 'sheet'; sheet: SheetModel } {
  return c != null && c.type === 'sheet' && typeof (c as { sheet?: unknown }).sheet === 'object'
}

function colLetter(idx: number): string {
  // 0 -> A, 1 -> B, ... 25 -> Z, 26 -> AA
  let n = idx
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function cellToString(v: CellValue | undefined): string {
  if (!v || v.t === 'e') return ''
  if (v.t === 'n') return String(v.v)
  if (v.t === 'b') return String(v.v)
  return v.v
}

export default function SheetEditor({ draft, setDraft, locale }: SheetEditorProps): JSX.Element {
  // hooks must be unconditional — before any early return (React rules of hooks)
  const tab = isSheetEditorContent(draft) ? draft.sheet.sheets[0] : undefined
  const cells = tab?.cells ?? []
  const maxRow = tab?.maxRow ?? 0
  const maxCol = tab?.maxCol ?? 0

  const cellMap = useMemo(() => {
    const m = new Map<string, CellValue>()
    for (const c of cells) m.set(`${c.row}-${c.col}`, c.value)
    return m
  }, [cells])

  function applyCellToCells(cellsIn: SheetCell[], row: number, col: number, raw: string): SheetCell[] | null {
    const trimmed = raw.trim()
    let nextValue: CellValue | null
    if (raw === '' || trimmed === '') {
      nextValue = null
    } else if (Number.isFinite(Number(trimmed))) {
      nextValue = { t: 'n', v: Number(trimmed) }
    } else {
      nextValue = { t: 's', v: raw }
    }
    const idx = cellsIn.findIndex((c) => c.row === row && c.col === col)
    if (nextValue === null) {
      if (idx >= 0) return cellsIn.filter((_, i) => i !== idx)
      return null
    }
    const ref = `${colLetter(col - 1)}${row}`
    const newCell: SheetCell = { ref, row, col, value: nextValue }
    if (idx >= 0) return cellsIn.map((c, i) => (i === idx ? newCell : c))
    return [...cellsIn, newCell]
  }

  function nextModelForApply(d: { type: 'sheet'; sheet: SheetModel }, cells: SheetCell[]): SheetModel | null {
    const curTab = d.sheet.sheets[0]
    if (!curTab) return null
    const nextTab = { ...curTab, cells }
    const nextSheets = d.sheet.sheets.map((s, i) => (i === 0 ? nextTab : s))
    return { ...d.sheet, sheets: nextSheets }
  }

  const updateCell = useCallback(
    (row: number, col: number, raw: string) => {
      if (!isSheetEditorContent(draft)) return
      const cur = applyCellToCells(draft.sheet.sheets[0]?.cells ?? [], row, col, raw)
      if (cur === null) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, cur)
      if (!m) return
      setDraft({ type: 'sheet', sheet: m })
    },
    [draft, setDraft],
  )

  const applyCells = useCallback(
    (entries: Array<[number, number, string]>) => {
      if (!isSheetEditorContent(draft) || entries.length === 0) return
      let cur: SheetCell[] = draft.sheet.sheets[0]?.cells ?? []
      let changed = false
      for (const [r, c, raw] of entries) {
        const n = applyCellToCells(cur, r, c, raw)
        if (n !== null) {
          cur = n
          changed = true
        }
      }
      if (!changed) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, cur)
      if (!m) return
      setDraft({ type: 'sheet', sheet: m })
    },
    [draft, setDraft],
  )

  // raw edits kept locally until blur — avoids per-keystroke Number() normalization that breaks "1." / "01"
  const [rawEdits, setRawEdits] = useState<Record<string, string>>({})
  const rawEditsRef = useRef(rawEdits)
  const applyCellsRef = useRef(applyCells)
  useEffect(() => { rawEditsRef.current = rawEdits }, [rawEdits])
  useEffect(() => { applyCellsRef.current = applyCells }, [applyCells])
  // ponytail: flush pending rawEdits on unmount / window blur so switching artifacts does not lose edits (key={artifactId} in OutputPanel is primary isolation)
  // Batch flush: accumulate all pending edits into one setDraft to avoid stale-draft overwrite
  useEffect(() => {
    const flushAll = () => {
      const pending = { ...rawEditsRef.current }
      const entries: Array<[number, number, string]> = []
      for (const [k, v] of Object.entries(pending)) {
        const [r, c] = k.split('-').map(Number)
        if (Number.isFinite(r) && Number.isFinite(c)) entries.push([r, c, v])
      }
      if (entries.length) {
        applyCellsRef.current(entries)
        setRawEdits({})
      }
    }
    const onWindowBlur = () => flushAll()
    const onVisibilityChange = () => { if (document.visibilityState === 'hidden') flushAll() }
    window.addEventListener('blur', onWindowBlur)
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      flushAll()
      window.removeEventListener('blur', onWindowBlur)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [])

  if (!isSheetEditorContent(draft)) {
    return (
      <div className="ft-pres-empty">
        <span>{locale === 'zh' ? '无表格数据' : 'No sheet data'}</span>
      </div>
    )
  }

  if (!tab) {
    return (
      <div className="ft-pres-empty">
        <span>{locale === 'zh' ? '无表格数据' : 'No sheet data'}</span>
      </div>
    )
  }

  const cols = Array.from({ length: maxCol }, (_, i) => i)
  const rows = Array.from({ length: maxRow }, (_, i) => i)

  return (
    <div className="bp-sheet-editor">
      <div className="bp-sheet-grid" style={{ overflow: 'auto' }}>
        <table className="bp-sheet-table" style={{ borderCollapse: 'collapse' }}>
          <thead>
            <tr>
              <th className="bp-sheet-gutter" style={{ minWidth: 40 }} />
              {cols.map((ci) => (
                <th key={ci} className="bp-sheet-col-head" style={{ minWidth: 100, textAlign: 'center' }}>
                  {colLetter(ci)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((ri) => (
              <tr key={ri}>
                <td className="bp-sheet-gutter" style={{ textAlign: 'center', minWidth: 40 }}>
                  {ri + 1}
                </td>
                {cols.map((ci) => {
                  const row = ri + 1
                  const col = ci + 1
                  const v = cellMap.get(`${row}-${col}`)
                  const key = `${row}-${col}`
                  const raw = rawEdits[key]
                  const displayValue = raw !== undefined ? raw : cellToString(v)
                  return (
                    <td key={ci} className="bp-sheet-cell" style={{ padding: 0 }}>
                      <input
                        className="bp-sheet-input"
                        data-bp-row={row}
                        data-bp-col={col}
                        value={displayValue}
                        onChange={(e) => {
                          const next = e.target.value
                          setRawEdits((prev) => ({ ...prev, [key]: next }))
                        }}
                        onBlur={(e) => {
                          const nextRaw = e.target.value
                          setRawEdits((prev) => {
                            const n = { ...prev }
                            delete n[key]
                            return n
                          })
                          updateCell(row, col, nextRaw)
                        }}
                        style={{ width: '100%', boxSizing: 'border-box', border: '1px solid #ddd', padding: '4px 6px' }}
                      />
                    </td>
                  )
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}
