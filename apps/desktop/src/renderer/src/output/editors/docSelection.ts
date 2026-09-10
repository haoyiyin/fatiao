import type { DocRun } from '../artifactContent'

export function runsToPlainText(runs: DocRun[]): string {
  return runs.map((r) => r.text).join('')
}

export function textOffsetToRun(
  runs: DocRun[],
  offset: number,
): { index: number; offsetInRun: number } {
  if (runs.length === 0) return { index: 0, offsetInRun: 0 }
  const total = runsToPlainText(runs).length
  const clamped = Math.max(0, Math.min(offset, total))
  let pos = 0
  for (let i = 0; i < runs.length; i++) {
    const len = runs[i]!.text.length
    if (clamped < pos + len) return { index: i, offsetInRun: clamped - pos }
    // clamped == pos+len -> boundary belongs to next run unless this is last
    if (clamped === pos + len) {
      if (i === runs.length - 1) return { index: i, offsetInRun: len }
      // if next run exists, offset at boundary is start of next run
      // but keep returning this run's end when at exact boundary? choose next run start
      // For determinism: boundary -> next run index  (common editor behavior)
      // Check: if clamped exactly equals pos+len, return next run start
      return { index: i + 1, offsetInRun: 0 }
    }
    pos += len
  }
  const last = runs.length - 1
  return { index: last, offsetInRun: runs[last]!.text.length }
}

// ponytail: a collapsed caret targets the whole run it sits in (this editor has no
// pending-format model, so Office's "format applies to the next typed characters" is
// not reproduced). Upgrade by storing a pending char format and applying it on insert.
export function runRangeAtOffset(runs: DocRun[], offset: number): { start: number; end: number } {
  const total = runsToPlainText(runs).length
  if (total === 0) return { start: 0, end: 0 }
  const clamped = Math.max(0, Math.min(offset, total))
  let { index } = textOffsetToRun(runs, clamped)
  // boundary maps to the next run; if that run is empty, step back to a non-empty one
  if (runs[index] && runs[index]!.text.length === 0) index = Math.max(0, index - 1)
  let pos = 0
  for (let i = 0; i < index; i++) pos += runs[i]!.text.length
  const run = runs[index]
  if (!run || run.text.length === 0) return { start: pos, end: pos }
  return { start: pos, end: pos + run.text.length }
}

function mergeRuns(runs: DocRun[]): DocRun[] {
  const out: DocRun[] = []
  for (const r of runs) {
    if (r.text.length === 0) continue
    const prev = out[out.length - 1]
    if (
      prev &&
      !!prev.bold === !!r.bold &&
      !!prev.italic === !!r.italic &&
      !!prev.underline === !!r.underline &&
      prev.color === r.color &&
      prev.size === r.size &&
      prev.fontFamily === r.fontFamily
    ) {
      prev.text += r.text
    } else {
      const nr: DocRun = { text: r.text }
      if (r.bold) nr.bold = true
      if (r.italic) nr.italic = true
      if (r.underline) nr.underline = true
      if (r.color) nr.color = r.color
      if (r.size != null) nr.size = r.size
      if (r.fontFamily) nr.fontFamily = r.fontFamily
      out.push(nr)
    }
  }
  return out
}

function sliceRuns(runs: DocRun[], start: number, end: number): DocRun[] {
  if (start >= end) return []
  const out: DocRun[] = []
  let pos = 0
  for (const r of runs) {
    const runStart = pos
    const runEnd = pos + r.text.length
    const overlapStart = Math.max(runStart, start)
    const overlapEnd = Math.min(runEnd, end)
    if (overlapStart < overlapEnd) {
      const slice = r.text.slice(overlapStart - runStart, overlapEnd - runStart)
      const nr: DocRun = { text: slice }
      if (r.bold) nr.bold = true
      if (r.italic) nr.italic = true
      if (r.underline) nr.underline = true
      if (r.color) nr.color = r.color
      if (r.size != null) nr.size = r.size
      if (r.fontFamily) nr.fontFamily = r.fontFamily
      out.push(nr)
    }
    pos = runEnd
    if (pos >= end) break
  }
  return out
}

function clampBounds(runs: DocRun[], start: number, end: number): [number, number] {
  const total = runsToPlainText(runs).length
  let s = Math.max(0, Math.min(start, total))
  let e = Math.max(0, Math.min(end, total))
  if (s > e) [s, e] = [e, s]
  return [s, e]
}

export function splitRunsAtOffsets(
  runs: DocRun[],
  start: number,
  end: number,
): { before: DocRun[]; middle: DocRun[]; after: DocRun[] } {
  const [s, e] = clampBounds(runs, start, end)
  const total = runsToPlainText(runs).length
  const before = mergeRuns(sliceRuns(runs, 0, s))
  const middle = mergeRuns(sliceRuns(runs, s, e))
  const after = mergeRuns(sliceRuns(runs, e, total))
  return { before, middle, after }
}

export function applyRunFormat(
  runs: DocRun[],
  start: number,
  end: number,
  patch: Partial<Pick<DocRun, 'bold' | 'italic' | 'underline'>>,
): DocRun[] {
  const [s, e] = clampBounds(runs, start, end)
  if (s === e) return runs
  const { before, middle, after } = splitRunsAtOffsets(runs, s, e)
  if (middle.length === 0) return runs
  const formatted: DocRun[] = middle.map((r) => {
    const nr: DocRun = { text: r.text }
    // bold
    if (patch.bold === true) nr.bold = true
    else if (patch.bold === false) { /* remove */ }
    else if (r.bold) nr.bold = true
    // italic
    if (patch.italic === true) nr.italic = true
    else if (patch.italic === false) { /* remove */ }
    else if (r.italic) nr.italic = true
    // underline
    if (patch.underline === true) nr.underline = true
    else if (patch.underline === false) { /* remove */ }
    else if (r.underline) nr.underline = true
    // preserve non-boolean attributes
    if (r.color) nr.color = r.color
    if (r.size != null) nr.size = r.size
    if (r.fontFamily) nr.fontFamily = r.fontFamily
    return nr
  })
  return mergeRuns([...before, ...formatted, ...after])
}

export function toggleRunFormat(
  runs: DocRun[],
  start: number,
  end: number,
  key: 'bold' | 'italic' | 'underline',
): DocRun[] {
  const [s, e] = clampBounds(runs, start, end)
  if (s === e) return runs
  const { middle } = splitRunsAtOffsets(runs, s, e)
  if (middle.length === 0) return runs
  const allHave = middle.every((r) => !!r[key])
  return applyRunFormat(runs, s, e, { [key]: !allHave } as Partial<Pick<DocRun, 'bold' | 'italic' | 'underline'>>)
}

// ponytail: no theme color resolution, no highlight/vertical-align. Upgrade when those land.
export function setRunAttribute(
  runs: DocRun[],
  start: number,
  end: number,
  key: 'color' | 'size' | 'fontFamily',
  value: string | number | undefined,
): DocRun[] {
  const [s, e] = clampBounds(runs, start, end)
  if (s === e) return runs
  const { before, middle, after } = splitRunsAtOffsets(runs, s, e)
  if (middle.length === 0) return runs
  const formatted: DocRun[] = middle.map((r) => {
    const nr: DocRun = { text: r.text }
    if (r.bold) nr.bold = true
    if (r.italic) nr.italic = true
    if (r.underline) nr.underline = true
    // copy existing non-target attributes
    if (key !== 'color' && r.color) nr.color = r.color
    if (key !== 'size' && r.size != null) nr.size = r.size
    if (key !== 'fontFamily' && r.fontFamily) nr.fontFamily = r.fontFamily
    // apply target
    if (value !== undefined) {
      if (key === 'color') nr.color = String(value).toUpperCase()
      else if (key === 'size') nr.size = value as number
      else nr.fontFamily = String(value)
    }
    return nr
  })
  return mergeRuns([...before, ...formatted, ...after])
}

export function plainTextToSingleRun(runs: DocRun[], text: string): DocRun[] {
  if (runs.length === 0) return [{ text }]
  const first = runs[0]!
  const nr: DocRun = { text }
  if (first.bold) nr.bold = true
  if (first.italic) nr.italic = true
  if (first.underline) nr.underline = true
  if (first.color) nr.color = first.color
  if (first.size != null) nr.size = first.size
  if (first.fontFamily) nr.fontFamily = first.fontFamily
  return [nr]
}
