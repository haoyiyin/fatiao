/**
 * SpreadsheetEditor — editable grid for spreadsheet artifacts.
 *
 * DESIGN NOTE: No formula engine by design. This editor treats every cell as a
 * plain-text value. Formulas (e.g. =SUM(...)) are NEVER evaluated here. The agent
 * is expected to precompute all derived values and write them as literal cell
 * content before persisting the artifact. No eval, no parser.
 */
import { useCallback, useState } from 'react'
import { t } from '../../i18n/i18n'
import type { ArtifactContent, SheetContent } from './useArtifactDraft'

interface SpreadsheetEditorProps {
  draft: ArtifactContent | null
  setDraft: (next: ArtifactContent) => void
  locale: 'zh' | 'en'
}

function isSheet(c: ArtifactContent | null): c is SheetContent {
  return (
    c != null &&
    c.type === 'spreadsheet' &&
    Array.isArray((c as SheetContent).columns) &&
    Array.isArray((c as SheetContent).rows)
  )
}

export default function SpreadsheetEditor({
  draft,
  setDraft,
  locale,
}: SpreadsheetEditorProps): JSX.Element {
  // ── selected cell {r,c} — toolbar delete buttons act on this ──
  const [sel, setSel] = useState<{ r: number; c: number }>({ r: -1, c: -1 })

  const select = useCallback((r: number, c: number) => setSel({ r, c }), [])

  if (!isSheet(draft)) {
    return (
      <div className="ft-editor-sheet-empty">
        <span className="ft-editor-sheet-empty-text">
          {locale === 'zh'
            ? '无法加载表格内容'
            : 'Cannot load spreadsheet content'}
        </span>
      </div>
    )
  }

  const { columns, rows } = draft

  // ── immutable updaters ──

  const updateColName = useCallback(
    (ci: number, val: string) => {
      const nextCols = columns.map((c, i) => (i === ci ? val : c))
      setDraft({ ...draft, columns: nextCols })
    },
    [draft, columns, setDraft],
  )

  const updateCell = useCallback(
    (ri: number, ci: number, val: string) => {
      const nextRows = rows.map((row, i) => {
        if (i !== ri) return row
        const r = [...row]
        r[ci] = val
        return r
      })
      setDraft({ ...draft, rows: nextRows })
    },
    [draft, rows, setDraft],
  )

  const addRow = useCallback(() => {
    const nCols = Math.max(columns.length, 1)
    const newRow = Array<string>(nCols).fill('')
    const idx =
      sel.r >= 0 && sel.r < rows.length ? sel.r + 1 : rows.length
    const nextRows = [...rows.slice(0, idx), newRow, ...rows.slice(idx)]
    setDraft({ ...draft, rows: nextRows })
    setSel({ r: idx, c: sel.c })
  }, [draft, columns, rows, sel, setDraft])

  const addCol = useCallback(() => {
    const idx =
      sel.c >= 0 && sel.c < columns.length ? sel.c + 1 : columns.length
    const nextCols = [...columns.slice(0, idx), '', ...columns.slice(idx)]
    const nextRows = rows.map((row) => {
      const r = [...row]
      r.splice(idx, 0, '')
      return r
    })
    setDraft({ ...draft, columns: nextCols, rows: nextRows })
    setSel({ r: sel.r, c: idx })
  }, [draft, columns, rows, sel, setDraft])

  const delRow = useCallback(() => {
    if (sel.r < 0 || sel.r >= rows.length) return
    const nextRows = rows.filter((_, i) => i !== sel.r)
    setDraft({ ...draft, rows: nextRows })
    setSel({ r: -1, c: -1 })
  }, [draft, rows, sel, setDraft])

  const delCol = useCallback(() => {
    if (sel.c < 0 || sel.c >= columns.length) return
    const nextCols = columns.filter((_, i) => i !== sel.c)
    const nextRows = rows.map((row) => row.filter((_, i) => i !== sel.c))
    setDraft({ ...draft, columns: nextCols, rows: nextRows })
    setSel({ r: -1, c: -1 })
  }, [draft, columns, rows, sel, setDraft])

  const hasRowSel = sel.r >= 0 && sel.r < rows.length
  const hasColSel = sel.c >= 0 && sel.c < columns.length

  return (
    <div className="ft-editor-sheet">
      {/* ── Toolbar ── */}
      <div className="ft-editor-sheet-toolbar">
        <button className="ft-editor-sheet-btn" onClick={addRow}>
          {t(locale, 'output.sheet.addRow')}
        </button>
        <button className="ft-editor-sheet-btn" onClick={addCol}>
          {t(locale, 'output.sheet.addCol')}
        </button>
        <button
          className="ft-editor-sheet-btn"
          onClick={delRow}
          disabled={!hasRowSel}
        >
          {t(locale, 'output.sheet.delRow')}
        </button>
        <button
          className="ft-editor-sheet-btn"
          onClick={delCol}
          disabled={!hasColSel}
        >
          {t(locale, 'output.sheet.delCol')}
        </button>
      </div>

      {/* ── Grid ── */}
      <div className="ft-editor-sheet-grid">
        <table className="ft-editor-sheet-table">
          <thead>
            <tr>
              <th className="ft-editor-sheet-gutter ft-editor-sheet-gutter-h" />
              {columns.map((col, ci) => (
                <th key={ci} className="ft-editor-sheet-col-h">
                  <input
                    className="ft-editor-sheet-input ft-editor-sheet-col-input"
                    value={col}
                    onChange={(e) => updateColName(ci, e.target.value)}
                    onFocus={() => select(-1, ci)}
                  />
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row, ri) => (
              <tr key={ri}>
                <td className="ft-editor-sheet-gutter">{ri + 1}</td>
                {row.map((cell, ci) => {
                  const isSel = sel.r === ri && sel.c === ci
                  return (
                    <td
                      key={ci}
                      className={
                        'ft-editor-sheet-cell' +
                        (isSel ? ' ft-editor-sheet-cell-sel' : '')
                      }
                    >
                      <input
                        className="ft-editor-sheet-input"
                        value={cell ?? ''}
                        onChange={(e) => updateCell(ri, ci, e.target.value)}
                        onFocus={() => select(ri, ci)}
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
