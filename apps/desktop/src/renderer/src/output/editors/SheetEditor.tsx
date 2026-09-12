import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ArtifactContent, DraftKind } from './useArtifactDraft'
import type { CellValue, SheetCell, SheetModel, SheetTab } from '../artifactContent'
import { FUNCTIONS } from './formulaFunctions'
import { parseA1 } from './formulaEval'
import { buildCellIndex, computeDisplayMap, applyRawEdit, colWidthToPx, pxToColWidth, setColWidth, setRowHeight } from './sheetCells'
import { insertRowAt, deleteRowAt, insertColAt, deleteColAt } from './sheetOps'
import { NUMBER_FORMAT_PRESETS, setBold, setItalic, setUnderline, setFillColor, setHorizontalAlignment, setNumberFormat, clearFormatting, formatCellDisplay, readableTextColor } from './sheetStyleEdits'
import { addSheet, renameSheet, deleteSheet, getActiveSheet, getSheetNames, sheetDirtyState } from './sheetTabs'
import { isNavKey, nextCell } from './sheetNav'

interface SheetEditorProps {
  draft: ArtifactContent | null
  /** Last saved content for dirty compare; when absent SheetEditor falls back to its first-seen snapshot. */
  savedDraft?: ArtifactContent | null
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
  if (!v) return ''
  if (v.t === 'e') return v.v ?? '' // Excel's error text (#REF!…) when the model kept it; blank for legacy models
  if (v.t === 'n') return String(v.v)
  if (v.t === 'b') return String(v.v)
  return v.v
}

const DEFAULT_COL_WIDTH = 8.43
const DEFAULT_COL_PX = 64 // colWidthToPx(8.43)
const DEFAULT_ROW_PX = 21
// Fixed gutter (row-number) column width in px; frozen-column sticky-left offsets are computed
// from this plus the deterministic column widths below.
const GUTTER_PX = 40

function shiftRef(row: number, col: number): string {
  return `${colLetter(col)}${row + 1}`
}

function tabTextAt(cells: SheetCell[], row: number, col: number): string | undefined {
  const want = shiftRef(row, col)
  const c = cells.find((x) => (x.ref ?? shiftRef(x.row, x.col)) === want)
  return c ? cellToString(c.value) : undefined
}

// Resolve active index: clamp to valid range, default 0. Does not index sheets directly.
function resolveActiveIndex(model: SheetModel | undefined, idx: number): number {
  if (!model || model.sheets.length === 0) return 0
  if (Number.isInteger(idx) && idx >= 0 && idx < model.sheets.length) return idx
  return 0
}

// Structural row/column ops live in sheetOps.ts (pure, headless-testable). They rewrite every
// formula via shiftFormula so references track the cells that moved; #REF! is kept as formula
// text and surfaces as an error at render time via formulaEval.

export default function SheetEditor({ draft, savedDraft, setDraft, locale }: SheetEditorProps): JSX.Element {
  const sheetModel = isSheetEditorContent(draft) ? draft.sheet : undefined
  const savedSheetModel = isSheetEditorContent(savedDraft ?? null) ? (savedDraft as { type: 'sheet'; sheet: SheetModel }).sheet : undefined

  // Active sheet index: local UI state, clamped on model change
  const [activeIdx, setActiveIdx] = useState(0)
  const activeIdxRef = useRef(activeIdx)
  useEffect(() => { activeIdxRef.current = activeIdx }, [activeIdx])

  // Clamp activeIdx when sheet count changes
  useEffect(() => {
    if (!sheetModel) return
    const n = sheetModel.sheets.length
    if (n === 0) return
    if (activeIdx >= n) setActiveIdx(n - 1)
    if (activeIdx < 0) setActiveIdx(0)
  }, [sheetModel, activeIdx])

  const safeIdx = resolveActiveIndex(sheetModel, activeIdx)
  // Use module helpers, not direct index access
  const tab: SheetTab | undefined = sheetModel ? getActiveSheet(sheetModel, safeIdx) : undefined
  const displayNames = sheetModel ? getSheetNames(sheetModel) : []

  const cells = tab?.cells ?? []
  const maxRow = tab?.maxRow ?? 0
  const maxCol = tab?.maxCol ?? 0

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

  // Tab strip state
  const [renamingIdx, setRenamingIdx] = useState<number | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [tabMsg, setTabMsg] = useState<string | null>(null)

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

  function nextModelForApply(d: { type: 'sheet'; sheet: SheetModel }, cells: SheetCell[], idx: number): SheetModel | null {
    const curTab = d.sheet.sheets[idx]
    if (!curTab) return null
    const nextTab = { ...curTab, cells }
    const nextSheets = d.sheet.sheets.map((s, i) => (i === idx ? nextTab : s))
    return { ...d.sheet, sheets: nextSheets }
  }

  const updateCell = useCallback(
    (row: number, col: number, raw: string, kind: DraftKind = 'text') => {
      if (!isSheetEditorContent(draft)) return
      const idx = activeIdxRef.current
      const curTab = getActiveSheet(draft.sheet, idx)
      if (!curTab) return
      const nextTab = applyRawEdit(curTab, row, col, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
      if (nextTab === curTab) return
      if (applyCellToCells(curTab.cells, row, col, raw) === null) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, nextTab.cells, idx)
      if (!m) return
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
      const idx = activeIdxRef.current
      let curTab: SheetTab | undefined = getActiveSheet(draft.sheet, idx)
      if (!curTab) return
      let changed = false
      for (const [r, c, raw] of entries) {
        const next = applyRawEdit(curTab, r, c, raw, FUNCTIONS as unknown as Record<string, (...args: unknown[]) => unknown>)
        if (next !== curTab) { curTab = next; changed = true }
      }
      if (!changed) return
      const m = nextModelForApply(draft as { type: 'sheet'; sheet: SheetModel }, curTab.cells, idx)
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
      const idx = activeIdxRef.current
      const curTab = getActiveSheet(draft.sheet, idx)
      if (!curTab || nextTab === curTab) return
      const nextSheets = draft.sheet.sheets.map((s, i) => (i === idx ? nextTab : s))
      setDraft({ type: 'sheet', sheet: { ...draft.sheet, sheets: nextSheets } }, kind)
    },
    [draft, setDraft],
  )

  const runStructural = useCallback(
    (op: 'insertRow' | 'deleteRow' | 'insertCol' | 'deleteCol') => {
      if (!isSheetEditorContent(draft)) return
      const idx = activeIdxRef.current
      const curTab = getActiveSheet(draft.sheet, idx)
      if (!curTab) return
      // Deleting the row/column the sticky focus points at takes the target with it (cells
      // below/right shift into its place): clear the active cell instead of formatting whatever
      // moved in. Only deletes invalidate it — inserts keep the same address.
      if (op === 'deleteRow' || op === 'deleteCol') setFocusedKey(null)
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
    const idx = activeIdxRef.current
    const curTab = getActiveSheet(draft.sheet, idx)
    if (!curTab) return
    let nextTab: SheetTab | null = null
    if (d.kind === 'col') {
      const w = pxToColWidth(d.curPx)
      nextTab = setColWidth(curTab, d.col, w)
    } else {
      nextTab = setRowHeight(curTab, d.row, d.curPx)
    }
    if (!nextTab || nextTab === curTab) return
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

  // raw edits kept locally for instant visuals
  const [rawEdits, setRawEdits] = useState<Record<string, string>>({})
  const rawEditsRef = useRef(rawEdits)
  const applyCellsRef = useRef(applyCells)
  const editingKeyRef = useRef<string | null>(null)
  const editOriginRawRef = useRef<string | null>(null)
  const lastPushedRef = useRef<Record<string, string | undefined>>({})
  const pushedRawRef = useRef<Record<string, string>>({})
  const activeRef = useRef<{ row: number; col: number }>({ row: 0, col: 0 })
  // Active cell (sticky focus): set on cell focus and NOT cleared on plain blur — a toolbar click
  // must not lose the target cell. It resets only when the target stops existing: sheet switch /
  // add / delete go through flushPendingForSwitch, deleting the target row or column clears it in
  // runStructural, and the range guard below covers model changes that shrink the grid (undo,
  // agent edits).
  const [focusedKey, setFocusedKey] = useState<string | null>(null)
  const activeStyle = useMemo(() => {
    if (!focusedKey) return undefined
    return cellIndex.get(focusedKey)?.cell.style
  }, [cellIndex, focusedKey])

  // Sticky focus survives only while the cell it names is inside the rendered grid.
  useEffect(() => {
    if (focusedKey == null) return
    const [r, c] = focusedKey.split('-').map(Number)
    if (!Number.isFinite(r) || !Number.isFinite(c) || r < 0 || c < 0 || r >= effectiveRows || c >= effectiveCols) {
      setFocusedKey(null)
    }
  }, [focusedKey, effectiveRows, effectiveCols])

  const applyStyle = useCallback((updater: (cell: SheetCell) => SheetCell) => {
    if (!isSheetEditorContent(draft)) return
    const idx = activeIdxRef.current
    const curTab = getActiveSheet(draft.sheet, idx)
    if (!curTab) return
    // Target cell comes from the SAME source the toolbar gate reads (focusedKey). Deriving it from a
    // second variable (activeRef) let the gate read "enabled" while the target had already moved —
    // e.g. a structural delete that cleared one and not the other. The structural buttons keep using
    // activeRef as their insertion anchor, which is a different question (where to insert, not where
    // to format).
    const [fRow, fCol] = (focusedKey ?? '').split('-')
    const row = Number(fRow)
    const col = Number(fCol)
    if (!Number.isFinite(row) || !Number.isFinite(col)) return
    const key = `${row}-${col}`
    const entry = cellIndex.get(key)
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
  }, [draft, cellIndex, commitTab, focusedKey])

  // Sticky focus (bug fix): clicking a toolbar control used to blur the cell input, which cleared
  // focusedKey and re-rendered every style control as disabled — so only the structural buttons
  // (which have no disabled gate) worked. Style buttons now preventDefault on mousedown, so the
  // click lands while the cell keeps DOM focus. The number-format dropdown is deliberately NOT
  // wired: a native dropdown needs the default mousedown to open, and it stays usable because
  // focusedKey is sticky (blur no longer clears it).
  const keepCellFocus = (e: React.MouseEvent) => e.preventDefault()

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

  // Flush pending edits before switching sheets — pending keystroke must not land on new sheet
  const flushPendingForSwitch = useCallback(() => {
    const pending = { ...rawEditsRef.current }
    const pushed = pushedRawRef.current
    const entries: Array<[number, number, string]> = []
    for (const [k, v] of Object.entries(pending)) {
      const [r, c] = k.split('-').map(Number)
      if (!Number.isFinite(r) || !Number.isFinite(c)) continue
      if (pushed[k] === v) continue
      entries.push([r, c, v])
    }
    if (entries.length) {
      applyCellsRef.current(entries, 'text')
      setRawEdits({})
    }
    // Clear focus that belonged to previous sheet
    editingKeyRef.current = null
    setFocusedKey(null)
    activeRef.current = { row: 0, col: 0 }
  }, [])

  // Dirty: per-tab • via sheetDirtyState. Prefer savedDraft (the last persisted model);
  // fall back to first-seen snapshot so • still shows when savedDraft is not wired.
  const firstSeenRef = useRef<SheetModel | undefined>(undefined)
  const firstSeenJsonRef = useRef<string | null>(null)
  useEffect(() => {
    if (!sheetModel) return
    if (firstSeenJsonRef.current !== null) return
    firstSeenJsonRef.current = JSON.stringify(sheetModel)
    if (!savedSheetModel) firstSeenRef.current = JSON.parse(firstSeenJsonRef.current)
  }, [sheetModel, savedSheetModel])
  const effectiveSaved = savedSheetModel ?? firstSeenRef.current
  const dirtyFlags = useMemo(() => {
    if (!sheetModel) return [] as boolean[]
    if (!effectiveSaved) return sheetModel.sheets.map(() => false)
    return sheetDirtyState(sheetModel, effectiveSaved)
  }, [sheetModel, effectiveSaved])

  const handleAddSheet = useCallback(() => {
    if (!isSheetEditorContent(draft)) return
    flushPendingForSwitch()
    const next = addSheet(draft.sheet)
    // active should be the new sheet
    setActiveIdx(next.sheets.length - 1)
    setDraft({ type: 'sheet', sheet: next }, 'structural')
  }, [draft, setDraft, flushPendingForSwitch])

  const handleDeleteSheet = useCallback((idx: number) => {
    if (!isSheetEditorContent(draft)) return
    const before = draft.sheet.sheets.length
    if (before <= 1) {
      setTabMsg(locale === 'zh' ? '至少保留一个工作表' : 'At least one sheet required')
      return
    }
    flushPendingForSwitch()
    const next = deleteSheet(draft.sheet, idx)
    if (next === draft.sheet) {
      setTabMsg(locale === 'zh' ? '无法删除工作表' : 'Cannot delete sheet')
      return
    }
    // Adjust active index
    const cur = activeIdxRef.current
    let newActive = cur
    if (idx < cur) newActive = cur - 1
    else if (idx === cur) newActive = Math.min(cur, next.sheets.length - 1)
    setActiveIdx(Math.max(0, newActive))
    setDraft({ type: 'sheet', sheet: next }, 'structural')
  }, [draft, setDraft, locale, flushPendingForSwitch])

  const handleRenameCommit = useCallback(() => {
    if (renamingIdx == null || !isSheetEditorContent(draft)) { setRenamingIdx(null); return }
    const idx = renamingIdx
    const raw = renameDraft
    const trimmed = raw.trim()
    if (trimmed === '') {
      setTabMsg(locale === 'zh' ? '名称不能为空' : 'Name cannot be empty')
      setRenamingIdx(null)
      return
    }
    const next = renameSheet(draft.sheet, idx, trimmed)
    if (next === draft.sheet) {
      // Could be duplicate or invalid — check if duplicate
      const dup = draft.sheet.sheets.some((s, i) => i !== idx && s.name === trimmed)
      if (dup) {
        setTabMsg(locale === 'zh' ? '名称已存在' : 'Name already exists')
      } else {
        setTabMsg(locale === 'zh' ? '重命名失败' : 'Rename failed')
      }
      setRenamingIdx(null)
      return
    }
    setRenamingIdx(null)
    setDraft({ type: 'sheet', sheet: next }, 'structural')
  }, [draft, setDraft, renamingIdx, renameDraft, locale])

  const handleSwitchSheet = useCallback((idx: number) => {
    if (idx === activeIdxRef.current) return
    flushPendingForSwitch()
    setActiveIdx(idx)
  }, [flushPendingForSwitch])

  const incomingText = useCallback(
    (key: string): string | undefined => {
      const entry = cellIndex.get(key)
      return entry ? cellToString(entry.cell.value) : undefined
    },
    [cellIndex],
  )

  // Echo guard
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

  // Frozen-pane display metrics. frozenRows/frozenCols are 0-based counts parsed from the
  // worksheet <pane>; the editor is display-only and never offers freeze/unfreeze authoring.
  // Sticky offsets need the *rendered* header/row heights (rows are auto-height when rowHeights
  // is absent), so we measure after layout instead of guessing pixels. Column widths are fixed
  // by table-layout so frozen-column offsets are computed directly from colPx.
  const gridRef = useRef<HTMLDivElement | null>(null)
  const [headerH, setHeaderH] = useState(0)
  const [frozenRowHeights, setFrozenRowHeights] = useState<number[]>([])

  // Move focus to the cell at (row, col): queries the rendered input by its 1-based
  // data-bp-row/data-bp-col and selects its content so typing replaces it (spreadsheet feel).
  const focusCell = useCallback((row: number, col: number) => {
    const grid = gridRef.current
    if (!grid) return
    const input = grid.querySelector(`input[data-bp-row="${row + 1}"][data-bp-col="${col + 1}"]`)
    if (input instanceof HTMLInputElement) {
      input.focus()
      input.select()
    }
  }, [])
  useLayoutEffect(() => {
    const grid = gridRef.current
    if (!grid || !tab) return
    const fr = Math.max(0, Math.floor(tab.frozenRows ?? 0))
    const theadTr = grid.querySelector('thead tr')
    const headerHeight = theadTr instanceof HTMLElement ? theadTr.getBoundingClientRect().height : 0
    const tbodyTrs = grid.querySelectorAll('tbody tr')
    const heights: number[] = []
    for (let i = 0; i < fr; i++) {
      const tr = tbodyTrs[i]
      heights.push(tr instanceof HTMLElement ? tr.getBoundingClientRect().height : DEFAULT_ROW_PX)
    }
    setHeaderH((p) => (Math.abs(p - headerHeight) < 0.5 ? p : headerHeight))
    setFrozenRowHeights((p) => (p.length === heights.length && p.every((v, i) => v === heights[i]) ? p : heights))
  }, [tab, drag])

  // ponytail: reorder via drag not implemented (requires drag framework); use move-left/right buttons when needed.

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

  // Display-only frozen panes: clamp the parsed counts to the rendered grid, then compute
  // deterministic column widths and cumulative sticky offsets.
  // ponytail: frozen panes are display-only — no freeze/unfreeze authoring controls; upgrade when
  // users need to create/adjust frozen rows/cols from the editor.
  const frozenRows = Math.max(0, Math.floor(tab.frozenRows ?? 0))
  const frozenCols = Math.max(0, Math.floor(tab.frozenCols ?? 0))
  const frzRows = Math.min(frozenRows, rows.length)
  const frzCols = Math.min(frozenCols, cols.length)
  const colPx: number[] = cols.map((ci) => {
    const charUnits = tab.colWidths?.[ci] ?? DEFAULT_COL_WIDTH
    let wPx = colWidthToPx(charUnits)
    if (drag && drag.kind === 'col' && drag.col === ci) wPx = drag.curPx
    return wPx
  })
  const frozenColLeft = (ci: number): number => {
    let acc = GUTTER_PX
    for (let i = 0; i < ci; i++) acc += colPx[i] ?? DEFAULT_COL_PX
    return acc
  }
  const frozenRowTop = (ri: number): number => {
    let acc = headerH
    for (let i = 0; i < ri; i++) acc += frozenRowHeights[i] ?? DEFAULT_ROW_PX
    return acc
  }

  return (
    <div className="bp-sheet-editor">
      {/* Tab strip */}
      <div className="bp-sheet-tabs" role="tablist" style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '4px 4px 0', borderBottom: 'var(--ft-border-strong)', flexWrap: 'wrap' }}>
        {sheetModel!.sheets.map((s, i) => {
          const label = displayNames[i] ?? s.name
          const isActive = i === safeIdx
          const isDirty = dirtyFlags[i] ?? false
          const isRenaming = renamingIdx === i
          return (
            <div key={i} role="tab" aria-selected={isActive} data-active={isActive ? 'true' : 'false'} className="bp-sheet-tab" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '4px 8px', borderRadius: '6px 6px 0 0', border: isActive ? 'var(--ft-border-strong)' : '1px solid transparent', borderBottom: isActive ? '1px solid var(--ft-bg-surface)' : '1px solid transparent', background: isActive ? 'var(--ft-bg-surface)' : 'var(--ft-bg-hover)', cursor: 'pointer', fontSize: 12, marginBottom: -1, position: 'relative' }}>
              {isRenaming ? (
                <input
                  autoFocus
                  value={renameDraft}
                  onChange={e => setRenameDraft(e.target.value)}
                  onBlur={handleRenameCommit}
                  onKeyDown={e => { if (e.key === 'Enter') handleRenameCommit(); if (e.key === 'Escape') setRenamingIdx(null) }}
                  style={{ width: 90, fontSize: 12, padding: '1px 4px', border: '1px solid var(--ft-focus)', borderRadius: 3 }}
                />
              ) : (
                <span
                  onClick={() => handleSwitchSheet(i)}
                  onDoubleClick={() => { setRenamingIdx(i); setRenameDraft(label) }}
                  title={locale === 'zh' ? '双击重命名' : 'Double-click to rename'}
                  style={{ maxWidth: 100, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: isActive ? 600 : 400 }}
                >
                  {label}{isDirty ? ' •' : ''}
                </span>
              )}
              {!isRenaming && sheetModel!.sheets.length > 1 && (
                <button
                  type="button"
                  aria-label={locale === 'zh' ? `删除 ${label}` : `Delete ${label}`}
                  onClick={(e) => { e.stopPropagation(); handleDeleteSheet(i) }}
                  style={{ border: 'none', background: 'transparent', cursor: 'pointer', padding: '0 2px', fontSize: 12, lineHeight: 1, color: 'var(--ft-text-muted)' }}
                >
                  ×
                </button>
              )}
            </div>
          )
        })}
        <button type="button" aria-label={locale === 'zh' ? '添加工作表' : 'Add sheet'} onClick={handleAddSheet} style={{ border: '1px dashed var(--ft-text-muted)', background: 'var(--ft-bg-surface)', cursor: 'pointer', padding: '4px 8px', borderRadius: 6, fontSize: 12 }}>+</button>
        {tabMsg && <span role="status" style={{ marginLeft: 8, fontSize: 11, color: '#dc2626' }}>{tabMsg}</span>}
      </div>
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
        <button type="button" className="bp-sheet-style-btn" aria-label="Bold" data-active={activeStyle?.font?.bold ? 'true' : 'false'} disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setBold(c, !c.style?.font?.bold))} style={{ fontWeight: 700 }}>B</button>
        <button type="button" className="bp-sheet-style-btn" aria-label="Italic" data-active={activeStyle?.font?.italic ? 'true' : 'false'} disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setItalic(c, !c.style?.font?.italic))} style={{ fontStyle: 'italic' }}>I</button>
        <button type="button" className="bp-sheet-style-btn" aria-label="Underline" data-active={activeStyle?.font?.underline ? 'true' : 'false'} disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setUnderline(c, !c.style?.font?.underline))} style={{ textDecoration: 'underline' }}>U</button>
        <span style={{ width: 4 }} />
        <span style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }} aria-label="Fill color">
          {(['#FFEB3B', '#FFCDD2', '#C8E6C9', '#BBDEFB', '#FFE0B2', '#E1BEE7'] as const).map(col => (
            <button key={col} type="button" aria-label={`Fill ${col}`} data-active={activeStyle?.fill?.fgColor === col ? 'true' : 'false'} disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setFillColor(c, c.style?.fill?.fgColor === col ? null : col))} style={{ width: 18, height: 18, background: col, border: '1px solid #999', borderRadius: 2 }} />
          ))}
          <button type="button" aria-label="Clear fill" disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setFillColor(c, null))} style={{ fontSize: 11, padding: '2px 4px' }}>✕</button>
        </span>
        <span style={{ width: 4 }} />
        <span style={{ display: 'inline-flex', gap: 2 }} aria-label="Alignment">
          {(['left', 'center', 'right'] as const).map(a => (
            <button key={a} type="button" aria-label={`Align ${a}`} data-active={activeStyle?.alignment?.horizontal === a ? 'true' : 'false'} disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => setHorizontalAlignment(c, c.style?.alignment?.horizontal === a ? null : a))} style={{ fontSize: 11, padding: '2px 6px' }}>{a === 'left' ? '⟵' : a === 'center' ? '⟷' : '⟶'}</button>
          ))}
        </span>
        <select aria-label="Number format" disabled={focusedKey == null} value={activeStyle?.numFmt ?? 'General'} onChange={e => { const v = e.target.value; applyStyle(c => setNumberFormat(c, v === 'General' ? null : v)) }} style={{ fontSize: 12, padding: '2px 4px' }}>
          {NUMBER_FORMAT_PRESETS.map(pr => (
            <option key={pr.code} value={pr.code}>{pr.label}</option>
          ))}
        </select>
        <button type="button" aria-label="Clear formatting" disabled={focusedKey == null} onMouseDown={keepCellFocus} onClick={() => applyStyle(c => clearFormatting(c))} style={{ fontSize: 11, padding: '2px 6px' }}>Clear</button>
      </div>
      <div className="bp-sheet-grid" ref={gridRef} style={{ overflow: 'auto' }}>
        <table className="bp-sheet-table" style={{ borderCollapse: 'collapse', tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: GUTTER_PX }} />
            {cols.map((ci) => <col key={ci} style={{ width: colPx[ci] }} />)}
          </colgroup>
          <thead>
            <tr>
              <th className="bp-sheet-gutter" style={{ minWidth: GUTTER_PX, position: 'sticky', top: 0, left: 0, zIndex: 4 }} />
              {cols.map((ci) => {
                const charUnits = tab.colWidths?.[ci] ?? DEFAULT_COL_WIDTH
                const wPx = colPx[ci]
                const title = `${charUnits.toFixed(2)} chars (${wPx}px)`
                const isFrozenCol = ci < frzCols
                return (
                  <th key={ci} className="bp-sheet-col-head" title={title} style={{ minWidth: 20, textAlign: 'center', position: 'sticky', top: 0, left: isFrozenCol ? frozenColLeft(ci) : undefined, zIndex: isFrozenCol ? 3 : 1, width: wPx }}>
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
                <td className="bp-sheet-gutter" title={pt != null ? `${pt}pt (${hPx}px)` : undefined} style={{ textAlign: 'center', minWidth: GUTTER_PX, position: 'sticky', left: 0, top: ri < frzRows ? frozenRowTop(ri) : undefined, zIndex: ri < frzRows ? 2 : 1, height: hPx }}>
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
                  const formulaText = entry?.cell.formula !== undefined ? `=${entry.cell.formula.replace(/^=/, '')}` : undefined
                  const isFocused = focusedKey === key
                  // Excel rule: while a cell is focused (editing), show RAW value so the user edits the number, not the formatted string.
                  // Because the focused branch reads raw ?? formulaText ?? raw value, it cannot lose an in-progress edit: the keystroke is already in rawEdits before the display recomputes.
                  let displayValue: string
                  if (isFocused) {
                    if (raw !== undefined) displayValue = raw
                    else if (formulaText !== undefined) displayValue = formulaText
                    else displayValue = cellToString(entry?.cell.value)
                  } else {
                    if (raw !== undefined) {
                      displayValue = raw
                    } else if (entry?.cell.formula !== undefined) displayValue = displayMap.get(key) ?? ''
                    else displayValue = formatCellDisplay(entry?.cell.value, entry?.cell.style)
                  }
                  const st = entry?.cell.style
                  const cellFill = st?.fill?.fgColor
                  // Filled cells choose their own text colour (see readableTextColor): the theme's
                  // --ft-text is white in dark mode, which made light fills white-on-white. An
                  // explicit font colour from the file wins over the contrast choice.
                  const cellText = st?.font?.color ?? readableTextColor(cellFill)
                  const cellAlign = st?.alignment?.horizontal
                  const isFrozenRow = ri < frzRows
                  const isFrozenCol = ci < frzCols
                  return (
                    <td key={ci} className="bp-sheet-cell" style={{ padding: 0, background: cellFill ?? undefined, color: cellText, textAlign: (cellAlign as unknown as React.CSSProperties['textAlign']) ?? undefined, position: isFrozenRow || isFrozenCol ? 'sticky' : undefined, top: isFrozenRow ? frozenRowTop(ri) : undefined, left: isFrozenCol ? frozenColLeft(ci) : undefined, zIndex: isFrozenRow && isFrozenCol ? 2 : isFrozenRow || isFrozenCol ? 1 : undefined } as React.CSSProperties}>
                      <input
                        className="bp-sheet-input"
                        data-bp-row={displayRow}
                        data-bp-col={displayCol}
                        value={displayValue}
                        onFocus={(e) => {
                          editingKeyRef.current = key
                          activeRef.current = { row, col }
                          setFocusedKey(key)
                          // Capture the committed raw value so Escape can cancel the edit back to it.
                          editOriginRawRef.current = raw ?? formulaText ?? cellToString(entry?.cell.value)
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
                          editOriginRawRef.current = null
                          // Sticky focus: blur does not clear focusedKey (toolbar clicks blur the cell);
                          // only sheet switch / row-column delete / grid shrink reset it.
                          delete lastPushedRef.current[key]
                          delete pushedRawRef.current[key]
                          setRawEdits((prev) => {
                            const n = { ...prev }
                            delete n[key]
                            return n
                          })
                          updateCell(row, col, nextRaw, 'text')
                        }}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') {
                            // Cancel the in-progress edit: restore the committed value (captured on
                            // focus) rather than committing the typed text, and drop the raw buffer.
                            e.preventDefault()
                            const origin = editOriginRawRef.current
                            if (origin != null) {
                              updateCell(row, col, origin, 'text')
                            }
                            setRawEdits((prev) => {
                              const n = { ...prev }
                              delete n[key]
                              return n
                            })
                            delete lastPushedRef.current[key]
                            delete pushedRawRef.current[key]
                            editOriginRawRef.current = null
                            const inputEl = e.target as HTMLInputElement
                            inputEl.select()
                            return
                          }
                          if (isNavKey(e.key)) {
                            // Spreadsheet navigation: move focus one cell; the current edit is
                            // committed by this input's onBlur, so no keystroke is lost.
                            e.preventDefault()
                            const next = nextCell(row, col, { rows: effectiveRows, cols: effectiveCols }, e.key, e.shiftKey)
                            focusCell(next.row, next.col)
                          }
                        }}
                        style={{
                          width: '100%',
                          boxSizing: 'border-box',
                          // border comes from .bp-sheet-input CSS (transparent idle, focus ring on
                          // focus); the grid line is the theme-driven td border, so no hardcoded
                          // light-mode #ddd here (it was the only grid line visible in dark mode).
                          padding: '4px 6px',
                          fontWeight: st?.font?.bold ? 700 : undefined,
                          fontStyle: st?.font?.italic ? 'italic' : undefined,
                          textDecoration: [st?.font?.underline ? 'underline' : '', st?.font?.strike ? 'line-through' : ''].filter(Boolean).join(' ') || undefined,
                          background: cellFill ?? undefined,
                          color: cellText,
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
