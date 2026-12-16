import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SheetModel, SheetTab } from '@fatiao/shared'
import type { ArtifactContent } from './useArtifactDraft'
import {
  parseTsv,
  serializeTsv,
  getRegion,
  setRegion,
  insertRowAt,
  deleteRowAt,
  insertColAt,
  deleteColAt,
  moveRowAt,
  moveColAt,
  editSeedFromKey,
  shouldTakeGridFocus,
  gridFromDraft,
  draftFromGrid,
  type CsvGrid,
} from './csvModel'
// Full-workbook (`type:'sheet'`) view layer: one worksheet tab ⇄ the CsvGrid the
// editor already knows how to render/edit. Kept in sheetModelView.ts so the
// translation is unit-tested without a DOM.
import { tabToGrid, gridToTab, tabNames, pickTab, replaceTab, clampTabIndex, colLetter } from './sheetModelView'
import { isNavKey, nextCell } from './sheetNav'

interface Props {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
  /**
   * Which worksheet the editor shows for `type:'sheet'` drafts. Owned by the
   * shell (together with the export menu, which must name the SAME sheet), so
   * the editor only reports selection changes upward via `onSelectSheet`.
   */
  activeSheetIndex?: number
  onSelectSheet?: (index: number) => void
  /**
   * #158: set by the shell's `case 'file'` branch ONLY, when a `.csv`/`.xlsx` file card is
   * genuinely NOT a spreadsheet draft (over the 2000-row cap, or never parsed). Its presence
   * is what turns the error face into the informational one — see `sheetFallbackKind`.
   */
  fileNotice?: { name: string; rows?: number; limit: number }
}

/** Legacy two-array spreadsheet shape. */
function isSpreadsheetDraft(c: ArtifactContent | null): c is Extract<ArtifactContent, { type: 'spreadsheet' }> {
  return c != null && (c as { type?: string }).type === 'spreadsheet'
}

/** Full-workbook shape: `{ type:'sheet'; sheet: SheetModel }` (every worksheet kept). */
type SheetArtifact = Extract<ArtifactContent, { type: 'sheet' }>
function isSheetModelDraft(c: ArtifactContent | null): c is SheetArtifact {
  if (c == null || (c as { type?: string }).type !== 'sheet') return false
  const s = (c as { sheet?: unknown }).sheet
  return s != null && typeof s === 'object'
}

/**
 * #158: what the card actually is, not just "the draft failed to load".
 *
 * `ArtifactEditorShell` routes `file` + `.csv` here too, and a `.csv` over the 2000-row cap
 * lands as a `file` card on purpose (the original bytes are kept, nothing is truncated).
 * Rendering the "Cannot load sheet" error face for that is a lie: nothing is broken, the
 * editor simply has no sheet to show. So the component branches on this ONE decision:
 *  - `'sheet'`      → render the grid (a real spreadsheet/sheet draft);
 *  - `'file'`       → informational face (file name, kept as the original file, row reason);
 *  - `'unreadable'` → the true error face (a `spreadsheet` artifact whose draft IS corrupt).
 * Pure + dependency-free so a node selfcheck can pin it without a DOM.
 */
export type SheetFallbackKind = 'sheet' | 'file' | 'unreadable'

export interface CsvFileNotice {
  /** Source file name shown on the informational face (e.g. `report.csv`). */
  name: string
  /** Rows found in the file, header included — absent when the count is not known. */
  rows?: number
  /** The row cap the file broke (2000 total rows, header included). */
  limit: number
}

export function sheetFallbackKind(
  draft: ArtifactContent | null,
  fileNotice?: CsvFileNotice | null,
): SheetFallbackKind {
  if (isSpreadsheetDraft(draft) || isSheetModelDraft(draft)) return 'sheet'
  // A `file`-format card carrying its own reason is a deliberate downgrade, not a failure.
  if (fileNotice) return 'file'
  return 'unreadable'
}

/**
 * The two faces a non-grid card can show. A separate component so CsvEditor's hook order is
 * untouched (the early return still happens AFTER every hook, as before).
 *  - `file`       → informational: a deliberate downgrade, the original file is intact;
 *  - `unreadable` → the true error face for a corrupt `spreadsheet` artifact.
 * The download/open affordance already lives in the shell's file-card header — this panel
 * only explains why there is no grid, it never adds an export path.
 */
function SheetFallbackNotice({
  kind,
  locale,
  notice,
}: {
  kind: Exclude<SheetFallbackKind, 'sheet'>
  locale: string
  notice?: CsvFileNotice
}): JSX.Element {
  const zh = locale === 'zh'
  if (kind === 'file' && notice) {
    const rowsLine =
      typeof notice.rows === 'number'
        ? zh
          ? `${notice.rows} 行（含表头），超过上限 ${notice.limit} 行`
          : `${notice.rows} rows including the header, over the ${notice.limit}-row limit`
        : zh
          ? `超过上限 ${notice.limit} 行`
          : `Over the ${notice.limit}-row limit`
    return (
      <div className="ft-editor-sheet-empty ft-editor-sheet-file-notice" role="status">
        <div className="ft-editor-sheet-file-notice-name" title={notice.name}>
          {notice.name}
        </div>
        <div>{zh ? '已按原文件保留' : 'Kept as the original file'}</div>
        <div className="ft-editor-sheet-file-notice-reason">{rowsLine}</div>
      </div>
    )
  }
  return (
    <div className="ft-editor-sheet-empty">
      <span>{zh?'无法加载表格':'Cannot load sheet'}</span>
    </div>
  )
}

export default function CsvEditor({ draft, setDraft, locale, activeSheetIndex, onSelectSheet, fileNotice }: Props): JSX.Element {
  // ── which tab is being edited ──
  const sheetArtifact = isSheetModelDraft(draft) ? draft : null
  const model: SheetModel | null = sheetArtifact ? sheetArtifact.sheet : null
  const names = sheetArtifact ? tabNames(model) : []
  const idx = sheetArtifact ? clampTabIndex(activeSheetIndex ?? 0, names.length) : 0
  const sheetTab: SheetTab | undefined = sheetArtifact ? pickTab(model, idx) : undefined

  const grid: CsvGrid = sheetArtifact
    ? tabToGrid(sheetTab)
    : isSpreadsheetDraft(draft)
      ? gridFromDraft(draft.columns, draft.rows)
      : [['']]
  const rows = grid.length
  const cols = grid[0]?.length ?? 1

  const [sel, setSel] = useState<{ r: number; c: number; r1: number; c1: number }>({ r: 0, c: 0, r1: 0, c1: 0 })
  const [editing, setEditing] = useState<{ r:number;c:number } | null>(null)
  const [editVal, setEditVal] = useState('')
  const gridRef = useRef<HTMLDivElement|null>(null)
  const inputRef = useRef<HTMLInputElement|null>(null)
  // true while the edit was seeded by a printable key: caret goes to the end (typing continues
  // the cell), not select-all (which would replace the seeded char on the next keystroke).
  const seedAtEndRef = useRef(false)
  const refocusOnEditEndRef = useRef(false)
  const dragRowRef = useRef<number|null>(null)
  const dragColRef = useRef<number|null>(null)
  const [dragRow, setDragRow] = useState<number|null>(null)
  const [dragCol, setDragCol] = useState<number|null>(null)

  // keep sel in bounds when grid shrinks
  useLayoutEffect(() => {
    if (sel.r >= rows) setSel(s=>({...s, r: Math.max(0, rows-1), r1: Math.max(0, rows-1)}))
    if (sel.c >= cols) setSel(s=>({...s, c: Math.max(0, cols-1), c1: Math.max(0, cols-1)}))
  }, [rows, cols, sel.r, sel.c])

  // Switching worksheets changes the whole grid: drop the caret/edit target so a
  // stale (row,col) from the previous tab can't write into the new one.
  useEffect(() => {
    setEditing(null)
    setSel({ r: 0, c: 0, r1: 0, c1: 0 })
  }, [idx])

  useEffect(() => { if (editing && inputRef.current) { const el = inputRef.current; el.focus(); if (seedAtEndRef.current) el.setSelectionRange(el.value.length, el.value.length); else el.select() } }, [editing])

  // Keyboard commit/cancel (Enter/Tab/Escape in the cell input) hands the caret back to the grid
  // so the next arrow key moves the selection; a mouse-driven blur leaves focus where the user
  // clicked (e.g. a worksheet tab).
  useEffect(() => {
    if (!editing && refocusOnEditEndRef.current) {
      refocusOnEditEndRef.current = false
      gridRef.current?.focus()
    }
  }, [editing])

  // Focus the grid on mount so arrows/Tab work without a click first (qa-1024 #9). Never steal
  // focus from a dialog opened over the editor, or from a control the user is already typing in.
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const active = document.activeElement as HTMLElement | null
    if (active && active !== document.body) {
      const inDialog = typeof active.closest === 'function' && active.closest('[role="dialog"], .ant-modal') != null
      if (!shouldTakeGridFocus({ inDialog, tagName: active.tagName, isContentEditable: active.isContentEditable === true })) return
    }
    el.focus()
  }, [])

  const pushGrid = useCallback((next: CsvGrid) => {
    // `type:'sheet'` — the edit lands in ONE worksheet; every other tab, and the
    // tab's untouched metadata (merges/colWidths/rowHeights/frozen*), is untouched.
    if (sheetArtifact) {
      const sheets = Array.isArray(sheetArtifact.sheet?.sheets) ? sheetArtifact.sheet.sheets : []
      if (sheets.length === 0) {
        const fresh: SheetTab = { name: names[0] || 'Sheet1', cells: [], maxRow: 0, maxCol: 0 }
        const m: SheetModel = {
          version: 1,
          sheets: [gridToTab(fresh, next)],
          ...(sheetArtifact.sheet?.styles ? { styles: sheetArtifact.sheet.styles } : {}),
        }
        setDraft({ type: 'sheet', sheet: m })
        return
      }
      const cur: SheetTab = sheets[idx] ?? { name: names[idx] || `Sheet${idx + 1}`, cells: [], maxRow: 0, maxCol: 0 }
      setDraft({ type: 'sheet', sheet: replaceTab(sheetArtifact.sheet, idx, gridToTab(cur, next)) })
      return
    }
    const d = draftFromGrid(next)
    // keep spreadsheet type
    setDraft({ type: 'spreadsheet', columns: d.columns, rows: d.rows } as ArtifactContent)
  }, [setDraft, sheetArtifact, names, idx])

  const commitEdit = useCallback(() => {
    if (!editing) return
    const { r, c } = editing
    const next = grid.map(row => [...row])
    // ensure size
    while (next.length <= r) next.push(Array(cols).fill(''))
    if (next[r].length <= c) next[r] = [...next[r], ...Array(c - next[r].length + 1).fill('')].slice(0, Math.max(next[r].length, c+1))
    next[r][c] = editVal
    pushGrid(next)
    setEditing(null)
  }, [editing, editVal, grid, cols, pushGrid])

  const cancelEdit = useCallback(() => setEditing(null), [])

  const focusCell = useCallback((r: number, c: number) => {
    setSel({ r, c, r1: r, c1: c })
  }, [])

  const startEdit = useCallback((r:number,c:number,initial?:string) => {
    seedAtEndRef.current = initial != null
    setEditing({ r, c })
    setEditVal(initial ?? grid[r]?.[c] ?? '')
    setSel({ r,c,r1:r,c1:c })
  }, [grid])

  // toolbar ops
  const doInsertRow = () => { const at = Math.min(sel.r + 1, rows); pushGrid(insertRowAt(grid, at)); setSel({ r: at, c: sel.c, r1: at, c1: sel.c }) }
  const doDeleteRow = () => {
    const n = deleteRowAt(grid, sel.r)
    if (!n) return
    pushGrid(n); setSel({ r: Math.min(sel.r, n.length-1), c: sel.c, r1: Math.min(sel.r, n.length-1), c1: sel.c })
  }
  const doInsertCol = () => { const at = Math.min(sel.c + 1, cols); pushGrid(insertColAt(grid, at)); setSel({ r: sel.r, c: at, r1: sel.r, c1: at }) }
  const doDeleteCol = () => {
    const n = deleteColAt(grid, sel.c)
    if (!n) return
    pushGrid(n); setSel({ r: sel.r, c: Math.min(sel.c, n[0].length-1), r1: sel.r, c1: Math.min(sel.c, n[0].length-1) })
  }

  const onCopy = useCallback((e: React.ClipboardEvent) => {
    if (editing) return
    e.preventDefault()
    const region = getRegion(grid, sel.r, sel.c, sel.r1, sel.c1)
    e.clipboardData.setData('text/plain', serializeTsv(region))
  }, [grid, sel, editing])

  const onPaste = useCallback((e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData('text/plain')
    if (!text) return
    if (editing) return // let input handle
    e.preventDefault()
    const region = parseTsv(text)
    const next = setRegion(grid, sel.r, sel.c, region)
    pushGrid(next)
  }, [grid, sel, editing, pushGrid])

  const onKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (editing) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); focusCell(Math.min(sel.r+1, rows-1), sel.c) }
      else if (e.key === 'Escape') { e.preventDefault(); cancelEdit() }
      else if (e.key === 'Tab') { e.preventDefault(); commitEdit(); const n = nextCell(sel.r, sel.c, { rows, cols }, 'Tab', e.shiftKey); focusCell(n.row, n.col) }
      return
    }
    if (e.key === 'Enter') { e.preventDefault(); startEdit(sel.r, sel.c); return }
    // printable -> start edit seeded with that character (Excel replace-on-type)
    const seed = editSeedFromKey(e.key, {
      ctrlKey: e.ctrlKey,
      metaKey: e.metaKey,
      altKey: e.altKey,
      isComposing: e.nativeEvent.isComposing,
    })
    if (seed !== null) {
      e.preventDefault()
      startEdit(sel.r, sel.c, seed)
      return
    }
    if (isNavKey(e.key)) {
      e.preventDefault()
      const shift = (e as unknown as { shiftKey:boolean }).shiftKey
      // Tab / Shift+Tab always move the caret (focusCell), never extend the selection.
      if (e.key === 'Tab') {
        const n = nextCell(sel.r1, sel.c1, { rows, cols }, e.key as never, shift)
        focusCell(n.row, n.col)
        return
      }
      // Shift+Arrow extends from the SELECTION END (r1,c1), not the anchor (r,c):
      // computing from the anchor made repeated Shift+Arrow presses re-extend the
      // same one cell instead of growing the range.
      const baseR = shift ? sel.r1 : sel.r
      const baseC = shift ? sel.c1 : sel.c
      const n = nextCell(baseR, baseC, { rows, cols }, e.key as never, shift)
      if (shift && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        setSel(s=>({ ...s, r1: n.row, c1: n.col }))
      } else {
        focusCell(n.row, n.col)
      }
      return
    }
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault()
      const r0 = Math.min(sel.r, sel.r1), r1 = Math.max(sel.r, sel.r1)
      const c0 = Math.min(sel.c, sel.c1), c1 = Math.max(sel.c, sel.c1)
      const next = grid.map(r=>[...r])
      for (let r=r0;r<=r1;r++) for(let c=c0;c<=c1;c++) if(next[r]) next[r][c]=''
      pushGrid(next)
    }
  }, [editing, sel, rows, cols, focusCell, startEdit, commitEdit, cancelEdit, grid, pushGrid])

  const fallbackKind = sheetFallbackKind(draft, fileNotice)
  if (fallbackKind !== 'sheet') {
    return <SheetFallbackNotice kind={fallbackKind} locale={locale} notice={fileNotice} />
  }

  const multiSheet = sheetArtifact != null && names.length > 1

  return (
    <div className="ft-editor-sheet" onCopy={onCopy} onPaste={onPaste} onKeyDown={onKeyDown} tabIndex={0} ref={gridRef} style={{ outline:'none' }}>
      {multiSheet && (
        // Worksheet strip: one button per tab, workbook order. The active tab is
        // what the grid below edits and what the header's CSV export names.
        <div
          className="ft-editor-sheet-tabs"
          role="tablist"
          style={{ display:'flex', gap:4, flexWrap:'wrap', padding:'6px 0', borderBottom:'1px solid var(--ant-color-border-secondary, #f0f0f0)' }}
        >
          {names.map((n, i) => (
            <button
              key={`${i}-${n}`}
              type="button"
              role="tab"
              aria-selected={i === idx}
              className={'ft-editor-sheet-tab' + (i === idx ? ' ft-editor-sheet-tab-active' : '')}
              onClick={() => onSelectSheet?.(i)}
              title={n}
              style={{
                padding:'2px 10px', fontSize:12, borderRadius:4, lineHeight:'18px',
                border:'1px solid var(--ant-color-border, #d9d9d9)',
                background: i === idx ? 'var(--ant-color-primary, #1677ff)' : 'transparent',
                color: i === idx ? '#fff' : 'inherit',
                cursor:'pointer', maxWidth:180, overflow:'hidden', textOverflow:'ellipsis', whiteSpace:'nowrap',
              }}
            >
              {n || `Sheet${i + 1}`}
            </button>
          ))}
        </div>
      )}
      <div className="ft-editor-sheet-toolbar">
        <button className="ft-editor-sheet-btn" onClick={doInsertRow}>{locale==='zh'?'插入行':'Insert row'}</button>
        <button className="ft-editor-sheet-btn" onClick={doDeleteRow} disabled={rows<=1}>{locale==='zh'?'删除行':'Delete row'}</button>
        <button className="ft-editor-sheet-btn" onClick={doInsertCol}>{locale==='zh'?'插入列':'Insert column'}</button>
        <button className="ft-editor-sheet-btn" onClick={doDeleteCol} disabled={cols<=1}>{locale==='zh'?'删除列':'Delete column'}</button>
      </div>
      <div className="ft-editor-sheet-grid" style={{ overflow:'auto' }}>
        <table className="ft-editor-sheet-table">
          <thead>
            <tr>
              <th className="ft-editor-sheet-gutter ft-editor-sheet-gutter-h" />
              {Array.from({length: cols}, (_, ci) => (
                <th key={ci} className="ft-editor-sheet-col-h" draggable={!editing} onDragStart={()=>{ dragColRef.current=ci; setDragCol(ci) }} onDragEnd={()=>{ dragColRef.current=null; setDragCol(null) }} onDragOver={e=>{ if(!editing) e.preventDefault() }} onDrop={e=>{ e.preventDefault(); const from=dragColRef.current; dragColRef.current=null; setDragCol(null); if(from==null||editing) return; const next=moveColAt(grid, from, ci); pushGrid(next); setSel({ r: sel.r, c: ci, r1: sel.r, c1: ci }) }} onClick={()=> focusCell(0, ci)} style={{ cursor: editing?'default':dragCol===ci?'grabbing':'grab', opacity: dragCol===ci?0.5:1 }}>
                  {colLetter(ci)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {grid.map((row, ri) => (
              <tr key={ri}>
                <td className="ft-editor-sheet-gutter" draggable={!editing} onDragStart={()=>{ dragRowRef.current=ri; setDragRow(ri) }} onDragEnd={()=>{ dragRowRef.current=null; setDragRow(null) }} onDragOver={e=>{ if(!editing) e.preventDefault() }} onDrop={e=>{ e.preventDefault(); const from=dragRowRef.current; dragRowRef.current=null; setDragRow(null); if(from==null||editing) return; const next=moveRowAt(grid, from, ri); pushGrid(next); setSel({ r: ri, c: sel.c, r1: ri, c1: sel.c }) }} style={{ cursor: editing?'default':dragRow===ri?'grabbing':'grab', opacity: dragRow===ri?0.5:1 }}>{ri+1}</td>
                {row.map((cell, ci) => {
                  const selR0 = Math.min(sel.r, sel.r1), selR1 = Math.max(sel.r, sel.r1)
                  const selC0 = Math.min(sel.c, sel.c1), selC1 = Math.max(sel.c, sel.c1)
                  const inSel = ri>=selR0 && ri<=selR1 && ci>=selC0 && ci<=selC1
                  const isEditing = editing?.r===ri && editing?.c===ci
                  return (
                    <td key={ci} className={'ft-editor-sheet-cell'+(inSel?' ft-editor-sheet-cell-sel':'')} onClick={()=> focusCell(ri,ci)} onDoubleClick={()=> startEdit(ri,ci)} style={{ padding:0 }}>
                      {isEditing ? (
                        <input ref={inputRef} className="ft-editor-sheet-input" value={editVal} onChange={e=> setEditVal(e.target.value)} onBlur={commitEdit} onKeyDown={e=> {
                          if(e.nativeEvent.isComposing || e.keyCode === 229) return
                          if(e.key==='Enter'){ e.preventDefault(); e.stopPropagation(); refocusOnEditEndRef.current = true; commitEdit(); const n = nextCell(ri,ci,{rows,cols},'Enter' as never); focusCell(n.row,n.col) }
                          else if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); refocusOnEditEndRef.current = true; cancelEdit() }
                          else if(e.key==='Tab'){ e.preventDefault(); e.stopPropagation(); refocusOnEditEndRef.current = true; commitEdit(); const n = nextCell(ri,ci,{rows,cols},'Tab' as never, e.shiftKey); focusCell(n.row,n.col) }
                        }} />
                      ) : (
                        <div className="ft-editor-sheet-cell-read" style={{ padding:'4px 6px', minHeight:22, whiteSpace:'pre-wrap', wordBreak:'break-word' }}>{cell}</div>
                      )}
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
