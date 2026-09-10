import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactContent } from './useArtifactDraft'
import type { CellValue, SheetCell, SheetModel } from '../artifactContent'
import { FUNCTIONS } from './formulaFunctions'
import { buildCellIndex, computeDisplayMap, applyRawEdit, colWidthToPx, pxToColWidth, setColWidth, setRowHeight } from './sheetCells'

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

const DEFAULT_COL_WIDTH = 8.43
const DEFAULT_COL_PX = 64 // colWidthToPx(8.43)
const DEFAULT_ROW_PX = 21

export default function SheetEditor({ draft, setDraft, locale }: SheetEditorProps): JSX.Element {
  const tab = isSheetEditorContent(draft) ? draft.sheet.sheets[0] : undefined
  const cells = tab?.cells ?? []
  const maxRow = tab?.maxRow ?? 0
  const maxCol = tab?.maxCol ?? 0
  const sheetModel = isSheetEditorContent(draft) ? draft.sheet : undefined

  const cellIndex = useMemo(() => {
    if (!tab) return new Map<string, { row: number; col: number; cell: SheetCell }>()
    return buildCellIndex(tab)
  }, [tab])

  const cellMap = useMemo(() => {
    const m = new Map<string, CellValue>()
    for (const [key, entry] of cellIndex.entries()) m.set(key, entry.cell.value)
    return m
  }, [cellIndex])

  const displayMap = useMemo(() => {
    if (!sheetModel || !tab) return new Map<string, string>()
    return computeDisplayMap(sheetModel, tab.name, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
  }, [sheetModel, tab])

  const maxSeen = useMemo(() => {
    let r = -1
    let c = -1
    for (const { row, col } of cellIndex.values()) {
      if (row > r) r = row
      if (col > c) c = col
    }
    return { row: r, col: c }
  }, [cellIndex])

  const effectiveRows = Math.max(maxRow, maxSeen.row + 1)
  const effectiveCols = Math.max(maxCol, maxSeen.col + 1)

  // drag state — local overlay only, commit on pointerup
  const [drag, setDrag] = useState<null | { kind: 'col'; col: number; startX: number; startPx: number; curPx: number } | { kind: 'row'; row: number; startY: number; startPx: number; curPx: number }>(null)
  const dragRef = useRef(drag)
  useEffect(() => { dragRef.current = drag }, [drag])

  function applyCellToCells(cellsIn: SheetCell[], row: number, col: number, raw: string): SheetCell[] | null {
    // ponytail: SheetEditor delegates coercion/formula to sheetCells.applyRawEdit; inline helpers removed for single source of truth
    const curTab: import('../artifactContent').SheetTab = { name: '__tmp', cells: cellsIn, maxRow: 0, maxCol: 0 }
    const nextTab = applyRawEdit(curTab, row, col, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
    if (nextTab === curTab) return null
    if (nextTab.cells === curTab.cells) return null
    const before = buildCellIndex(curTab)
    const after = buildCellIndex(nextTab)
    if (before.size === after.size && nextTab.cells.length === cellsIn.length) {
      let diff = false
      for (const [k, v] of before) { const av = after.get(k); if (!av || av.cell !== v.cell) { diff = true; break } }
      if (!diff) { for (const [k] of after) if (!before.has(k)) { diff = true; break } }
      if (!diff) return null
    }
    return nextTab.cells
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
      const curTab = draft.sheet.sheets[0]
      if (!curTab) return
      const nextTab = applyRawEdit(curTab, row, col, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
      if (nextTab === curTab) return
      if (applyCellToCells(curTab.cells, row, col, raw) === null) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, nextTab.cells)
      if (!m) return
      setDraft({ type: 'sheet', sheet: m })
    },
    [draft, setDraft],
  )

  const applyCells = useCallback(
    (entries: Array<[number, number, string]>) => {
      if (!isSheetEditorContent(draft) || entries.length === 0) return
      let curTab: import('../artifactContent').SheetTab = draft.sheet.sheets[0]
      if (!curTab) return
      let changed = false
      for (const [r, c, raw] of entries) {
        const next = applyRawEdit(curTab, r, c, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
        if (next !== curTab) { curTab = next; changed = true }
      }
      if (!changed) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, curTab.cells)
      if (!m) return
      setDraft({ type: 'sheet', sheet: m })
    },
    [draft, setDraft],
  )

  const commitResize = useCallback(() => {
    const d = dragRef.current
    if (!d || !isSheetEditorContent(draft)) return
    const curTab = draft.sheet.sheets[0]
    if (!curTab) return
    let nextTab: import('../artifactContent').SheetTab | null = null
    if (d.kind === 'col') {
      const w = pxToColWidth(d.curPx)
      nextTab = setColWidth(curTab, d.col, w)
    } else {
      // pt -> px 1:1
      nextTab = setRowHeight(curTab, d.row, d.curPx)
    }
    if (!nextTab || nextTab === curTab) return
    const nextSheets = draft.sheet.sheets.map((s, i) => (i === 0 ? nextTab! : s))
    setDraft({ type: 'sheet', sheet: { ...draft.sheet, sheets: nextSheets } })
  }, [draft, setDraft])

  // pointermove/up on window — single commit on pointerup
  useEffect(() => {
    if (!drag) return
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current
      if (!d) return
      if (d.kind === 'col') {
        const delta = e.clientX - d.startX
        const curPx = Math.max(20, d.startPx + delta)
        setDrag({ ...d, curPx })
      } else {
        const delta = e.clientY - d.startY
        const curPx = Math.max(12, d.startPx + delta)
        setDrag({ ...d, curPx })
      }
    }
    const onUp = () => {
      commitResize()
      setDrag(null)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [drag, commitResize])

  // raw edits kept locally until blur — avoids per-keystroke Number() normalization that breaks "1." / "01"
  const [rawEdits, setRawEdits] = useState<Record<string, string>>({})
  const rawEditsRef = useRef(rawEdits)
  const applyCellsRef = useRef(applyCells)
  useEffect(() => { rawEditsRef.current = rawEdits }, [rawEdits])
  useEffect(() => { applyCellsRef.current = applyCells }, [applyCells])
  // ponytail: flush pending rawEdits on unmount / window blur so switching artifacts does not lose edits (key={artifactId} in OutputPanel is primary isolation)
  // Batch flush: accumulate all pending edits into one setDraft to avoid stale-draft overwrite
  // ponytail: double-click-to-autofit and resizing while a range is selected are not handled; upgrade when selection model exists.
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

  const cols = Array.from({ length: effectiveCols }, (_, i) => i)
  const rows = Array.from({ length: effectiveRows }, (_, i) => i)

  return (
    <div className="bp-sheet-editor">
      <div className="bp-sheet-grid" style={{ overflow: 'auto' }}>
        <table className="bp-sheet-table" style={{ borderCollapse: 'collapse', tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: 40 }} />
            {cols.map((ci) => {
              const charUnits = tab.colWidths?.[ci] ?? DEFAULT_COL_WIDTH
              let wPx = colWidthToPx(charUnits)
              if (drag && drag.kind === 'col' && drag.col === ci) wPx = drag.curPx
              return <col key={ci} style={{ width: wPx }} />
            })}
          </colgroup>
          <thead>
            <tr>
              <th className="bp-sheet-gutter" style={{ minWidth: 40 }} />
              {cols.map((ci) => {
                const charUnits = tab.colWidths?.[ci] ?? DEFAULT_COL_WIDTH
                let wPx = colWidthToPx(charUnits)
                if (drag && drag.kind === 'col' && drag.col === ci) wPx = drag.curPx
                const title = `${charUnits.toFixed(2)} chars (${wPx}px)`
                return (
                  <th key={ci} className="bp-sheet-col-head" title={title} style={{ minWidth: 20, textAlign: 'center', position: 'relative', width: wPx }}>
                    {colLetter(ci)}
                    <span
                      onPointerDown={(e) => {
                        const sPx = colWidthToPx(tab.colWidths?.[ci] ?? DEFAULT_COL_WIDTH)
                        ;(e.target as Element).setPointerCapture(e.pointerId)
                        setDrag({ kind: 'col', col: ci, startX: e.clientX, startPx: sPx, curPx: sPx })
                        e.preventDefault()
                      }}
                      style={{ position: 'absolute', right: 0, top: 0, bottom: 0, width: 6, cursor: 'col-resize', userSelect: 'none' }}
                    />
                  </th>
                )
              })}
            </tr>
          </thead>
          <tbody>
            {rows.map((ri) => {
              const pt = tab.rowHeights?.[ri]
              let hPx: number | undefined = pt != null ? pt : undefined
              if (drag && drag.kind === 'row' && drag.row === ri) hPx = drag.curPx
              return (
              <tr key={ri} style={hPx != null ? { height: hPx } : undefined}>
                <td className="bp-sheet-gutter" title={pt != null ? `${pt}pt (${hPx}px)` : undefined} style={{ textAlign: 'center', minWidth: 40, position: 'relative', height: hPx }}>
                  {ri + 1}
                  <span
                    onPointerDown={(e) => {
                      const sPx = tab.rowHeights?.[ri] ?? DEFAULT_ROW_PX
                      ;(e.target as Element).setPointerCapture(e.pointerId)
                      setDrag({ kind: 'row', row: ri, startY: e.clientY, startPx: sPx, curPx: sPx })
                      e.preventDefault()
                    }}
                    style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: 6, cursor: 'row-resize', userSelect: 'none' }}
                  />
                </td>
                {cols.map((ci) => {
                  const row = ri
                  const col = ci
                  const key = `${row}-${col}`
                  const raw = rawEdits[key]
                  const displayRow = row + 1
                  const displayCol = col + 1
                  const entry = cellIndex.get(key)
                  const formulaText = entry?.cell.formula !== undefined ? `=${entry.cell.formula}` : undefined
                  let displayValue: string
                  if (raw !== undefined) displayValue = raw
                  else if (entry?.cell.formula !== undefined) displayValue = displayMap.get(key) ?? ''
                  else displayValue = displayMap.get(key) ?? cellToString(cellMap.get(key))
                  return (
                    <td key={ci} className="bp-sheet-cell" style={{ padding: 0 }}>
                      <input
                        className="bp-sheet-input"
                        data-bp-row={displayRow}
                        data-bp-col={displayCol}
                        value={displayValue}
                        onFocus={(e) => {
                          if (raw !== undefined) return
                          if (formulaText !== undefined) {
                            const el = e.target as HTMLInputElement
                            // defer to avoid fighting controlled value
                            queueMicrotask(() => {
                              setRawEdits((prev) => ({ ...prev, [key]: formulaText }))
                            })
                            void el
                          }
                        }}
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
            )})}
          </tbody>
        </table>
      </div>
    </div>
  )
}
