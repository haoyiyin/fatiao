import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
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
  gridFromDraft,
  draftFromGrid,
  type CsvGrid,
} from './csvModel'
import { isNavKey, nextCell } from './sheetNav'

interface Props {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: string
}
function isSheet(c: ArtifactContent | null): c is Extract<ArtifactContent, { type: 'spreadsheet' }> {
  return c != null && (c as { type?: string }).type === 'spreadsheet'
}
function colLetter(i: number): string {
  let n = i, s = ''
  do { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1 } while (n >= 0)
  return s
}
export default function CsvEditor({ draft, setDraft, locale }: Props): JSX.Element {
  const grid: CsvGrid = isSheet(draft) ? gridFromDraft((draft as {columns:string[];rows:string[][]}).columns, (draft as {rows:string[][]}).rows) : [['']]
  const rows = grid.length
  const cols = grid[0]?.length ?? 1

  const [sel, setSel] = useState<{ r: number; c: number; r1: number; c1: number }>({ r: 0, c: 0, r1: 0, c1: 0 })
  const [editing, setEditing] = useState<{ r:number;c:number } | null>(null)
  const [editVal, setEditVal] = useState('')
  const gridRef = useRef<HTMLDivElement|null>(null)
  const inputRef = useRef<HTMLInputElement|null>(null)
  const dragRowRef = useRef<number|null>(null)
  const dragColRef = useRef<number|null>(null)
  const [dragRow, setDragRow] = useState<number|null>(null)
  const [dragCol, setDragCol] = useState<number|null>(null)

  // keep sel in bounds when grid shrinks
  useLayoutEffect(() => {
    if (sel.r >= rows) setSel(s=>({...s, r: Math.max(0, rows-1), r1: Math.max(0, rows-1)}))
    if (sel.c >= cols) setSel(s=>({...s, c: Math.max(0, cols-1), c1: Math.max(0, cols-1)}))
  }, [rows, cols, sel.r, sel.c])

  useEffect(() => { if (editing && inputRef.current) { inputRef.current.focus(); inputRef.current.select() } }, [editing])

  const pushGrid = useCallback((next: CsvGrid) => {
    const d = draftFromGrid(next)
    // keep spreadsheet type
    setDraft({ type: 'spreadsheet', columns: d.columns, rows: d.rows } as ArtifactContent)
  }, [setDraft])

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

  const startEdit = useCallback((r:number,c:number) => {
    setEditing({ r, c })
    setEditVal(grid[r]?.[c] ?? '')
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
    if (editing) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); commitEdit(); focusCell(Math.min(sel.r+1, rows-1), sel.c) }
      else if (e.key === 'Escape') { e.preventDefault(); cancelEdit() }
      else if (e.key === 'Tab') { e.preventDefault(); commitEdit(); const n = nextCell(sel.r, sel.c, { rows, cols }, 'Tab', e.shiftKey); focusCell(n.row, n.col) }
      return
    }
    if (e.key === 'Enter') { e.preventDefault(); startEdit(sel.r, sel.c); return }
    // printable -> start edit
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      // handled via input? just start edit with that char
    }
    if (isNavKey(e.key)) {
      e.preventDefault()
      const n = nextCell(sel.r, sel.c, { rows, cols }, e.key as never, (e as unknown as { shiftKey:boolean }).shiftKey)
      // shift+arrow or shift+tab extends selection
      if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Tab')) {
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

  if (!isSheet(draft)) {
    return <div className="ft-editor-sheet-empty"><span>{locale==='zh'?'无法加载表格':'Cannot load sheet'}</span></div>
  }

  return (
    <div className="ft-editor-sheet" onCopy={onCopy} onPaste={onPaste} onKeyDown={onKeyDown} tabIndex={0} ref={gridRef} style={{ outline:'none' }}>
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
                          if(e.key==='Enter'){ e.preventDefault(); e.stopPropagation(); commitEdit(); const n = nextCell(ri,ci,{rows,cols},'Enter' as never); focusCell(n.row,n.col) }
                          else if(e.key==='Escape'){ e.preventDefault(); e.stopPropagation(); cancelEdit() }
                          else if(e.key==='Tab'){ e.preventDefault(); e.stopPropagation(); commitEdit(); const n = nextCell(ri,ci,{rows,cols},'Tab' as never, e.shiftKey); focusCell(n.row,n.col) }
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
