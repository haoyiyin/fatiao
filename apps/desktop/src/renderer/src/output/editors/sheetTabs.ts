// Pure helpers for multi-sheet editor. No React, no DOM, no dependencies.
// Import is type-only (erased at runtime).
import type { SheetModel, SheetTab } from '../artifactContent'

// Deleting a sheet drops its SheetTab (cells, maxRow, maxCol, colWidths,
// rowHeights, merges). styles is workbook-wide (xl/styles.xml) and is
// intentionally preserved — deleting a sheet must not touch it.

type UnknownModel = unknown

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function cloneTab(t: SheetTab): SheetTab {
  return {
    name: t.name,
    cells: t.cells.map((c) => ({ ...c, value: { ...c.value } as SheetTab['cells'][number]['value'], ...(c.style ? { style: { ...c.style } as SheetTab['cells'][number]['style'] } : {}) })),
    maxRow: t.maxRow,
    maxCol: t.maxCol,
    ...(t.colWidths ? { colWidths: { ...t.colWidths } } : {}),
    ...(t.rowHeights ? { rowHeights: { ...t.rowHeights } } : {}),
    ...(t.merges ? { merges: t.merges.map((m) => ({ ...m })) } : {}),
  }
}

function normalizeModel(input: UnknownModel): SheetModel {
  if (!isRecord(input) || !Array.isArray((input as Record<string, unknown>)['sheets'])) {
    return { version: 1, sheets: [{ name: 'Sheet1', cells: [], maxRow: 0, maxCol: 0 }] }
  }
  const raw = input as SheetModel
  const version = raw.version === 1 ? 1 : 1
  const sheets: SheetTab[] = (raw.sheets as unknown[]).map((s, i) => {
    if (!isRecord(s)) return { name: `Sheet${i + 1}`, cells: [], maxRow: 0, maxCol: 0 }
    const name = typeof (s as Record<string, unknown>)['name'] === 'string' ? ((s as Record<string, unknown>)['name'] as string) : `Sheet${i + 1}`
    const cells = Array.isArray((s as Record<string, unknown>)['cells']) ? ((s as Record<string, unknown>)['cells'] as SheetTab['cells']) : []
    const maxRow = typeof (s as Record<string, unknown>)['maxRow'] === 'number' ? ((s as Record<string, unknown>)['maxRow'] as number) : 0
    const maxCol = typeof (s as Record<string, unknown>)['maxCol'] === 'number' ? ((s as Record<string, unknown>)['maxCol'] as number) : 0
    const tab: SheetTab = { name, cells: [...cells], maxRow, maxCol }
    const cw = (s as Record<string, unknown>)['colWidths']
    if (isRecord(cw)) (tab as SheetTab).colWidths = { ...(cw as Record<number, number>) }
    const rh = (s as Record<string, unknown>)['rowHeights']
    if (isRecord(rh)) (tab as SheetTab).rowHeights = { ...(rh as Record<number, number>) }
    const merges = (s as Record<string, unknown>)['merges']
    if (Array.isArray(merges)) (tab as SheetTab & { merges?: SheetTab['merges'] }).merges = (merges as SheetTab['merges'])
    return tab
  })
  const out: SheetModel = { version, sheets }
  if (isRecord((raw as Record<string, unknown>)['styles'])) (out as SheetModel).styles = (raw as Record<string, unknown>)['styles'] as SheetModel['styles']
  return out
}

function isValidModel(m: unknown): m is SheetModel {
  return isRecord(m) && Array.isArray((m as Record<string, unknown>)['sheets'])
}

function takenNames(sheets: SheetTab[]): Set<string> {
  return new Set(sheets.map((s) => s.name))
}

function nextSheetName(sheets: SheetTab[]): string {
  const taken = takenNames(sheets)
  let n = 1
  while (taken.has(`Sheet${n}`)) n++
  // ponytail: ceiling is first-free Sheet<N> (reuses gaps); upgrade to max+1 when monotonic IDs required.
  return `Sheet${n}`
}

function sanitizeName(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  return raw.trim()
}

// ── add ───────────────────────────────────────────────────────────────
export function addSheet(model: UnknownModel, preferredName?: unknown): SheetModel {
  if (!isValidModel(model)) {
    const base = normalizeModel(model)
    // normalizeModel already gave one sheet; adding should give a second
    const name = typeof preferredName === 'string' && sanitizeName(preferredName) !== '' && !takenNames(base.sheets).has(sanitizeName(preferredName))
      ? sanitizeName(preferredName)
      : nextSheetName(base.sheets)
    const tab: SheetTab = { name, cells: [], maxRow: 0, maxCol: 0 }
    return { ...base, sheets: [...base.sheets, tab] }
  }
  const m = model as SheetModel
  let name: string
  const pref = sanitizeName(preferredName)
  if (pref !== '' && !m.sheets.some((s) => s.name === pref)) name = pref
  else name = nextSheetName(m.sheets)
  const tab: SheetTab = { name, cells: [], maxRow: 0, maxCol: 0 }
  // preserve styles reference (workbook-wide)
  return { ...m, sheets: [...m.sheets, tab] }
}

// ── rename ────────────────────────────────────────────────────────────
// Rule: reject (return input unchanged, same reference) when
// - index out of bounds or not an integer
// - trimmed newName is empty
// - trimmed newName duplicates another sheet's name (case-sensitive exact)
// No suffixing, no trimming beyond trim().
export function renameSheet(model: UnknownModel, index: unknown, newName: unknown): SheetModel {
  if (!isValidModel(model)) return normalizeModel(model)
  const m = model as SheetModel
  if (!Number.isInteger(index)) return m
  const idx = index as number
  if (idx < 0 || idx >= m.sheets.length) return m
  const trimmed = sanitizeName(newName)
  if (trimmed === '') return m
  if (m.sheets[idx].name === trimmed) return m
  if (m.sheets.some((s, i) => i !== idx && s.name === trimmed)) return m
  const nextSheets = m.sheets.map((s, i) => (i === idx ? { ...cloneTab(s), name: trimmed } : s))
  return { ...m, sheets: nextSheets }
}

// ── delete ────────────────────────────────────────────────────────────
// Refuses to delete the last remaining sheet (returns input unchanged, same
// reference). Drops only the targeted SheetTab; styles stays workbook-wide
// via spread (same reference). Never throws.
export function deleteSheet(model: UnknownModel, index: unknown): SheetModel {
  if (!isValidModel(model)) return normalizeModel(model)
  const m = model as SheetModel
  if (m.sheets.length <= 1) return m
  if (!Number.isInteger(index)) return m
  const idx = index as number
  if (idx < 0 || idx >= m.sheets.length) return m
  const nextSheets = m.sheets.filter((_, i) => i !== idx)
  return { ...m, sheets: nextSheets }
}

// ── reorder ───────────────────────────────────────────────────────────
export function reorderSheet(model: UnknownModel, from: unknown, to: unknown): SheetModel {
  if (!isValidModel(model)) return normalizeModel(model)
  const m = model as SheetModel
  if (!Number.isInteger(from) || !Number.isInteger(to)) return m
  const f = from as number
  const t = to as number
  if (f < 0 || f >= m.sheets.length || t < 0 || t >= m.sheets.length) return m
  if (f === t) return m
  const next = [...m.sheets]
  const [moved] = next.splice(f, 1)
  next.splice(t, 0, moved)
  return { ...m, sheets: next }
}

// ── active sheet ──────────────────────────────────────────────────────
export function getActiveSheet(model: UnknownModel, activeIndex: unknown): SheetTab | undefined {
  if (!isValidModel(model)) return undefined
  const m = model as SheetModel
  if (m.sheets.length === 0) return undefined
  if (Number.isInteger(activeIndex)) {
    const idx = activeIndex as number
    if (idx >= 0 && idx < m.sheets.length) return m.sheets[idx]
  }
  return m.sheets[0]
}

// Sanitized tab names for the strip: blanks become Sheet<N> (first free),
// duplicates get " (2)", " (3)" suffixes until unique. Never mutates model.
export function getSheetNames(model: UnknownModel): string[] {
  if (!isValidModel(model)) return []
  const m = model as SheetModel
  const out: string[] = []
  const seen = new Set<string>()
  const allTaken = takenNames(m.sheets)
  for (const s of m.sheets) {
    let base = sanitizeName(s.name)
    if (base === '') {
      // find first free Sheet<N> not yet used in out nor in original taken
      let n = 1
      while (seen.has(`Sheet${n}`) || allTaken.has(`Sheet${n}`)) n++
      // but if that free name is exactly the duplicate-handling loop will still ensure uniqueness
      // prefer reuse check against seen
      let cand = `Sheet${n}`
      while (seen.has(cand)) { n++; cand = `Sheet${n}` }
      base = cand
    }
    let cand = base
    let suffix = 2
    while (seen.has(cand)) {
      cand = `${base} (${suffix})`
      suffix++
    }
    seen.add(cand)
    out.push(cand)
  }
  return out
}

// ── dirty ─────────────────────────────────────────────────────────────
// Dirty is computed per index: sheets are aligned by position, not by name.
// Each index i is dirty iff sheetsEqual(model.sheets[i], savedModel.sheets[i])
// is false. Extra indices in model are dirty; truncated savedModel makes
// all model sheets dirty. Comparison includes name, cells (ref/row/col/value/
// formula/style), maxRow/maxCol, colWidths, rowHeights, merges; styles is
// workbook-wide and ignored.
// Cost: O(total cells + metadata) — linear in sheet sizes. Stringifies each
// sheet's cells once; on a large workbook (e.g. 50k cells) this is
// milliseconds and should be called sparingly or memoized per render.
function recordEqual(a: Record<number, number> | undefined, b: Record<number, number> | undefined): boolean {
  if (a === b) return true
  if (!a && !b) return true
  const aa = a ?? {}
  const bb = b ?? {}
  const ka = Object.keys(aa)
  const kb = Object.keys(bb)
  if (ka.length === 0 && kb.length === 0) return true
  if (ka.length !== kb.length) return false
  for (const k of ka) if ((aa as Record<string, number>)[k] !== (bb as Record<string, number>)[k]) return false
  return true
}

function cellsEqual(a: SheetTab['cells'], b: SheetTab['cells']): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  // ponytail: ceiling is JSON stringify per cell (stable for this model); upgrade to structural hash when 100k+ cells need faster dirty.
  for (let i = 0; i < a.length; i++) {
    if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false
  }
  return true
}

function mergesEqual(a: SheetTab['merges'], b: SheetTab['merges']): boolean {
  if (a === b) return true
  if (!a && !b) return true
  if (!a || !b) return false
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false
  return true
}

function sheetEqual(a: SheetTab, b: SheetTab): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.name !== b.name) return false
  if (a.maxRow !== b.maxRow || a.maxCol !== b.maxCol) return false
  if (!cellsEqual(a.cells, b.cells)) return false
  if (!recordEqual(a.colWidths, b.colWidths)) return false
  if (!recordEqual(a.rowHeights, b.rowHeights)) return false
  if (!mergesEqual(a.merges, b.merges)) return false
  return true
}

export function sheetDirtyState(model: UnknownModel, savedModel: UnknownModel): boolean[] {
  if (!isValidModel(model)) return []
  const m = model as SheetModel
  if (!isValidModel(savedModel)) return m.sheets.map(() => true)
  const s = savedModel as SheetModel
  return m.sheets.map((tab, i) => {
    const saved = s.sheets[i]
    if (!saved) return true
    return !sheetEqual(tab, saved)
  })
}
