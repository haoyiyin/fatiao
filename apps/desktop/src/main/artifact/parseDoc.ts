import { readFileSync } from 'fs'
import type { DocBlock, DocModel, DocRun } from './officeModel'

// ponytail: minimal OOXML doc parser — jszip + DOMParser(text/xml). Reads w:p/w:tbl/w:tr/w:tc/w:r/w:t plus w:rPr {w:b,w:i,w:u,w:color,w:sz,w:rFonts}.
// Ignores w:highlight, w:vertAlign, w:shd, theme colors, w14/w15 extensions, images, footnotes, numbering resolution, style inheritance.
// Upgrade when needing highlight/vertAlign, theme color resolution, or style-based formatting.

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
  const p = (JSZipCtor as unknown as { loadAsync(b: Buffer): Promise<import('jszip')> }).loadAsync(buf)
  if (!signal) return p as unknown as Promise<import('jszip')>
  return new Promise<import('jszip')>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

function headingLevel(styleVal: string): 1 | 2 | 3 | null {
  const low = styleVal.toLowerCase().trim()
  // Heading1 / heading 1 / 标题 1 / h1 / 1
  if (/(?:^|\s|heading|title|标题)h?\s*1\s*$/.test(low) || low === '1' || low === 'h1') return 1
  if (/(?:^|\s|heading|title|标题)h?\s*2\s*$/.test(low) || low === '2' || low === 'h2') return 2
  if (/(?:^|\s|heading|title|标题)h?\s*3\s*$/.test(low) || low === '3' || low === 'h3') return 3
  // Also handle compact forms: heading1
  if (low.includes('heading1') || low.includes('heading 1')) return 1
  if (low.includes('heading2') || low.includes('heading 2')) return 2
  if (low.includes('heading3') || low.includes('heading 3')) return 3
  // CJK forms
  if (low.includes('标题1') || low.includes('标题 1')) return 1
  if (low.includes('标题2') || low.includes('标题 2')) return 2
  if (low.includes('标题3') || low.includes('标题 3')) return 3
  return null
}

function isBoldOff(el: Element): boolean {
  const v = el.getAttribute('w:val') ?? el.getAttribute('val')
  if (v == null) return false
  const low = v.toLowerCase().trim()
  return low === '0' || low === 'false' || low === 'off'
}

function extractRuns(pEl: Element): DocRun[] {
  const runs: DocRun[] = []
  for (const child of Array.from(pEl.children)) {
    if (child.tagName !== 'w:r') continue
    // w:r may contain w:rPr, w:t, w:br, w:tab etc. Collect w:t texts
    const rPr = child.getElementsByTagName('w:rPr')[0] as Element | undefined
    let bold: boolean | undefined
    let italic: boolean | undefined
    let underline: boolean | undefined
    let color: string | undefined
    let size: number | undefined
    let fontFamily: string | undefined
    if (rPr) {
      const bEl = rPr.getElementsByTagName('w:b')[0] as Element | undefined
      if (bEl) bold = !isBoldOff(bEl) || undefined
      // if b exists and not off => true, if off => leave undefined
      if (bEl && isBoldOff(bEl)) bold = undefined
      else if (bEl) bold = true
      const iEl = rPr.getElementsByTagName('w:i')[0] as Element | undefined
      if (iEl) {
        if (isBoldOff(iEl)) italic = undefined
        else italic = true
      }
      const uEl = rPr.getElementsByTagName('w:u')[0] as Element | undefined
      if (uEl) {
        const v = (uEl.getAttribute('w:val') ?? uEl.getAttribute('val') ?? '').toLowerCase().trim()
        if (v !== 'none') underline = true
      }
      const colorEl = rPr.getElementsByTagName('w:color')[0] as Element | undefined
      if (colorEl) {
        const v = (colorEl.getAttribute('w:val') ?? colorEl.getAttribute('val') ?? '').trim()
        if (v && v.toLowerCase() !== 'auto') {
          const hex = v.replace(/^#/, '').toUpperCase()
          if (/^[0-9A-F]{6}$/.test(hex)) color = '#' + hex
        }
      }
      const szEl = rPr.getElementsByTagName('w:sz')[0] as Element | undefined
      if (szEl) {
        const v = (szEl.getAttribute('w:val') ?? szEl.getAttribute('val') ?? '').trim()
        const n = Number(v)
        if (v !== '' && Number.isFinite(n)) size = n / 2
      }
      const rFontsEl = rPr.getElementsByTagName('w:rFonts')[0] as Element | undefined
      if (rFontsEl) {
        const ascii = (rFontsEl.getAttribute('w:ascii') ?? rFontsEl.getAttribute('ascii') ?? '').trim()
        const hAnsi = (rFontsEl.getAttribute('w:hAnsi') ?? rFontsEl.getAttribute('hAnsi') ?? '').trim()
        const v = ascii || hAnsi
        if (v) fontFamily = v
      }
    }
    const tEls = child.getElementsByTagName('w:t')
    if (tEls.length === 0) {
      // No text: could be <w:br/> — skip (no text run)
      continue
    }
    for (const tEl of Array.from(tEls) as Element[]) {
      const text = tEl.textContent ?? ''
      if (text === '') continue
      const run: DocRun = { text }
      if (bold) run.bold = true
      if (italic) run.italic = true
      if (underline) run.underline = true
      if (color) run.color = color
      if (size != null && Number.isFinite(size)) run.size = size
      if (fontFamily) run.fontFamily = fontFamily
      runs.push(run)
    }
  }
  return runs
}

function parseP(pEl: Element): DocBlock | null {
  const runs = extractRuns(pEl)
  // Detect heading via pStyle
  const pStyle = pEl.getElementsByTagName('w:pStyle')[0] as Element | undefined
  if (pStyle) {
    const val = pStyle.getAttribute('w:val') ?? pStyle.getAttribute('val') ?? ''
    const lvl = headingLevel(val)
    if (lvl != null) {
      // heading with possibly empty runs — emit heading even if empty? keep as heading with runs
      if (runs.length === 0) return null
      return { kind: 'heading', level: lvl, runs }
    }
  }
  // listItem: presence of w:numPr (inside w:pPr) — ancestor check scoped to this w:p
  // w:pPr is direct child of w:p; numPr inside it => list
  const numPr = pEl.getElementsByTagName('w:numPr')[0] as Element | undefined
  // Ensure numPr is descendant of this p's pPr, not from nested table etc.
  // Since we only search within pEl (not nested tc's p's), and our p is top-level, this is safe.
  // But to avoid false positives from inline? numPr only appears in pPr so fine.
  if (numPr) {
    if (runs.length === 0) return null
    return { kind: 'listItem', ordered: false, level: 0, runs }
  }
  if (runs.length === 0) return null
  return { kind: 'paragraph', runs }
}

function parseTable(tblEl: Element): DocBlock | null {
  const rows: DocRun[][][] = []
  for (const tr of Array.from(tblEl.children)) {
    if (tr.tagName !== 'w:tr') continue
    const row: DocRun[][] = []
    for (const tc of Array.from(tr.children)) {
      if (tc.tagName !== 'w:tc') continue
      // tc contains w:p blocks; flatten their runs joined with space? Spec: rows[row][cell]=DocRun[]
      // Concatenate runs from all paragraphs inside cell
      const cellRuns: DocRun[] = []
      for (const p of Array.from(tc.getElementsByTagName('w:p') as unknown as Element[])) {
        // Only direct? tc.getElementsByTagName returns nested too but tc only has p children, flat.
        // To avoid nested tables, filter: parent is tc or descendant p in tc — for minimal parser accept all.
        const prs = extractRuns(p)
        if (prs.length === 0) continue
        if (cellRuns.length > 0) {
          // separate paragraphs in same cell with a space run? spec doesn't define; just concat runs
        }
        cellRuns.push(...prs)
      }
      row.push(cellRuns)
    }
    // Include row even if all cells empty? Push row with whatever cells found
    if (row.length > 0) rows.push(row)
  }
  if (rows.length === 0) return null
  return { kind: 'table', rows }
}

export async function parseDoc(abs: string, signal?: AbortSignal): Promise<DocModel | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    signal?.throwIfAborted?.()
    const file = zip.file('word/document.xml')
    if (!file) return null
    const xml = await file.async('string')
    signal?.throwIfAborted?.()
    const { DOMParser } = await import('linkedom')
    const doc = new DOMParser().parseFromString(xml, 'text/xml')
    signal?.throwIfAborted?.()
    // Find w:body
    const bodies = doc.getElementsByTagName('w:body')
    const body = bodies[0] as Element | undefined
    if (!body) return { version: 1, blocks: [] }
    const blocks: DocBlock[] = []
    for (const child of Array.from(body.children)) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
      const tag = (child as Element).tagName
      if (tag === 'w:p') {
        const b = parseP(child as Element)
        if (b) blocks.push(b)
        // empty paragraph (no runs) -> skip (explained below)
      } else if (tag === 'w:tbl') {
        const b = parseTable(child as Element)
        if (b) blocks.push(b)
      } else {
        // w:sectPr, w:bookmarkStart, w:sdt etc. -> ignore
      }
    }
    return { version: 1, blocks }
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError') throw e
    if (e instanceof DOMException && e.name === 'AbortError') throw e
    return null
  }
}
