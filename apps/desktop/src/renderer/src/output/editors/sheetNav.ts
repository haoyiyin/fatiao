/**
 * Sheet grid cell navigation arithmetic.
 *
 * Pure and dependency-free: no imports, no DOM, no renderer state. Given the focused cell,
 * the rendered grid bounds, and a navigation key, it returns the cell that should take focus.
 * Indices are 0-based everywhere (row 0 === row "1", col 0 === column "A"), matching SheetTab.
 *
 * Semantics (pinned by sheetNav.selfcheck.mjs):
 *   - Tab       → one column right; at the last column it wraps to the next row's first column.
 *                 At the very last cell it stays put (clamped — no wrap past the end).
 *   - Shift+Tab → one column left; at the first column it wraps back to the previous row's last
 *                 column. At the very first cell it stays put (clamped).
 *   - Enter     → one row down; clamped at the last row.
 *   - Arrows    → one cell in that direction; clamped at each boundary.
 *
 * Tab/Shift+Tab are modelled as a move over a single row-major sequence so the wrap stays
 * deterministic for any (rows × cols) shape.
 */

export type NavKey = 'Tab' | 'Enter' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'

export interface GridBounds {
  /** Number of rendered rows (>= 1). */
  rows: number
  /** Number of rendered columns (>= 1). */
  cols: number
}

export interface NavTarget {
  row: number
  col: number
}

export function isNavKey(key: string): key is NavKey {
  return (
    key === 'Tab' ||
    key === 'Enter' ||
    key === 'ArrowUp' ||
    key === 'ArrowDown' ||
    key === 'ArrowLeft' ||
    key === 'ArrowRight'
  )
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export function nextCell(
  row: number,
  col: number,
  bounds: GridBounds,
  key: NavKey,
  shift = false,
): NavTarget {
  const rows = Math.max(1, Math.floor(bounds.rows))
  const cols = Math.max(1, Math.floor(bounds.cols))
  const lastRow = rows - 1
  const lastCol = cols - 1
  const r = clamp(row, 0, lastRow)
  const c = clamp(col, 0, lastCol)

  switch (key) {
    case 'Tab': {
      const pos = r * cols + c
      const nextPos = shift ? Math.max(pos - 1, 0) : Math.min(pos + 1, rows * cols - 1)
      return { row: Math.floor(nextPos / cols), col: nextPos % cols }
    }
    case 'Enter':
      return { row: clamp(row + 1, 0, lastRow), col: c }
    case 'ArrowUp':
      return { row: clamp(row - 1, 0, lastRow), col: c }
    case 'ArrowDown':
      return { row: clamp(row + 1, 0, lastRow), col: c }
    case 'ArrowLeft':
      return { row: r, col: clamp(col - 1, 0, lastCol) }
    case 'ArrowRight':
      return { row: r, col: clamp(col + 1, 0, lastCol) }
  }
}
