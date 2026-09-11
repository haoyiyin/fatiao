import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactContent, DraftKind } from './useArtifactDraft'
import type { CellValue, SheetCell, SheetModel, SheetTab } from '../artifactContent'
import { FUNCTIONS } from './formulaFunctions'
import { parseA1 } from './formulaEval'
import { buildCellIndex, computeDisplayMap, applyRawEdit, colWidthToPx, pxToColWidth, setColWidth, setRowHeight } from './sheetCells'
import { insertRowAt, deleteRowAt, insertColAt, deleteColAt } from './sheetOps'
import { NUMBER_FORMAT_PRESETS, setBold, setItalic, setUnderline, setFillColor, setHorizontalAlignment, setNumberFormat, clearFormatting, formatCellDisplay } from './sheetStyleEdits'

interface SheetEditorProps {
  draft: ArtifactContent | null
  /** `kind` defaults to 'text' (typing burst, coalesced by the store); 'structural' = one deliberate action = one undo step. */
  setDraft: (next: ArtifactContent, kind?: DraftKind) => void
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

function shiftRef(row: number, col: number): string {
  return `${colLetter(col)}${row + 1}`
}

function tabTextAt(cells: SheetCell[], row: number, col: number): string | undefined {
  const want = shiftRef(row, col)
  const c = cells.find((x) => (x.ref ?? shiftRef(x.row, x.col)) === want)
  return c ? cellToString(c.value) : undefined
}

// Structural row/column ops live in sheetOps.ts (pure, headless-testable). They rewrite every
// formula via shiftFormula so references track the cells that moved; #REF! is kept as formula
// text and surfaces as an error at render time via formulaEval.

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
    (row: number, col: number, raw: string, kind: DraftKind = 'text') => {
      if (!isSheetEditorContent(draft)) return
      const curTab = draft.sheet.sheets[0]
      if (!curTab) return
      const nextTab = applyRawEdit(curTab, row, col, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
      if (nextTab === curTab) return
      if (applyCellToCells(curTab.cells, row, col, raw) === null) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, nextTab.cells)
      if (!m) return
      // remember what we pushed: the echo guard compares the incoming draft against it
      const key = `${row}-${col}`
      lastPushedRef.current[key] = tabTextAt(nextTab.cells, row, col)
      pushedRawRef.current[key] = raw
      setDraft({ type: 'sheet', sheet: m }, kind)
    },
    [draft, setDraft],
  )

  const applyCells = useCallback(
    (entries: Array<[number, number, string]>, kind: DraftKind = 'text') => {
      if (!isSheetEditorContent(draft) || entries.length === 0) return
      let curTab: SheetTab = draft.sheet.sheets[0]
      if (!curTab) return
      let changed = false
      for (const [r, c, raw] of entries) {
        const next = applyRawEdit(curTab, r, c, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
        if (next !== curTab) { curTab = next; changed = true }
      }
      if (!changed) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, curTab.cells)
      if (!m) return
      for (const [r, c, raw] of entries) {
        lastPushedRef.current[`${r}-${c}`] = tabTextAt(curTab.cells, r, c)
        pushedRawRef.current[`${r}-${c}`] = raw
      }
      setDraft({ type: 'sheet', sheet: m }, kind)
    },
    [draft, setDraft],
  )

  // Single structural commit path: every row/column insert-delete and every resize goes
  // through here with kind 'structural' so each lands as its own undo step.
  const commitTab = useCallback(
    (nextTab: SheetTab | null, kind: DraftKind = 'structural') => {
      if (!nextTab || !isSheetEditorContent(draft)) return
      const curTab = draft.sheet.sheets[0]
      if (!curTab || nextTab === curTab) return
      const nextSheets = draft.sheet.sheets.map((s, i) => (i === 0 ? nextTab : s))
      setDraft({ type: 'sheet', sheet: { ...draft.sheet, sheets: nextSheets } }, kind)
    },
    [draft, setDraft],
  )

  const runStructural = useCallback(
    (op: 'insertRow' | 'deleteRow' | 'insertCol' | 'deleteCol') => {
      if (!isSheetEditorContent(draft)) return
      const curTab = draft.sheet.sheets[0]
      if (!curTab) return
      const { row, col } = activeRef.current
      const nextTab =
        op === 'insertRow' ? insertRowAt(curTab, row)
          : op === 'deleteRow' ? deleteRowAt(curTab, row)
            : op === 'insertCol' ? insertColAt(curTab, col)
              : deleteColAt(curTab, col)
      commitTab(nextTab, 'structural')
    },
    [draft, commitTab],
  )

  const commitResize = useCallback(() => {
    const d = dragRef.current
    if (!d || !isSheetEditorContent(draft)) return
    const curTab = draft.sheet.sheets[0]
    if (!curTab) return
    let nextTab: SheetTab | null = null
    if (d.kind === 'col') {
      const w = pxToColWidth(d.curPx)
      nextTab = setColWidth(curTab, d.col, w)
    } else {
      // pt -> px 1:1
      nextTab = setRowHeight(curTab, d.row, d.curPx)
    }
    if (!nextTab || nextTab === curTab) return
    // A resize is one deliberate action, not typing → its own undo step ('structural').
    commitTab(nextTab, 'structural')
  }, [draft, commitTab])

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

  // raw edits kept locally for instant visuals (typing "1." shows "1." while the model already
  // holds 1). They are no longer the only path to the draft: every keystroke also pushes the model.
  const [rawEdits, setRawEdits] = useState<Record<string, string>>({})
  const rawEditsRef = useRef(rawEdits)
  const applyCellsRef = useRef(applyCells)
  // cell the caret is in — a rawEdits entry for this key is never dropped (see echo guard)
  const editingKeyRef = useRef<string | null>(null)
  // last model text this editor pushed per cell — lets the echo guard tell its own echo from an outside change
  const lastPushedRef = useRef<Record<string, string | undefined>>({})
  // last raw string pushed per cell; the flush nets skip these so they cannot double-commit
  const pushedRawRef = useRef<Record<string, string>>({})
  // last focused cell — target of the row/column insert-delete buttons
  const activeRef = useRef<{ row: number; col: number }>({ row: 0, col: 0 })
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const activeStyle = useMemo(() => {
    if (!focusedKey) return undefined
    return cellIndex.get(focusedKey)?.cell.style
  }, [cellIndex, focusedKey])

  // style change is one deliberate undo step -> 'structural'
  const applyStyle = useCallback((updater: (cell: SheetCell) => SheetCell) => {
    if (!isSheetEditorContent(draft)) return
    const curTab = draft.sheet.sheets[0]
    if (!curTab) return
    const { row, col } = activeRef.current
    const key = `${row}-${col}`
    const entry = cellIndex.get(key)
    // synthesize a cell if none exists (empty cell can still have style)
    const base: SheetCell = entry ? entry.cell : { ref: `${colLetter(col)}${row + 1}`, row, col, value: { t: 's', v: '' } }
    const nextCell = updater(base)
    let nextCells: SheetCell[]
    if (!entry && !nextCell.style) return
    if (!entry) {
      nextCells = [...curTab.cells, nextCell]
    } else if (!nextCell.style) {
      nextCells = curTab.cells.map(c => {
        let r:number|undefined,c2:number|undefined
        if(c.ref){ const pp=parseA1(c.ref); if(pp){r=pp.row;c2=pp.col} }
        if(r===undefined||c2===undefined){r=c.row;c2=c.col}
        return r===row&&c2===col ? nextCell : c
      })
    } else {
      nextCells = curTab.cells.map(c => {
        let r:number|undefined,c2:number|undefined
        if(c.ref){ const pp=parseA1(c.ref); if(pp){r=pp.row;c2=pp.col} }
        if(r===undefined||c2===undefined){r=c.row;c2=c.col}
        return r===row&&c2===col ? nextCell : c
      })
    }
    const nextTab: SheetTab = { ...curTab, cells: nextCells }
    commitTab(nextTab, 'structural')
  }, [draft, cellIndex, commitTab])

  useEffect(() => { rawEditsRef.current = rawEdits }, [rawEdits])
  useEffect(() => { applyCellsRef.current = applyCells }, [applyCells])
  // ponytail: flush pending rawEdits on unmount / window blur so switching artifacts does not lose edits (key={artifactId} in OutputPanel is primary isolation)
  // Batch flush: accumulate all pending edits into one setDraft to avoid stale-draft overwrite
  // ponytail: double-click-to-autofit and resizing while a range is selected are not handled; upgrade when selection model exists.
  useEffect(() => {
    const flushAll = () => {
      const pending = { ...rawEditsRef.current }
      const pushed = pushedRawRef.current
      const entries: Array<[number, number, string]> = []
      for (const [k, v] of Object.entries(pending)) {
        const [r, c] = k.split('-').map(Number)
        if (!Number.isFinite(r) || !Number.isFinite(c)) continue
        // already committed keystroke-by-keystroke → skip, so the safety nets never double-commit
        if (pushed[k] === v) continue
        entries.push([r, c, v])
      }
      if (entries.length) {
        applyCellsRef.current(entries, 'text')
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

  const incomingText = useCallback(
    (key: string): string | undefined => {
      const entry = cellIndex.get(key)
      return entry ? cellToString(entry.cell.value) : undefined
    },
    [cellIndex],
  )

  // Echo guard — the rule: a rawEdits entry is dropped on an incoming draft only when BOTH
  //   (a) the cell is NOT the one the caret is in (editingKeyRef), and
  //   (b) the incoming draft carries a different value for it than the one we last pushed.
  // (a) means our own per-keystroke commit — and the 900ms save / re-render it triggers — can never
  // clobber characters typed after it started; (b) means an app-level undo or re-seed, which moves a
  // cell the user is not typing in, becomes visible instead of being masked by stale local text.
  useEffect(() => {
    setRawEdits((prev) => {
      const keys = Object.keys(prev)
      if (keys.length === 0) return prev
      const editing = editingKeyRef.current
      let changed = false
      const next: Record<string, string> = {}
      for (const [k, v] of Object.entries(prev)) {
        if (k === editing) { next[k] = v; continue }
        if (incomingText(k) !== lastPushedRef.current[k]) {
          delete lastPushedRef.current[k]
          delete pushedRawRef.current[k]
          changed = true
          continue
        }
        next[k] = v
      }
      return changed ? next : prev
    })
  }, [cellIndex, incomingText])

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
      <div className="bp-sheet-toolbar" style={{ display: 'flex', gap: 4, padding: '2px 0', alignItems: 'center', flexWrap: 'wrap' }}>
        {([
          ['insertRow', locale === 'zh' ? '插入行' : 'Insert row'],
          ['deleteRow', locale === 'zh' ? '删除行' : 'Delete row'],
          ['insertCol', locale === 'zh' ? '插入列' : 'Insert column'],
          ['deleteCol', locale === 'zh' ? '删除列' : 'Delete column'],
        ] as const).map(([op, label]) => (
          <button key={op} type="button" className="ft-editor-sheet-btn" onClick={() => runStructural(op)}>
            {label}
          </button>
        ))}
        <span style={{ width: 8 }} />
        <button type="button" className="bp-sheet-style-btn" aria-label="Bold" data-active={activeStyle?.font?.bold ? 'true' : 'false'} disabled={focusedKey == null} onClick={() => applyStyle(c => setBold(c, !c.style?.font?.bold))} style={{ fontWeight: 700 }}>B</button>
        <button type="button" className="bp-sheet-style-btn" aria-label="Italic" data-active={activeStyle?.font?.italic ? 'true' : 'false'} disabled={focusedKey == null} onClick={() => applyStyle(c => setItalic(c, !c.style?.font?.italic))} style={{ fontStyle: 'italic' }}>I</button>
        <button type="button" className="bp-sheet-style-btn" aria-label="Underline" data-active={activeStyle?.font?.underline ? 'true' : 'false'} disabled={focusedKey == null} onClick={() => applyStyle(c => setUnderline(c, !c.style?.font?.underline))} style={{ textDecoration: 'underline' }}>U</button>
        <span style={{ width: 4 }} />
        <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }} aria-label="Fill color">
          {(['#FFEB3B', '#FFCDD2', '#C8E6C9', '#BBDEFB', '#FFE0B2', '#E1BEE7'] as const).map(col => (
            <button key={col} type="button" aria-label={`Fill ${col}`} data-active={activeStyle?.fill?.fgColor === col ? 'true' : 'false'} disabled={focusedKey == null} onClick={() => applyStyle(c => setFillColor(c, c.style?.fill?.fgColor === col ? null : col))} style={{ width: 18, height: 18, background: col, border: '1px solid #999', borderRadius: 2 }} />
          ))}
          <button type="button" aria-label="Clear fill" disabled={focusedKey == null} onClick={() => applyStyle(c => setFillColor(c, null))} style={{ fontSize: 11, padding: '2px 4px' }}>✕</button>
        </span>
        <span style={{ width: 4 }} />
        <span style={{ display: 'inline-flex', gap: 2 }} aria-label="Alignment">
          {(['left', 'center', 'right'] as const).map(a => (
            <button key={a} type="button" aria-label={`Align ${a}`} data-active={activeStyle?.alignment?.horizontal === a ? 'true' : 'false'} disabled={focusedKey == null} onClick={() => applyStyle(c => setHorizontalAlignment(c, c.style?.alignment?.horizontal === a ? null : a))} style={{ fontSize: 11, padding: '2px 6px' }}>{a === 'left' ? '⟵' : a === 'center' ? '⟷' : '⟶'}</button>
          ))}
        </span>
        <select aria-label="Number format" disabled={focusedKey == null} value={activeStyle?.numFmt ?? 'General'} onChange={e => { const v = e.target.value; applyStyle(c => setNumberFormat(c, v === 'General' ? null : v)) }} style={{ fontSize: 12, padding: '2px 4px' }}>
          {NUMBER_FORMAT_PRESETS.map(pr => (
            <option key={pr.code} value={pr.code}>{pr.label}</option>
          ))}
        </select>
        <button type="button" aria-label="Clear formatting" disabled={focusedKey == null} onClick={() => applyStyle(c => clearFormatting(c))} style={{ fontSize: 11, padding: '2px 6px' }}>Clear</button>
      </div>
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
                  const isFocused = focusedKey === key
                  // Excel rule: while a cell is focused (editing), show RAW value so the user edits the number, not the formatted string.
                  // The switch uses focusedKey (set onFocus, cleared onBlur) and rawEdits (which holds the in-progress keystroke).
                  // Because the focused branch reads raw ?? formulaText ?? raw value, it cannot lose an in-progress edit: the keystroke is already in rawEdits before the display recomputes.
                  let displayValue: string
                  if (isFocused) {
                    if (raw !== undefined) displayValue = raw
                    else if (formulaText !== undefined) displayValue = formulaText
                    else displayValue = cellToString(entry?.cell.value)
                  } else {
                    if (raw !== undefined) {
                      // echo guard keeps raw for the editing cell only; non-focused raw is an echo that will be dropped — but while present show it raw to avoid flash
                      displayValue = raw
                    } else if (entry?.cell.formula !== undefined) displayValue = displayMap.get(key) ?? ''
                    else displayValue = formatCellDisplay(entry?.cell.value, entry?.cell.style)
                  }
                  const st = entry?.cell.style
                  const cellFill = st?.fill?.fgColor
                  const cellAlign = st?.alignment?.horizontal
                  return (
                    <td key={ci} className="bp-sheet-cell" style={{ padding: 0, background: cellFill ?? undefined, textAlign: (cellAlign as unknown as React.CSSProperties['textAlign']) ?? undefined } as React.CSSProperties}>
                      <input
                        className="bp-sheet-input"
                        data-bp-row={displayRow}
                        data-bp-col={displayCol}
                        value={displayValue}
                        onFocus={(e) => {
                          editingKeyRef.current = key
                          activeRef.current = { row, col }
                          setFocusedKey(key)
                          if (raw !== undefined) return
                          if (formulaText !== undefined) {
                            const el = e.target as HTMLInputElement
                            queueMicrotask(() => {
                              setRawEdits((prev) => ({ ...prev, [key]: formulaText }))
                            })
                            void el
                          }
                        }}
                        onChange={(e) => {
                          const next = e.target.value
                          setRawEdits((prev) => ({ ...prev, [key]: next }))
                          updateCell(row, col, next, 'text')
                        }}
                        onBlur={(e) => {
                          const nextRaw = e.target.value
                          if (editingKeyRef.current === key) editingKeyRef.current = null
                          setFocusedKey(k => k === key ? null : k)
                          delete lastPushedRef.current[key]
                          delete pushedRawRef.current[key]
                          setRawEdits((prev) => {
                            const n = { ...prev }
                            delete n[key]
                            return n
                          })
                          updateCell(row, col, nextRaw, 'text')
                        }}
                        style={{
                          width: '100%',
                          boxSizing: 'border-box',
                          border: '1px solid #ddd',
                          padding: '4px 6px',
                          fontWeight: st?.font?.bold ? 700 : undefined,
                          fontStyle: st?.font?.italic ? 'italic' : undefined,
                          textDecoration: [st?.font?.underline ? 'underline' : '', st?.font?.strike ? 'line-through' : ''].filter(Boolean).join(' ') || undefined,
                          background: cellFill ?? undefined,
                          textAlign: (cellAlign === 'left' ? 'left' : cellAlign === 'center' ? 'center' : cellAlign === 'right' ? 'right' : undefined) as React.CSSProperties['textAlign'],
                        }}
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
