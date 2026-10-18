// exportFormats.ts — orchestration md→DocModel, csv→SheetModel, html→DeckModel
// Reuses docxOoxml / xlsxOoxml / pptxOoxml + pdf pipeline; does not invent OOXML.
// Image budget: single raw ≤4MB, card total ≤24MB (base64 data URL → bytes).

import type { DocBlock, DocModel, DocRun, DocTableCell, SheetCell, SheetModel, SheetTab, DeckBlock, DeckModel } from './officeModel'
import { parseDeckStyles, styleFor } from './deckCss'
import { WIN_LATIN_PREF, WIN_EA_SAFE, isCjkStackFamily } from '@fatiao/shared'
import { AsyncLocalStorage } from 'node:async_hooks'

const SINGLE_LIMIT = 4 * 1024 * 1024
const TOTAL_LIMIT = 24 * 1024 * 1024

// ── Degradation accounting (P0-B4) ──────────────────────────────────────────
// Export is fail-open by design: fonts that cannot be inlined, media that cannot be read, or a
// raster/measure fallback must never fail an export. But the old code only `console.warn`-ed, so the
// user got a silently worse file. Every fallback now records a CLASSED, countable degradation;
// export.ts attaches the tally to the ExportResult and the renderer LABELS it (never fails).
export type DegradationKind = 'fonts' | 'media' | 'raster' | 'engine'
export interface Degradation { kind: DegradationKind; count: number }

/** Fixed order so the emitted array (and its assertions) is deterministic. */
export const DEGRADATION_KINDS: readonly DegradationKind[] = ['fonts', 'media', 'raster', 'engine']

// AsyncLocalStorage, not a module global: a pptx export is NOT serialized behind the pdf queue, so
// two concurrent exports must not share one tally. One sink per `collectDegradations` scope;
// `recordDegradation` is a no-op outside any scope (exportFormats is also used by import/preview
// paths that have no ExportResult to label).
const degradationSink = new AsyncLocalStorage<Map<DegradationKind, number>>()

/** Count one (or `count`) degradation of `kind` on the current export's sink. Never throws. */
export function recordDegradation(kind: DegradationKind, count = 1): void {
  const n = Math.floor(count)
  if (!(n > 0)) return
  const sink = degradationSink.getStore()
  if (!sink) return
  sink.set(kind, (sink.get(kind) ?? 0) + n)
}

/** Snapshot a sink in fixed kind order, dropping zero counts (same kind ⇒ one merged entry). */
export function degradationList(sink: Map<DegradationKind, number>): Degradation[] {
  return DEGRADATION_KINDS.filter((k) => (sink.get(k) ?? 0) > 0).map((k) => ({ kind: k, count: sink.get(k) as number }))
}

/** Run `fn` under a fresh degradation sink and return its result plus the tally. */
export async function collectDegradations<T>(fn: () => Promise<T>): Promise<{ result: T; degradations: Degradation[] }> {
  const sink = new Map<DegradationKind, number>()
  const result = await degradationSink.run(sink, fn)
  return { result, degradations: degradationList(sink) }
}

// ── data URL helpers (exported for mutation test) ───────────────────────────

export function parseDataUrl(url: string): { mime: string; bytes: Buffer } | null {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/i.exec(url.trim())
  if (!m) return null
  const mime = m[1].toLowerCase()
  const isB64 = !!m[2]
  const data = m[3]
  try {
    const bytes = isB64 ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data), 'utf-8')
    return { mime, bytes }
  } catch { return null }
}

function mimeToExt(mime: string): string {
  switch (mime.toLowerCase().split(';')[0].trim()) {
    case 'image/png': return 'png'
    case 'image/jpeg': case 'image/jpg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/bmp': return 'bmp'
    case 'image/webp': return 'webp'
    case 'image/svg+xml': return 'svg'
    default: return 'png'
  }
}

export interface DecodedImage { alt: string; mime: string; ext: string; bytes: Buffer; dataUrl: string }

export function collectDataUrlImages(mdOrHtml: string, opts?: { singleLimit?: number; totalLimit?: number }): { images: DecodedImage[]; warnings: string[] } {
  const singleLimit = opts?.singleLimit ?? SINGLE_LIMIT
  const totalLimit = opts?.totalLimit ?? TOTAL_LIMIT
  const warnings: string[] = []
  const images: DecodedImage[] = []
  // markdown: ![alt](data:...)  and html: <img src="data:..."> or src='data...'
  const mdRe = /!\[([^\]]*)\]\((data:[^)]+)\)/g
  const htmlRe = /<img[^>]*\ssrc\s*=\s*["'](data:[^"']+)["'][^>]*>/gi
  let total = 0
  const seen = new Set<string>()
  const push = (alt: string, dataUrl: string) => {
    if (seen.has(dataUrl)) return
    seen.add(dataUrl)
    const parsed = parseDataUrl(dataUrl)
    if (!parsed) { warnings.push(`skip invalid data URL alt="${alt.slice(0,40)}"`); return }
    if (parsed.bytes.length > singleLimit) { warnings.push(`skip image alt="${alt.slice(0,40)}" ${parsed.bytes.length} > single ${singleLimit}`); return }
    if (total + parsed.bytes.length > totalLimit) { warnings.push(`skip image alt="${alt.slice(0,40)}" total budget exceeded`); return }
    total += parsed.bytes.length
    images.push({ alt: alt || 'image', mime: parsed.mime, ext: mimeToExt(parsed.mime), bytes: parsed.bytes, dataUrl })
  }
  let m: RegExpExecArray | null
  while ((m = mdRe.exec(mdOrHtml))) push(m[1], m[2])
  while ((m = htmlRe.exec(mdOrHtml))) {
    const src = m[1]
    // try alt attr from same tag
    const altM = /alt\s*=\s*["']([^"']*)["']/i.exec(m[0])
    push(altM ? altM[1] : 'image', src)
  }
  if (warnings.length) {
    for (const w of warnings) console.warn('[exportFormats] ' + w)
    // P0-B4: every warning here is an image that was DROPPED (invalid / oversized / over budget).
    recordDegradation('media', warnings.length)
  }
  return { images, warnings }
}

// ── markdown → DocModel ─────────────────────────────────────────────────────

function mdInlineToRuns(text: string): DocRun[] {
  // keep **bold** and *italic* as separate runs; strip markers rather than emit styled html
  // ponytail: inline image syntax not emitted as runs — extracted separately. Upgrade when DocModel gets image block.
  const runs: DocRun[] = []
  // strip image markers already handled upstream? leave them as alt text
  text = text.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt) => alt || '')
  // F4: tokenize links first (the label may itself contain **/*/` markers → recurse so the styled runs
  // all carry the link), then **b** and *i*. A link with an empty destination degrades to its plain
  // label text — never `[x](undefined)` (F4 req3).
  const re = /(\[[^\]]+\]\([^)\s]*\)|\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(text))) {
    if (m.index > last) {
      const t = text.slice(last, m.index)
      if (t) runs.push({ text: t })
    }
    const tok = m[0]
    if (tok.startsWith('[')) {
      const lm = /^\[([^\]]+)\]\(([^)\s]*)\)$/.exec(tok)
      const label = lm ? lm[1] : ''
      const href = lm ? lm[2] : ''
      if (label && href) {
        for (const r of mdInlineToRuns(label)) { r.link = href; runs.push(r) }
      } else if (label) {
        runs.push({ text: label })
      }
    } else if (tok.startsWith('**')) runs.push({ text: tok.slice(2, -2), bold: true })
    else if (tok.startsWith('*')) runs.push({ text: tok.slice(1, -1), italic: true })
    else if (tok.startsWith('`')) runs.push({ text: tok.slice(1, -1) })
    last = m.index + tok.length
  }
  if (last < text.length) runs.push({ text: text.slice(last) })
  if (runs.length === 0) runs.push({ text })
  return runs.filter(r => r.text.length > 0)
}

function parseGfmTable(headerLine: string, sepLine: string, bodyLines: string[]): { header: string[]; rows: string[][] } | null {
  if (!headerLine.includes('|') || !sepLine.includes('|')) return null
  const sepCells = sepLine.split('|').map(s => s.trim()).filter(Boolean)
  if (sepCells.length === 0 || !sepCells.every(c => /^:?-{1,}:?$/.test(c))) return null
  const header = headerLine.split('|').map(s => s.trim()).filter(s => s !== '' || headerLine.trim().startsWith('|'))
  // actually split and drop empty edges
  const h2 = headerLine.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(s => s.trim())
  const rows: string[][] = []
  for (const l of bodyLines) {
    if (!l.includes('|')) break
    if (l.trim() === '') break
    const cells = l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map(s => s.trim())
    rows.push(cells)
  }
  return { header: h2, rows }
}

export function markdownToDocModel(markdown: string): DocModel {
  const blocks: DocBlock[] = []
  const lines = markdown.replace(/\r\n/g, '\n').split('\n')
  let i = 0
  let inCode = false
  let codeBuf: string[] = []
  const flushCode = () => {
    if (codeBuf.length) {
      // code block → paragraphs per line (DocModel has no code block kind; degrade to paragraph)
      for (const l of codeBuf) blocks.push({ kind: 'paragraph', runs: [{ text: l || ' ' }] })
      codeBuf = []
    }
  }
  while (i < lines.length) {
    const raw = lines[i]
    const line = raw.trimEnd()
    if (line.startsWith('```')) {
      if (inCode) { flushCode(); inCode = false; } else { inCode = true }
      i++; continue
    }
    if (inCode) { codeBuf.push(line); i++; continue }
    if (line.trim() === '') { i++; continue }
    // heading
    const hm = /^(#{1,3})\s+(.*)$/.exec(line.trimStart())
    if (hm) {
      flushCode()
      const lvl = hm[1].length as 1|2|3
      const t = hm[2].trim()
      if (t) blocks.push({ kind: 'heading', level: lvl, runs: mdInlineToRuns(t) })
      i++; continue
    }
    // image-only line: ![alt](data:...)
    const imgOnly = /^\s*!\[([^\]]*)\]\((data:[^)]+)\)\s*$/.exec(line)
    if (imgOnly) {
      // emit paragraph carrying alt (DocModel has no image kind)
      const alt = imgOnly[1] || 'image'
      blocks.push({ kind: 'paragraph', runs: [{ text: alt }] })
      i++; continue
    }
    // GFM table: header + sep + body
    if (line.includes('|') && i + 1 < lines.length && lines[i+1].includes('|') && /^[\s|:|-]+$/.test(lines[i+1])) {
      const sep = lines[i+1]
      const headerTrim = line.trim()
      const sepTrim = sep.trim()
      // quick sep validation
      if (/^[\s|:-]+$/.test(sepTrim)) {
        const body: string[] = []
        let j = i + 2
        while (j < lines.length && lines[j].includes('|') && lines[j].trim() !== '') { body.push(lines[j]); j++ }
        const parsed = parseGfmTable(line, sep, body)
        if (parsed) {
          const allRows: DocTableCell[][] = []
          allRows.push(parsed.header.map(c => ({ runs: [{ text: c }] })))
          for (const r of parsed.rows) {
            // pad/truncate to header width
            const w = parsed.header.length
            const cells: DocTableCell[] = []
            for (let k = 0; k < w; k++) cells.push({ runs: [{ text: r[k] ?? '' }] })
            allRows.push(cells)
          }
          blocks.push({ kind: 'table', rows: allRows })
          i = i + 2 + body.length
          continue
        }
      }
    }
    // ordered list
    const om = /^\s*\d+\.\s+(.*)$/.exec(line)
    if (om) {
      blocks.push({ kind: 'listItem', ordered: true, level: 0, runs: mdInlineToRuns(om[1]) })
      i++; continue
    }
    // unordered list
    const um = /^\s*[-*]\s+(.*)$/.exec(line)
    if (um) {
      blocks.push({ kind: 'listItem', ordered: false, level: 0, runs: mdInlineToRuns(um[1]) })
      i++; continue
    }
    // paragraph (collect consecutive non-blank non-special lines)
    let para = line.trim()
    i++
    while (i < lines.length) {
      const nxt = lines[i]
      if (nxt.trim() === '' || /^(#{1,3})\s+/.test(nxt.trimStart()) || /^\s*[-*]\s+/.test(nxt) || /^\s*\d+\.\s+/.test(nxt) || nxt.trimStart().startsWith('```') || /^\s*!\[.*\]\(data:/.test(nxt) || (nxt.includes('|') && i+1<lines.length && /^[\s|:|-]+$/.test(lines[i+1]))) break
      para += ' ' + nxt.trim()
      i++
    }
    if (para) blocks.push({ kind: 'paragraph', runs: mdInlineToRuns(para) })
  }
  flushCode()
  return { version: 1, blocks }
}

// ── CSV → SheetModel (RFC4180) ──────────────────────────────────────────────

export function parseCsv(text: string): string[][] {
  const rows: string[][] = []
  let row: string[] = []
  let cur = ''
  let inQuotes = false
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (text[i+1] === '"') { cur += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      cur += ch; i++; continue
    } else {
      if (ch === '"') { inQuotes = true; i++; continue }
      if (ch === ',') { row.push(cur); cur = ''; i++; continue }
      if (ch === '\r' && text[i+1] === '\n') { row.push(cur); rows.push(row); row=[]; cur=''; i+=2; continue }
      if (ch === '\n' || ch === '\r') { row.push(cur); rows.push(row); row=[]; cur=''; i++; continue }
      cur += ch; i++; continue
    }
  }
  // trailing
  if (inQuotes) { row.push(cur); rows.push(row) }
  else if (cur !== '' || row.length > 0) { row.push(cur); rows.push(row) }
  // drop single empty trailing row produced by final newline?
  // keep as is — caller may trim
  if (rows.length===1 && rows[0].length===1 && rows[0][0]==='') return []
  // remove final empty row if text ended with newline
  if (rows.length && rows[rows.length-1].length===1 && rows[rows.length-1][0]==='' && text.endsWith('\n')) {
    // if last row is single empty due to trailing newline, drop it if previous row non-empty
    rows.pop()
  }
  return rows
}

function colLetter(idx: number): string {
  let n = idx, s=''
  do { s = String.fromCharCode(65 + (n%26)) + s; n = Math.floor(n/26)-1 } while(n>=0)
  return s
}

export function csvToSheetModel(csvText: string, opts?: { sheetName?: string }): SheetModel {
  const grid = parseCsv(csvText)
  if (grid.length === 0) return { version:1, sheets: [{ name: opts?.sheetName ?? 'Sheet1', cells: [], maxRow:0, maxCol:0 }] }
  // RFC4180: no header assumption — treat all rows as data; max bounds same as SheetModel caps (but csv single sheet lossless)
  const cells: SheetCell[] = []
  let maxRow = grid.length - 1
  let maxCol = 0
  for (let r=0; r<grid.length; r++) {
    const cols = grid[r]
    if (cols.length -1 > maxCol) maxCol = cols.length -1
    for (let c=0; c<cols.length; c++) {
      const v = cols[c]
      // empty string still emitted to preserve structure (sparse but need dimensions)
      cells.push({ ref: `${colLetter(c)}${r+1}`, row:r, col:c, value:{ t:'s', v } })
    }
  }
  const tab: SheetTab = { name: opts?.sheetName ?? 'Sheet1', cells, maxRow, maxCol }
  return { version:1, sheets:[tab] }
}

// ── HTML pagination → DeckModel ─────────────────────────────────────────────

export function htmlPaginationSections(html: string): string[] {
  // returns outerHTML of each page section; no marker → single page (whole bodynode)
  // Uses linkedom sync parse; falls back to single.
  try {
    // lazy import to avoid top-level side effects in tests
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseHTML } = require('linkedom')
    const wrapped = html.trimStart().startsWith('<html') || html.trimStart().startsWith('<!doctype') ? html : `<html><body>${html}</body></html>`
    const { document } = parseHTML(wrapped)
    const nodes = document.querySelectorAll('section[data-page], section.page, section.slide')
    if (nodes.length > 0) return Array.from(nodes).map((el: unknown)=> (el as Element).outerHTML)
    // no marker → whole body as one page
    const body = document.body
    if (body) {
      const inner = body.innerHTML.trim()
      return [inner ? `<section data-page="1">${inner}</section>` : '<section data-page="1"></section>']
    }
    return [`<section data-page="1">${html}</section>`]
  } catch {
    return [`<section data-page="1">${html}</section>`]
  }
}

function textFromHtml(html: string): string {
  try {
    const { parseHTML } = require('linkedom')
    const { document } = parseHTML(`<body>${html}</body>`)
    return (document.body.textContent ?? '').replace(/\s+/g,' ').trim()
  } catch { return html.replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim() }
}

function parseStyleMap(style: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of style.split(';')) {
    const i = part.indexOf(':')
    if (i < 0) continue
    const k = part.slice(0, i).trim().toLowerCase()
    const v = part.slice(i + 1).trim()
    if (k) out[k] = v
  }
  return out
}

function pctOf(v: string | undefined): number | null {
  if (!v) return null
  const m = /^(-?\d+(?:\.\d+)?)%$/.exec(v.trim())
  if (!m) return null
  const n = Number(m[1])
  return Number.isFinite(n) ? n : null
}

function colorOf(v: string | undefined, fallback: string): string {
  if (!v) return fallback
  const t = v.trim()
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(t)) {
    if (t.length === 4) return ('#' + t[1] + t[1] + t[2] + t[2] + t[3] + t[3]).toUpperCase()
    return t.toUpperCase()
  }
  const rgb = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(t)
  if (rgb) {
    const hex = (n: string) => Number(n).toString(16).padStart(2, '0')
    return ('#' + hex(rgb[1]) + hex(rgb[2]) + hex(rgb[3])).toUpperCase()
  }
  return fallback
}

function firstHexIn(v: string, fallback: string): string {
  const hex = /#([0-9a-fA-F]{3,6})\b/.exec(v)
  if (hex) return colorOf('#' + hex[1], fallback)
  const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(v)
  if (rgb) return colorOf(rgb[0], fallback)
  return fallback
}

function parseLinearGradient(v: string): { color: string; color2: string; angle: number } | null {
  if (!v || !/linear-gradient/i.test(v)) return null
  const inner = /linear-gradient\(\s*(.+)\s*\)/i.exec(v)?.[1]
  if (!inner) return null
  const colors: string[] = []
  const hexRe = /#([0-9a-fA-F]{3,6})\b/g
  let m: RegExpExecArray | null
  while ((m = hexRe.exec(inner))) colors.push(colorOf('#' + m[1], '#FFFFFF'))
  if (colors.length === 0) return null
  const angM = /(-?\d+(?:\.\d+)?)deg/i.exec(inner)
  return { color: colors[0], color2: colors[1] ?? colors[0], angle: angM ? Number(angM[1]) : 135 }
}

function collectCssMaps(html: string): { section: Record<string, string>; classes: Map<string, Record<string, string>> } {
  const section: Record<string, string> = {}
  const classes = new Map<string, Record<string, string>>()
  try {
    const { parseHTML } = require('linkedom')
    const wrapped = /<html[\s>]|<style[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
    const { document } = parseHTML(wrapped)
    for (const el of Array.from(document.querySelectorAll('style')) as Element[]) {
      const css = el.textContent ?? ''
      const re = /([^{}]+)\{([^{}]+)\}/g
      let m: RegExpExecArray | null
      while ((m = re.exec(css))) {
        const body = parseStyleMap(m[2])
        for (const raw of m[1].split(',')) {
          const sel = raw.trim()
          if (!sel || sel.includes(' ') || sel.includes('>')) continue
          if (/^section/.test(sel) || sel === '[data-page]') {
            Object.assign(section, body)
            continue
          }
          const cm = /^\.([A-Za-z0-9_-]+)$/.exec(sel)
          if (cm) {
            const prev = classes.get(cm[1]) ?? {}
            classes.set(cm[1], { ...prev, ...body })
          }
        }
      }
    }
  } catch { /* no stylesheet */ }
  return { section, classes }
}

function mergedSectionStyle(secEl: Element, maps: { section: Record<string, string>; classes: Map<string, Record<string, string>> }): Record<string, string> {
  const out: Record<string, string> = { ...maps.section }
  const cls = (secEl.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
  for (const c of cls) {
    const hit = maps.classes.get(c)
    if (hit) Object.assign(out, hit)
  }
  Object.assign(out, parseStyleMap(secEl.getAttribute('style') ?? ''))
  return out
}

function tableFromEl(tEl: Element): DeckBlock['table'] | null {
  const rows = Array.from(tEl.querySelectorAll('tr')) as unknown as Element[]
  const cells: (string | null)[][] = []
  let maxCols = 0
  for (const tr of rows) {
    const tds = Array.from(tr.querySelectorAll('td,th')) as unknown as Element[]
    const row2 = tds.map((td) => (td.textContent ?? '').replace(/\s+/g, ' ').trim())
    maxCols = Math.max(maxCols, row2.length)
    cells.push(row2)
  }
  if (cells.length === 0) return null
  for (const r of cells) while (r.length < maxCols) r.push('')
  return { rows: cells.length, cols: maxCols, cells }
}

function blockFromPositioned(el: Element): DeckBlock | null {
  const st = parseStyleMap(el.getAttribute('style') ?? '')
  const x = pctOf(st.left)
  const y = pctOf(st.top)
  const w = pctOf(st.width)
  const h = pctOf(st.height)
  if (x == null || y == null || w == null || h == null) return null
  const geom = { x: Math.max(0, Math.min(100, x)), y: Math.max(0, Math.min(100, y)), w: Math.max(1, Math.min(100, w)), h: Math.max(1, Math.min(100, h)) }
  const color = st.color ? colorOf(st.color, '') : ''
  const sizeRaw = st['font-size']
  const sizeM = sizeRaw ? /^(\d+(?:\.\d+)?)px$/.exec(sizeRaw) : null
  const size = sizeM ? Number(sizeM[1]) : undefined
  const bg = st.background || st['background-color']
  const fill = bg && bg !== 'transparent' && !bg.startsWith('url') ? { kind: 'solid' as const, color: colorOf(bg, '#FFFFFF') } : undefined
  const img = el.querySelector('img') as unknown as Element | null
  if (img) {
    const src = img.getAttribute('src') ?? img.getAttribute('data-src') ?? ''
    const alt = img.getAttribute('alt') ?? 'image'
    if (src.startsWith('data:')) {
      return { ...geom, lines: [alt], kind: 'image', alt, mediaRef: src, ...(color ? { color } : {}), ...(size ? { size } : {}), ...(fill ? { fill } : {}) }
    }
  }
  const tableEl = el.querySelector('table') as unknown as Element | null
  if (tableEl) {
    const table = tableFromEl(tableEl)
    if (table) {
      const lines = table.cells.flat().filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 3)
      return { ...geom, lines, kind: 'table', table, ...(color ? { color } : {}), ...(fill ? { fill } : {}) }
    }
  }
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
  const lines = text ? [text] : []
  return { ...geom, lines, kind: 'text', ...(color ? { color } : {}), ...(size ? { size } : {}), ...(fill ? { fill } : {}) }
}

export function htmlToDeckModel(html: string, prefer?: Set<string>): DeckModel {
  const cssMaps = collectCssMaps(html)
  const sections = htmlPaginationSections(html)
  const slides: DeckModel['slides'] = []
  // flow detection: check full doc for .deck section.slide
  let isFlowDeck = false
  const hasStyleTag = /<style[\s>]/i.test(html)
  let deckCtx: ReturnType<typeof parseDeckStyles> | null = null
  try {
    if (hasStyleTag) {
      deckCtx = parseDeckStyles(html)
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { parseHTML } = require('linkedom')
      const wrappedFull = /<html[\s>]|<style[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
      const { document: fullDoc } = parseHTML(wrappedFull)
      if (fullDoc.querySelector('.deck section.slide')) isFlowDeck = true
    }
  } catch { /* ignore */ }
  for (let si = 0; si < sections.length; si++) {
    const sec = sections[si]
    let doc: Document
    try {
      const { parseHTML } = require('linkedom')
      const parsed = parseHTML(`<body>${sec}</body>`)
      doc = parsed.document
    } catch {
      slides.push({ bg: '#FFFFFF', fg: '#111111', blocks: [{ x: 5, y: 5, w: 90, h: 90, lines: [textFromHtml(sec)], kind: 'text' }] })
      continue
    }
    const secEl = (doc.querySelector('section') ?? doc.body) as unknown as Element
    const secStyle = mergedSectionStyle(secEl, cssMaps)
    const bgRaw = secStyle.background || secStyle['background-color'] || ''
    const grad = parseLinearGradient(bgRaw)
    const bg = grad ? grad.color : firstHexIn(bgRaw, colorOf(secStyle['background-color'], '#FFFFFF'))
    const fg = firstHexIn(secStyle.color || '', '#111111')
    const positioned = Array.from(secEl.querySelectorAll('[style]')).filter((el) => {
      const st = parseStyleMap((el as Element).getAttribute('style') ?? '')
      return (st.position === 'absolute' || st.position === 'relative') && pctOf(st.left) != null && pctOf(st.top) != null
    }) as Element[]
    const blocks: DeckBlock[] = []
    if (positioned.length > 0) {
      for (const el of positioned) {
        const b = blockFromPositioned(el)
        if (b) blocks.push(b)
      }
    } else if (isFlowDeck && deckCtx) {
      // ponytail: no flexbox engine, no shadows, no per-line wrapping. Ceiling: full CSS cascade/layout.
      const styleForSec = styleFor(secEl as unknown as Element, deckCtx)
      // Deck canvas: px-based font sizes are authored for it, while the emitted model is 1280x720.
      // Canvas height, read from the real .deck element - NOT from a regex over the text: the
      // inlined runtime.js documents its own `data-w="1080" data-h="1440"` example in a comment,
      // so a text scan sized a 16:9 deck as 3:4.
      const canvasH = (() => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-require-imports
          const { parseHTML } = require('linkedom')
          const wrapped = /<html[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
          const { document } = parseHTML(wrapped) as { document: Document }
          const deck = document.querySelector('.deck') as unknown as Element | null
          const attr = deck?.getAttribute('data-h')
          if (attr && Number(attr) > 0) return Number(attr)
          const style = deck?.getAttribute('style') ?? ''
          const inline = /(?:^|;)\s*height\s*:\s*(\d+)px/.exec(style)
          if (inline) return Number(inline[1])
          const css = Array.from(document.querySelectorAll('style')).map((s) => s.textContent ?? '').join('\n')
          const rule = /(?:^|\})\s*\.deck\s*\{([^}]*)\}/.exec(css)
          if (rule) {
            const m = /height\s*:\s*(\d+)px/.exec(rule[1])
            if (m) return Number(m[1])
          }
        } catch { /* default below */ }
        return 1080
      })()
      const sizeScale = canvasH > 720 ? 720 / canvasH : 1
      // 1) background
      let flowBg = '#FFFFFF'
      let flowGrad: { color: string; color2: string; angle: number } | null = null
      const rawBg = styleForSec['background'] || styleForSec['background-color'] || ''
      if (rawBg) {
        const g = parseLinearGradient(rawBg)
        if (g) { flowGrad = g; flowBg = g.color } else {
          const hex = /#([0-9a-fA-F]{3,6})\b/.exec(rawBg)
          if (hex) flowBg = colorOf('#' + hex[1], '#FFFFFF')
          else {
            const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(rawBg)
            if (rgb) flowBg = colorOf(rgb[0], '#FFFFFF')
          }
        }
      } else if (deckCtx.vars['--bg']) {
        const v = deckCtx.vars['--bg']
        const hex = /#([0-9a-fA-F]{3,6})\b/.exec(v)
        if (hex) flowBg = colorOf('#' + hex[1], '#FFFFFF')
      }
      let flowFg = '#111111'
      const rawColor = styleForSec['color'] || ''
      if (rawColor) {
        const hex = /#([0-9a-fA-F]{3,6})\b/.exec(rawColor)
        if (hex) flowFg = colorOf('#' + hex[1], '#111111')
        else {
          const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(rawColor)
          if (rgb) flowFg = colorOf(rgb[0], '#111111')
        }
      } else if (deckCtx.vars['--text-1']) {
        const v = deckCtx.vars['--text-1']
        const hex = /#([0-9a-fA-F]{3,6})\b/.exec(v)
        if (hex) flowFg = colorOf('#' + hex[1], '#111111')
      }
      // override bg/fg for this slide (will be applied below, but capture for blocks)
      // we will push corrected bg/fg after building blocks; stash for use
      const slideBg = flowBg
      const slideFg = flowFg
      if (flowGrad) {
        blocks.push({ x: 0, y: 0, w: 100, h: 100, lines: [], kind: 'text', fill: { kind: 'gradient', color: flowGrad.color, color2: flowGrad.color2, angle: flowGrad.angle } })
      }
      // helpers for flow children
      const skipTag = (el: Element) => {
        const tn = el.tagName?.toLowerCase()
        if (tn === 'script' || tn === 'style') return true
        const cls = (el.getAttribute('class') ?? '').split(/\s+/).filter(Boolean)
        return cls.includes('notes') || cls.includes('deck-header') || cls.includes('deck-footer') || cls.includes('progress-bar')
      }
      const parseFontSize = (v: string | undefined): number | undefined => {
        if (!v) return undefined
        const m = /(\d+(?:\.\d+)?)px/.exec(v.trim())
        if (!m) return undefined
        // Font sizes are authored against the deck canvas (1920x1080 here); the
        // emitted model is a 1280x720 slide, so a raw 54px would land as 54pt
        // (1.5x too large). Percent geometry needs no scaling, px sizes do.
        return Math.round(Number(m[1]) * sizeScale * 10) / 10
      }
      const estimateH = (text: string, size: number | undefined, lineHeightRaw: string | undefined): number => {
        const sz = size ?? 18
        const lh = lineHeightRaw ? (parseFloat(lineHeightRaw) || 1.4) : (sz >= 32 ? 1.1 : 1.4)
        const effectiveLh = Number.isFinite(lh) && lh > 0 ? (lh < 4 ? lh * sz : lh) : sz * 1.4
        const lines = Math.max(1, Math.ceil(text.length / 70))
        const pxH = lines * effectiveLh + 8
        const pct = (pxH / 720) * 100
        return Math.max(4, Math.min(24, pct))
      }
      const resolveSolid = (v: string | undefined, fallback: string): string => {
        if (!v) return fallback
        const hex = /#([0-9a-fA-F]{3,6})\b/.exec(v)
        if (hex) return colorOf('#' + hex[1], fallback)
        const rgb = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(v)
        if (rgb) return colorOf(rgb[0], fallback)
        return fallback
      }
      // CSS colour inherits, but styleFor() only returns rules matching the element itself, so a child
      // of a coloured ancestor fell back to the slide default: a heading coloured by a parent class
      // exported as plain body text (measured on a real deck: only 3 of the theme's 13 colours ever
      // reached a block). Walk the ancestor chain and take the first declared colour.
      const colorFromChain = (el: Element | null, fallback: string): string => {
        let cur: Element | null = el
        while (cur) {
          if (cur.tagName?.toLowerCase() === 'section') break
          const st = styleFor(cur as unknown as Element, deckCtx!)
          const raw = st['color'] ?? ''
          // Gradient-painted text: `color:transparent` + background-clip:text, so the visible colour is
          // the gradient itself. Without this the emphasised word exported as plain body text.
          const clipped = /text/i.test(st['-webkit-background-clip'] ?? st['background-clip'] ?? '')
          if (clipped) {
            const grad = parseLinearGradient(st['background'] || st['background-image'] || '')
            if (grad) return grad.color
          }
          const solid = resolveSolid(raw, '')
          if (solid) return solid
          cur = cur.parentElement as Element | null
        }
        return fallback
      }
      // Windows-safe equivalents for the CSS font stack. A deck names webfonts (Inter, Noto Sans SC)
      // that are not installed for whoever opens the pptx, so declaring those names still lands on a
      // substituted default; map onto what the deck would look like on a normal Windows box.
      const fontFromChain = (el: Element | null): { latin: string; ea: string } => {
        let cur: Element | null = el
        while (cur) {
          const raw = styleFor(cur as unknown as Element, deckCtx!)['font-family'] ?? ''
          // resolve var(--font-sans) ourselves: decks declare their stack in :root, and the var may
          // carry a quoted list (`--f:'Songti SC','Times New Roman',serif`)
          const stack = raw.replace(/var\(\s*--([a-z0-9-]+)\s*(?:,[^)]*)?\)/gi, (_m, name: string) => deckCtx!.vars[name] ?? '')
          if (stack) return pickFonts(stack, prefer)
          cur = cur.parentElement as Element | null
        }
        return { latin: 'Segoe UI', ea: 'Microsoft YaHei' }
      }
      // Split a block into runs wherever an inline child changes colour, weight or size.
      const inlineRuns = (el: Element, base: { color: string; size?: number; bold: boolean; latin?: string; ea?: string }) => {
        const runs: { text: string; color?: string; size?: number; bold?: boolean; latin?: string; ea?: string }[] = []
        const walk = (node: Element, inherit: { color: string; size?: number; bold: boolean; latin?: string; ea?: string }) => {
          for (const child of Array.from(node.childNodes)) {
            if (child.nodeType === 3) {
              const t = (child.textContent ?? '').replace(/\s+/g, ' ')
              if (t) runs.push({ text: t, color: inherit.color, size: inherit.size, bold: inherit.bold, latin: inherit.latin, ea: inherit.ea })
              continue
            }
            if (child.nodeType !== 1) continue
            const c = child as unknown as Element
            const tn = c.tagName?.toLowerCase()
            if (tn === 'script' || tn === 'style') continue
            const st = styleFor(c, deckCtx!)
            const font = fontFromChain(c)
            walk(c, {
              color: colorFromChain(c, '') || inherit.color,
              size: parseFontSize(st['font-size']) ?? inherit.size,
              bold: inherit.bold || /[6-9]00/.test(st['font-weight'] ?? '') || tn === 'b' || tn === 'strong',
              latin: st['font-family'] ? font.latin : inherit.latin,
              ea: st['font-family'] ? font.ea : inherit.ea,
            })
          }
        }
        walk(el, base)
        // only trim the outer edges: spans often carry the spaces between words
        if (runs.length > 0) {
          runs[0].text = runs[0].text.replace(/^\s+/, '')
          runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/\s+$/, '')
        }
        const kept = runs.filter((r) => r.text.trim().length > 0)
        return kept.length > 0 ? kept : null
      }
      let y = 5
      const addBlock = (b: DeckBlock) => {
        if (y > 92) return
        if (b.y > 92) b.y = 92
        if (b.y + b.h > 96) b.h = Math.max(4, 96 - b.y)
        blocks.push(b)
        y = Math.min(92, b.y + b.h + 2)
      }
      // collect direct children (one level of flattening: a plain wrapper div that only
      // groups real text blocks should not become one merged block — the cover used to
      // collapse title+subtitle+chips into a single shape).
      const rawChildren = Array.from(secEl.children) as unknown as Element[]
      const children: Element[] = []
      for (const ch of rawChildren) {
        const cs0 = styleFor(ch as unknown as Element, deckCtx!)
        const plain = !cs0['background'] && !cs0['background-color'] && !cs0['border'] && !cs0['border-radius']
        const holdsBlocks = ch.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > p') != null
        if (plain && holdsBlocks && !((cs0['display'] ?? '').includes('grid'))) {
          for (const g of Array.from(ch.children)) children.push(g as unknown as Element)
        } else {
          children.push(ch)
        }
      }
      for (const ch of children) {
        if (skipTag(ch)) continue
        const cs = styleFor(ch as unknown as Element, deckCtx!)
        // images with data: URL
        const imgEl = ch.tagName?.toLowerCase() === 'img' ? ch as unknown as Element : (ch.querySelector('img') as unknown as Element | null)
        // grid detection
        const disp = (cs['display'] ?? '').trim().toLowerCase()
        let gridCols = 0
        if (disp === 'grid' || disp.includes('grid')) {
          const gtc = cs['grid-template-columns'] ?? ''
          const rep = /repeat\s*\(\s*(\d+)\s*,/.exec(gtc)
          if (rep) gridCols = Number(rep[1])
          else if (gtc) {
            const tracks = gtc.trim().split(/\s+/).filter(Boolean)
            // count 1fr or px tracks
            gridCols = tracks.length
            if (gridCols === 1 && tracks[0] === 'none') gridCols = 0
          }
        }
        // also check class g3/g2/g4 via gridCols fallback (if display not set but g3)
        if (!gridCols) {
          const cl = ch.getAttribute('class') ?? ''
          if (/\bg4\b/.test(cl)) gridCols = 4
          else if (/\bg3\b/.test(cl)) gridCols = 3
          else if (/\bg2\b/.test(cl)) gridCols = 2
        }
        // if gridCols and has card children -> card path (spec: container split into N columns)
        const isGrid = gridCols >= 2
        if (isGrid) {
          const cardChildren = Array.from(ch.children).filter((c) => (c as Element).classList?.contains('card')) as unknown as Element[]
          const items = cardChildren.length ? cardChildren : Array.from(ch.children) as unknown as Element[]
          const cols = cardChildren.length ? cardChildren.length : gridCols
          const cardW = (90 - (cols - 1) * 2) / cols
          const curY = y
          let maxH = 6
          for (let ci = 0; ci < items.length && ci < cols; ci++) {
            const card = items[ci] as unknown as Element
            const cardStyle = styleFor(card as unknown as Element, deckCtx!)
            const bgVal = cardStyle['background'] || cardStyle['background-color'] || deckCtx!.vars['--surface'] || '#FFFFFF'
            const fillColor = resolveSolid(bgVal, '#FFFFFF')
            const borderRaw = cardStyle['border'] || cardStyle['border-top'] || ''
            const borderHex = /#([0-9a-fA-F]{3,6})\b/.exec(borderRaw)
            const borderColor = borderHex ? colorOf('#' + borderHex[1], '') : ''
            // radius
            const radRaw = cardStyle['border-radius'] || cardStyle['--radius'] || ''
            const radM = /(\d+(?:\.\d+)?)px/.exec(radRaw)
            const hasRadius = !!radM && Number(radM[1]) > 0
            const hEl = card.querySelector('h1,h2,h3,h4,b,strong') as unknown as Element | null
            const pEl = card.querySelector('p') as unknown as Element | null
            const hText = hEl ? (hEl.textContent ?? '').replace(/\s+/g, ' ').trim() : ''
            const pText = pEl ? (pEl.textContent ?? '').replace(/\s+/g, ' ').trim() : (card.textContent ?? '').replace(/\s+/g, ' ').trim()
            // heading block inside card box
            const cx = 5 + ci * (cardW + 2)
            // card container block
            // emit card background shape (fill) -> separate card box
            // card heading
            const cardHText = hText || ''
            const cardPText = cardHText && pText === cardHText ? '' : pText
            // estimate inner heights
            const headStyle = hEl ? styleFor(hEl as unknown as Element, deckCtx!) : {}
            const headColor = colorFromChain(hEl, resolveSolid(cardStyle['color'] || '', slideFg))
            const headFont = fontFromChain(hEl ?? (card as unknown as Element))
            const headSize = parseFontSize(headStyle['font-size'] || cardStyle['font-size']) ?? 20
            const headBold = (headStyle['font-weight'] ?? '').includes('600') || (headStyle['font-weight'] ?? '').includes('700') || (headStyle['font-weight'] ?? '').includes('800') || hEl?.tagName?.toLowerCase() === 'b' || hEl?.tagName?.toLowerCase() === 'strong'
            // card fill/border/geom
            const fill: DeckBlock['fill'] = { kind: 'solid', color: fillColor }
            const line = borderColor ? { color: borderColor, width: 1 } : undefined
            // emit heading block inside card area (inset)
            // Instead of nested, emit as separate text blocks positioned inside card columns + card background
            // card background shape
            const cardH = 22
            // clamp y
            const cy = Math.min(curY, 92 - cardH)
            // background fill block (the card itself)
            const bgBlock: DeckBlock = { x: cx, y: cy, w: cardW, h: cardH, lines: [], kind: 'text', fill, ...(line ? { line } : {}), ...(hasRadius ? { geom: 'roundRect' } : {}) }
            blocks.push(bgBlock)
            // Text that is neither the heading nor the paragraph: chiefly the icon slot the deck
            // templates use (<div style="font-size:40px">🧠</div>) and step numbers. Dropping these
            // is how every emoji icon and every "01/02/03" step marker disappeared from the PPTX.
            const cardExtras = (Array.from(card.children) as unknown as Element[]).filter((c) => {
              if (c === hEl || c === pEl) return false
              if (c.querySelector('h1,h2,h3,h4,p,img,table')) return false
              const t = (c.textContent ?? '').replace(/\s+/g, ' ').trim()
              return t.length > 0 && t.length <= 24
            })
            let inner = cy + 1.5
            for (const ex of cardExtras) {
              const txt = (ex.textContent ?? '').replace(/\s+/g, ' ').trim()
              const exSize = parseFontSize(styleFor(ex as unknown as Element, deckCtx!)['font-size'])
              blocks.push({ x: cx + 1, y: inner, w: cardW - 2, h: 8, lines: [txt], kind: 'text', color: colorFromChain(ex as unknown as Element, slideFg), ...(exSize ? { size: exSize } : {}), ...fontFromChain(ex as unknown as Element) })
              inner += 9
            }
            // heading text inside card
            if (cardHText) {
              const hb: DeckBlock = { x: cx + 1, y: inner, w: cardW - 2, h: 6, lines: [cardHText], kind: 'text', color: headColor, size: headSize, ...headFont, ...(headBold ? { } : {}) }
              // bold flag not a DeckBlock field separately, but we can pass via color/size; bold encoded as weight not needed per block? keep via paras? use size+color, bold via text style not block — emit as text block with color/size
              // for bold, we set size already; pptx will render bold via run if paras present. For now add as block with color/size.
              // inject bold by using paras with run bold when available
              const runBold = headBold || !!hEl
              if (runBold) {
                hb.lines = [cardHText]
                // store bold via not-standard but pptx can read paras; we add paras for bold
                ;(hb as unknown as { paras?: unknown }).paras = [{ runs: [{ text: cardHText, bold: true, color: headColor, size: headSize }] }]
              }
              blocks.push(hb)
            }
            if (cardPText) {
              // check if cardPText already equals heading, skip duplicate
              const isDup = cardPText === cardHText
              if (!isDup) {
                const bodyStyle = pEl ? styleFor(pEl as unknown as Element, deckCtx!) : {}
                const bodyColor = colorFromChain(pEl, '#55596A')
                // dim / kicker use declared colour already captured
                const pb: DeckBlock = { x: cx + 1, y: inner + 7.5, w: cardW - 2, h: 8, lines: [cardPText], kind: 'text', color: bodyColor, ...fontFromChain(pEl ?? (card as unknown as Element)) }
                blocks.push(pb)
              }
            }
            // images inside card?
            const cardImg = card.querySelector('img') as unknown as Element | null
            if (cardImg) {
              const src = cardImg.getAttribute('src') ?? ''
              if (src.startsWith('data:')) {
                blocks.push({ x: cx + 1, y: cy + 9, w: cardW - 2, h: 8, lines: [cardImg.getAttribute('alt') ?? 'image'], kind: 'image', alt: cardImg.getAttribute('alt') ?? 'image', mediaRef: src })
              }
            }
            maxH = Math.max(maxH, cardH)
          }
          y = Math.min(92, curY + maxH + 2)
          continue
        }
        // image child (non-grid)
        if (imgEl && (imgEl.getAttribute('src') ?? '').startsWith('data:')) {
          const src = imgEl.getAttribute('src') ?? ''
          const alt = imgEl.getAttribute('alt') ?? 'image'
          addBlock({ x: 5, y, w: 90, h: 30, lines: [alt], kind: 'image', alt, mediaRef: src })
          continue
        }
        if (ch.tagName?.toLowerCase() === 'img' && (ch.getAttribute('src') ?? '').startsWith('data:')) {
          const src = ch.getAttribute('src') ?? ''
          const alt = ch.getAttribute('alt') ?? 'image'
          addBlock({ x: 5, y, w: 90, h: 30, lines: [alt], kind: 'image', alt, mediaRef: src })
          continue
        }
        // text block
        const tag = ch.tagName?.toLowerCase()
        let text = (ch.textContent ?? '').replace(/\s+/g, ' ').trim()
        // if container has nested structure but not grid, use its text
        if (!text) continue
        let color = colorFromChain(ch as unknown as Element, slideFg)
        // .dim / .kicker use declared colour already via cs
        let size = parseFontSize(cs['font-size'])
        // fallback per tag if no size
        if (!size) {
          if (tag === 'h1') size = 76
          else if (tag === 'h2') size = 48
          else if (tag === 'h3') size = 32
        }
        const bold = (cs['font-weight'] ?? '').includes('600') || (cs['font-weight'] ?? '').includes('700') || (cs['font-weight'] ?? '').includes('800') || ch.querySelector('strong,b') != null
        const lineH = cs['line-height']
        const h = estimateH(text, size, lineH)
        const font = fontFromChain(ch as unknown as Element)
        const blk: DeckBlock = { x: 5, y, w: 90, h, lines: [text], kind: 'text', color, ...(size ? { size } : {}), ...font }
        // per-run styling when inline children differ; plain single-run blocks keep the simple path
        const runs = inlineRuns(ch as unknown as Element, { color, size, bold, ...font })
        const differs = !!runs && (runs.length > 1 || runs.some((r) => r.color !== color || r.size !== size || !!r.bold !== bold))
        if (differs) {
          ;(blk as unknown as { paras?: unknown }).paras = [{ runs }]
        } else if (bold) {
          ;(blk as unknown as { paras?: unknown }).paras = [{ runs: [{ text, bold: true, color, size, ...font }] }]
        }
        addBlock(blk)
      }
      // override bg/fg for slide (instead of old crude)
      // we already have slideBg/slideFg; patch after loop by replacing the slide push logic below
      // store on a hidden property via closure var -> apply after blocks built
      // we need to communicate to outer slides.push; use a per-slide override map
      ;(blocks as unknown as { __flowBg?: string; __flowFg?: string; __flowGrad?: unknown }).__flowBg = slideBg
      ;(blocks as unknown as { __flowFg?: string }).__flowFg = slideFg
      ;(blocks as unknown as { __flowGrad?: unknown }).__flowGrad = flowGrad
    } else {
      let y = 5
      const addTextBlock = (text: string, size?: number) => {
        if (!text) return
        blocks.push({ x: 5, y, w: 90, h: size && size >= 40 ? 18 : 12, lines: [text], kind: 'text', ...(size ? { size } : {}) })
        y += size && size >= 40 ? 20 : 14
        if (y > 88) y = 88
      }
      const titleEl = secEl.querySelector('h1,h2,h3') as unknown as Element | null
      if (titleEl) {
        const t = (titleEl.textContent ?? '').replace(/\s+/g, ' ').trim()
        const tag = titleEl.tagName?.toLowerCase()
        const size = tag === 'h1' ? 40 : tag === 'h2' ? 28 : 22
        if (t) addTextBlock(t, size)
      }
      const walker = secEl.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6') as unknown as NodeListOf<Element>
      for (const el of Array.from(walker)) {
        if (el === titleEl) continue
        let p: Element | null = el as Element
        let insideTable = false
        while (p) { if (p.tagName?.toLowerCase() === 'table') { insideTable = true; break } p = p.parentElement as Element | null }
        if (insideTable) continue
        const t = (el.textContent ?? '').replace(/\s+/g, ' ').trim()
        if (!t) continue
        if (titleEl && t === (titleEl.textContent ?? '').trim()) continue
        addTextBlock(t)
      }
      const tables = Array.from(secEl.querySelectorAll('table')) as unknown as Element[]
      for (const tEl of tables) {
        const table = tableFromEl(tEl)
        if (!table) continue
        blocks.push({ x: 5, y, w: 90, h: Math.min(30, 8 + table.rows * 6), lines: table.cells.flat().filter((v): v is string => typeof v === 'string' && v.length > 0).slice(0, 3), kind: 'table', table })
        y += 20
      }
      const imgs = Array.from(secEl.querySelectorAll('img')) as unknown as Element[]
      for (const img of imgs) {
        const src = img.getAttribute('src') ?? img.getAttribute('data-src') ?? ''
        const alt = img.getAttribute('alt') ?? 'image'
        if (src.startsWith('data:')) {
          blocks.push({ x: 5, y, w: 60, h: 30, lines: [alt], kind: 'image', alt, mediaRef: src })
          y += 32
        } else if (src) addTextBlock(`[image: ${alt}]`)
      }
    }
    if (blocks.length === 0) {
      const t = textFromHtml(sec)
      blocks.push({ x: 5, y: 5, w: 90, h: 90, lines: [t || '(empty)'], kind: 'text' })
    }
    const flowBg = (blocks as unknown as { __flowBg?: string }).__flowBg
    const flowFg = (blocks as unknown as { __flowFg?: string }).__flowFg
    if (flowBg !== undefined) {
      delete (blocks as unknown as { __flowBg?: string }).__flowBg
      delete (blocks as unknown as { __flowFg?: string }).__flowFg
      delete (blocks as unknown as { __flowGrad?: unknown }).__flowGrad
      const finalBg = flowBg
      const finalFg = flowFg ?? '#111111'
      slides.push({ bg: finalBg, fg: finalFg, blocks })
    } else {
      if (fg && fg !== '#111111') {
        for (const b of blocks) if (!b.color) b.color = fg
      }
      if (grad) {
        const fill = { kind: 'gradient' as const, color: grad.color, color2: grad.color2, angle: grad.angle }
        blocks.unshift({ x: 0, y: 0, w: 100, h: 100, lines: [], kind: 'text', fill })
      }
      slides.push({ bg, fg, blocks })
    }
  }
  return { version: 2, width: 1280, height: 720, slides }
}

// ── High-level buffers (reuse existing writers) ──────────────────────────────

/**
 * Slide canvas in px, read from the deck container (inline --deck-w/h, data-w/h, inline or CSS size).
 *
 * A wrapper-less deck (renderDeck output / imported pptx-converted html) has no `.deck` container and
 * states its canvas on the first `section.slide` inline style, or in the document's own `@page{size:}`.
 * Those two fallbacks mirror pdf/rasterPdf.resolveCanvas exactly - the same rules, re-implemented here
 * because rasterPdf imports Electron and this module must stay importable from a plain-node selfcheck.
 * Without them the 1920x1080 template default was assumed for a 960px deck, so deckMeasure laid the deck
 * out at 1920 and every font measured at 1280/1920 of its size (half-size text in the exported pptx).
 * Exported so the resolution can be asserted directly (the Electron measure half cannot).
 */
export function deckCanvasSize(html: string): { w: number; h: number } | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { parseHTML } = require('linkedom')
    const wrapped = /<html[\s>]/i.test(html) ? html : `<html><head></head><body>${html}</body></html>`
    const { document } = parseHTML(wrapped) as { document: Document }
    if (!document.querySelector('section.slide, .slide')) return null
    const deckEls = Array.from(document.querySelectorAll('.deck')) as unknown as Element[]
    for (const deck of deckEls) {
      const style = deck.getAttribute('style') ?? ''
      const wv = /--deck-w\s*:\s*(\d+)px/.exec(style)
      const hv = /--deck-h\s*:\s*(\d+)px/.exec(style)
      if (wv && hv) return { w: Number(wv[1]), h: Number(hv[1]) }
      const dw = Number(deck.getAttribute('data-w') ?? '')
      const dh = Number(deck.getAttribute('data-h') ?? '')
      if (dw > 0 && dh > 0) return { w: dw, h: dh }
      const wm = /(?:^|;)\s*width\s*:\s*(\d+)px/.exec(style)
      const hm = /(?:^|;)\s*height\s*:\s*(\d+)px/.exec(style)
      if (wm && hm) return { w: Number(wm[1]), h: Number(hm[1]) }
    }
    if (deckEls.length === 0) {
      // Wrapper-less deck: the first slide states its own pixel canvas inline (renderDeck sections do).
      const slide = document.querySelector('section.slide') as unknown as Element | null
      const slideStyle = slide?.getAttribute('style') ?? ''
      const swM = /(?:^|[;\s])width\s*:\s*(\d+(?:\.\d+)?)px/i.exec(slideStyle)
      const shM = /(?:^|[;\s])height\s*:\s*(\d+(?:\.\d+)?)px/i.exec(slideStyle)
      const sw = swM ? Math.round(Number(swM[1])) : 0
      const sh = shM ? Math.round(Number(shM[1])) : 0
      if (sw > 0 && sh > 0) return { w: sw, h: sh }
      // ...then the document's own print rule: @page{size:Npx Mpx}. Searched in the raw html (the
      // size lives inside <style>, which the DOM only hands back as text) minus comments/scripts,
      // matching rasterPdf.resolveCanvas so the pdf and pptx paths agree on the canvas.
      const pageScope = html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
      const page = /@page[^{]*\{[^}]*\bsize\s*:\s*(\d+(?:\.\d+)?)px\s+(\d+(?:\.\d+)?)px/i.exec(pageScope)
      if (page) {
        const pw = Math.round(Number(page[1]))
        const ph = Math.round(Number(page[2]))
        if (pw > 0 && ph > 0) return { w: pw, h: ph }
      }
    }
    const css = Array.from(document.querySelectorAll('style')).map((s) => s.textContent ?? '').join('\n')
    const rule = /(?:^|\})\s*\.deck\s*\{([^}]*)\}/.exec(css)
    if (rule) {
      const wm = /width\s*:\s*(\d+)px/.exec(rule[1])
      const hm = /height\s*:\s*(\d+)px/.exec(rule[1])
      if (wm && hm) return { w: Number(wm[1]), h: Number(hm[1]) }
    }
    // Template default (.deck{width:var(--deck-w,1920px);height:var(--deck-h,1080px)})
    return { w: 1920, h: 1080 }
  } catch {
    return null
  }
}

/**
 * Windows-safe equivalents for the CSS font stack. A deck names webfonts (Inter, Noto Sans SC) that
 * are not installed for whoever opens the pptx, so declaring those names still lands on a substituted
 * default; map onto what the deck looks like on a normal Windows box. Exported for deckMeasure.
 */
// Windows-safe preference tables + the CJK webfont hint moved to shared fontFallback (WIN_LATIN_PREF /
// WIN_EA_SAFE / isCjkStackFamily); the values are unchanged, so pickFonts' output is unchanged.
export const pickFonts = (stack: string, prefer?: Set<string>): { latin: string; ea: string } => {
  const fams = stack.split(',').map((f) => f.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  if (prefer && prefer.size > 0) {
    const hit = fams.find((f) => prefer.has(f.toLowerCase()))
    if (hit) {
      if (isCjkStackFamily(hit)) {
        // CJK subset embedded: name it on the EA side (pptx a:ea), keep latin as system fallback
        const latinSafe = WIN_LATIN_PREF.find(([, lc]) => fams.map(x=>x.toLowerCase()).includes(lc))
        return { latin: latinSafe ? latinSafe[0] : 'Segoe UI', ea: hit }
      }
      return { latin: hit, ea: 'Microsoft YaHei' }
    }
  }
  const lower = fams.map((f) => f.toLowerCase())
  const serif = fams.some((f) => /(serif|times|georgia|cambria|song|sun|\u5b8b)/i.test(f)) && !lower.some((f) => /sans/.test(f))
  // Walk by availability preference, not by stack order: a stack that lists Helvetica before Arial
  // should still land on a font the viewer actually has.
  const latin = WIN_LATIN_PREF.find(([, lc]) => lower.includes(lc))
  const ea = WIN_EA_SAFE.find(([, lc]) => lower.includes(lc))
  return {
    latin: latin ? latin[0] : (serif ? 'Times New Roman' : 'Segoe UI'),
    ea: ea ? ea[0] : (serif ? 'SimSun' : 'Microsoft YaHei'),
  }
}

/**
 * Print CSS for an HTML deck, or null when the document is not a deck (or already declares a page
 * size). HTML decks carry their canvas but no print rules, so the PDF export used to land on
 * Chromium's default A4 portrait sheet (measured: 596x843pt) while the PPTX export honoured 16:9 —
 * the deck's own page size has to be stated before printToPDF is asked to prefer it.
 */
export function deckPrintCss(html: string): string | null {
  if (/@page[^{]*\{[^}]*size\s*:/i.test(html)) return null
  const size = deckCanvasSize(html)
  if (!size) return null
  // A deck slide is normally `position:absolute; inset:0; opacity:0` with only `.is-active` visible,
  // and the templates ship no print CSS at all — so printing produced ONE dark page with six
  // transparent slides stacked on top of each other (measured: /Count 1, 10KB, 3 text ops). The
  // slides have to be flattened into a normal document flow for print, one canvas per page.
  const flatten =
    '@media print{' +
    'html,body{height:auto!important;overflow:visible!important}' +
    '.deck{position:static!important;width:auto!important;height:auto!important;overflow:visible!important;transform:none!important}' +
    `.slide{position:static!important;inset:auto!important;width:auto!important;height:auto!important;min-height:${size.h}px!important;opacity:1!important;visibility:visible!important;pointer-events:auto!important;transition:none!important;transform:none!important;overflow:visible!important;break-after:page;break-inside:avoid}` +
    '.slide:last-child{break-after:auto}' +
    // runtime chrome only - deck-header/deck-footer are authored content, keep them
    '.progress-bar,.overview,.notes-overlay,.hint-bar{display:none!important}' +
    '}'
  return `<style data-fatiao-deck-print>@page{size:${size.w}px ${size.h}px;margin:0}${flatten}</style>`
}

/** Insert a style tag at the end of <head> (or in front of the document when there is no head). */
export function injectHeadStyle(html: string, tag: string): string {
  return /<\/head>/i.test(html) ? html.replace(/<\/head>/i, `${tag}</head>`) : `${tag}${html}`
}

function imageDrawingXml(rId: string, alt: string, cxEmu: number, cyEmu: number): string {
  const esc = alt.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;')
  return `<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cxEmu}" cy="${cyEmu}"/><wp:docPr id="2" name="${esc}"/><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="0" name="${esc}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cxEmu}" cy="${cyEmu}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>`
}

export async function markdownToDocxBuffer(markdown: string): Promise<Buffer> {
  const model = markdownToDocModel(markdown)
  const { images } = collectDataUrlImages(markdown)
  const { docToDocx, collectLinkRels } = await import('./docxOoxml')
  // No images: straight through (hyperlinks are handled inside docToDocx)
  if (images.length === 0) return docToDocx(model)
  // Deduplicate by sha, assign rIds sequentially
  const { createHash } = await import('crypto')
  const seen = new Map<string, { img: DecodedImage; sha: string; rId: string }>()
  // preserve first occurrence order for dedup. rId1=styles, rId2=numbering and then docToDocx's external
  // hyperlink rels (rId3..rId3+links-1) are already taken — image rels start after them so link and image
  // rIds can never collide (F4 req2).
  let ridCounter = 3 + collectLinkRels(model).size
  for (const img of images) {
    const sha = createHash('sha1').update(img.bytes).digest('hex')
    const key = `${sha}.${img.ext}`
    if (!seen.has(key)) {
      const rId = `rId${ridCounter++}`
      seen.set(key, { img, sha, rId })
    }
  }
  // Build dataUrl -> rId map (for para replacement & total dedup)
  const urlToRid = new Map<string, string>()
  for (const [key, v] of seen) {
    // exact dataUrl -> rId
    urlToRid.set(v.img.dataUrl, v.rId)
  }
  // Also dedup by dataUrl first-seen: if input has duplicate data URLs, collectDataUrlImages already dedups.
  // Build drawing paragraphs for each unique image (in original order)
  // We will inject drawings by replacing image-only paragraphs in document.xml.
  // markdownToDocModel emits image-only line as <w:p> with alt text — replace that <w:p> with drawing.
  // Simpler: patch docx after generation by string replacement.
  const base = await docToDocx(model)
  const { default: JSZip } = await import('jszip')
  const zip = await JSZip.loadAsync(base)
  // Add media parts deduped
  for (const [key, v] of seen) {
    const name = `word/media/${v.sha}.${v.img.ext}`
    if (!zip.file(name)) zip.file(name, v.img.bytes, { createFolders: false } as any)
  }
  // Patch [Content_Types].xml
  const ctFile = zip.file('[Content_Types].xml')
  if (ctFile) {
    let ct = await ctFile.async('string')
    for (const [, v] of seen) {
      const ext = v.img.ext.toLowerCase()
      const mime = v.img.mime
      if (!ct.includes(`Extension="${ext}"`)) ct = ct.replace('</Types>', `<Default Extension="${ext}" ContentType="${mime}"/></Types>`)
    }
    zip.file('[Content_Types].xml', ct, { createFolders: false } as any)
  }
  // Patch word/_rels/document.xml.rels
  const relsFile = zip.file('word/_rels/document.xml.rels')
  if (relsFile) {
    let rels = await relsFile.async('string')
    for (const [, v] of seen) {
      const rId = v.rId
      if (!rels.includes(`Id="${rId}"`)) {
        rels = rels.replace('</Relationships>', `<Relationship Id="${rId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${v.sha}.${v.img.ext}"/></Relationships>`)
      }
    }
    zip.file('word/_rels/document.xml.rels', rels, { createFolders: false } as any)
  }
  // Replace image-alt paragraphs with drawings.
  // markdownToDocModel emits for image-only line: <w:p><w:r><w:t>alt</w:t></w:r></w:p>
  // But alt text may be stripped per image; we match paragraohs whose text equals an image alt.
  // More robust: we know images in order; find paras whose run text equals alt of any image and replace sequentially.
  let docXml = await (zip.file('word/document.xml')!.async('string') as Promise<string>)
  // Collect alt -> rId order (images preserve markdown appearance order)
  const ordered = [...seen.values()] // insertion order = appearance order
  // Build alt set deduped: if two images have same alt, we still map by position
  // So iterate paras and replace up to ordered.length paras that contain alt matching an image
  // Strategy: for each unique image, replace first matching paragraph whose inner text === alt
  let cursor = 0
  for (const entry of ordered) {
    const alt = entry.img.alt || 'image'
    const escAlt = alt.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') // not used for regex; we search literal string in xml
    // Find paragraph containing this alt as runs text
    // Pattern: <w:p>...<w:t ...>alt</w:t>...</w:p>  (single run)
    // alt is xmlEscaped in doc? docToDocx xmlEscape does &amp; etc. So search escaped form too.
    const xmlEsc = alt.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;')
    // Try to locate paragraph segment
    // Find first <w:p> block that contains <w:t...>xmlEsc</w:t> after cursor
    const searchFrom = docXml.indexOf('<w:p>', cursor)
    // brute: scan paragraphs sequentially
    let replaced = false
    let pos = cursor
    while (true) {
      const pOpen = docXml.indexOf('<w:p>', pos)
      if (pOpen === -1) break
      const pClose = docXml.indexOf('</w:p>', pOpen)
      if (pClose === -1) break
      const pBlock = docXml.slice(pOpen, pClose + 6)
      // check if this block text contains the alt (compare trimmed text extraction)
      // simple: does block contain >xmlEsc< inside w:t
      if (pBlock.includes(`>${xmlEsc}<`) || pBlock.includes(`>${alt}<`)) {
        const cxEmu = 4572000 // ~5cm, const;
        const cyEmu = 3429000
        const drawing = imageDrawingXml(entry.rId, alt, cxEmu, cyEmu)
        docXml = docXml.slice(0, pOpen) + drawing + docXml.slice(pClose + 6)
        cursor = pOpen + drawing.length
        replaced = true
        break
      }
      pos = pClose + 6
    }
    if (!replaced) {
      // fallback: inject drawing just before </w:body> (append)
      const cxEmu = 4572000, cyEmu = 3429000
      const drawing = imageDrawingXml(entry.rId, alt, cxEmu, cyEmu)
      docXml = docXml.replace('</w:body>', drawing + '</w:body>')
    }
  }
  // Ensure document xml declares needed namespaces for drawing (drawingml + wp + pic)
  if (!docXml.includes('xmlns:wp=')) {
    docXml = docXml.replace('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"')
  } else if (!docXml.includes('xmlns:r=')) {
    docXml = docXml.replace('xmlns:wp=', 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp=')
  }
  zip.file('word/document.xml', docXml, { createFolders: false } as any)
  const out = await zip.generateAsync({ type:'nodebuffer', compression:'DEFLATE' })
  return Buffer.from(out)
}

export async function csvToXlsxBuffer(csvText: string): Promise<Buffer> {
  const model = csvToSheetModel(csvText)
  const { sheetToXlsx } = await import('./xlsxOoxml')
  return sheetToXlsx(model)
}

export async function htmlToPptxBuffer(html: string): Promise<Buffer> {
  const t0All = Date.now()
  // Embeddable webfont assets first: ttf mode + a size cap keeps the deck's Latin families (≤1 MB
  // each) and drops CJK (one 10-21 MB file per family), which is exactly the set we can both embed
  // and name in the pptx. The same assets go to the measurement so every measured box belongs to the
  // font the viewer will actually render.
  let assets = null
  let prefer: Set<string> | undefined
  try {
    const { collectDeckWebfonts, embeddedFamilies, collectDeckSubsetFonts, SUBSET_BUDGET_BYTES } = await import('./deckFonts')
    assets = await collectDeckWebfonts(html, { ttf: true, maxFaceBytes: 1_500_000 })
    prefer = embeddedFamilies(assets)
    // CJK subset: one TTF per CJK family named by the deck, text= unique chars, single-URL only, budget 1.5MB
    try {
      const subset = await collectDeckSubsetFonts(html)
      if (subset && subset.faces.length) {
        // merge subset faces into assets so pptx embeds them and pickFonts names them
        if (!assets) assets = { css: '', faces: [] as any }
        for (const sf of subset.faces) {
          assets.faces.push({ family: sf.family, style: sf.style, weight: sf.weight, src: `data:font/ttf;base64,${sf.bytes.toString('base64')}`, bytes: sf.bytes, woff2: false } as any)
          prefer!.add(sf.family.toLowerCase())
        }
      }
    } catch { /* subset best-effort */
      // P0-B4: no CJK subset ⇒ the pptx falls back to a system-font name for CJK runs.
      recordDegradation('fonts')
    }
  } catch {
    // P0-B4: no webfont assets at all ⇒ nothing embedded, viewer uses system fonts.
    recordDegradation('fonts')
    assets = null
  }
  const fonts = (assets?.faces ?? [])
    .filter((f: any) => !f.woff2)
    .map((f: any) => ({ family: f.family, bytes: f.bytes, weight: f.weight, style: f.style }))
  // cap total embedded bytes to ~1.5MB (drop largest subsets first) — spec budget
  {
    const BUDGET = 1_500_000
    let total = fonts.reduce((s: number, f: any) => s + f.bytes.length, 0)
    if (total > BUDGET) {
      fonts.sort((a: any, b: any) => a.bytes.length - b.bytes.length)
      while (fonts.length && total > BUDGET) {
        const dropped = fonts.pop()!
        total -= dropped.bytes.length
      }
    }
  }
  // Prefer Chromium's real layout (deckMeasure) over the CSS approximation: the CSS model has no
  // flexbox/grid engine and guesses block positions, which never matched the deck. Falls back when
  // Electron is absent (selfchecks) or measurement fails.
  let model: DeckModel | null = null
  const canvas = deckCanvasSize(html)
  try {
    if (typeof process.versions.electron === 'string') {
      if (canvas) {
        const { measureDeck } = await import('./deckMeasure')
        model = await measureDeck(html, canvas, (stack) => pickFonts(stack, prefer), assets)
      }
    }
  } catch {
    // P0-B4: Chromium measurement failed ⇒ the CSS approximation lays the deck out.
    recordDegradation('engine')
    model = null
  }
  if (!model) model = htmlToDeckModel(html, prefer)
  if (process.env.FATIAO_DECK_TIMING) {
    try {
      const { appendFileSync } = await import('node:fs')
      appendFileSync(process.env.FATIAO_DECK_TIMING, JSON.stringify({ stage: 'pptx-model', ms: Date.now() - t0All, measured: !!(model && model.slides && model.slides.length) }) + String.fromCharCode(10))
    } catch { /* best effort */ }
  }
  const { deckToPptx } = await import('./pptxOoxml')
  const { images } = collectDataUrlImages(html)
  // Map synthetic mediaRef (data URL) → bytes for pptxOoxml readMedia callback. Keyed by the
  // FULL data URL: an 80-char prefix made two images with matching headers resolve to the same
  // bytes, so both pictures rendered the second image and one ppt/media part vanished (E2 review).
  const byPrefix = new Map<string, Buffer>()
  for (const img of images) byPrefix.set(img.dataUrl, img.bytes)

  const { createHash } = await import('crypto')

  // Vector graphics cannot be expressed as OOXML primitives, so they are rasterized off the live
  // canvas and embedded as pictures. Before this an inline <svg> was skipped by the walk, so a
  // diagram arrived as its labels and nothing else.
  try {
    const { deckGraphicsForModel } = await import('./deckMeasure')
    const jobs = deckGraphicsForModel(model)
    if (jobs.length > 0 && canvas) {
      const { captureElementPngs } = await import('./pdf/rasterPdf')
      const shot = await captureElementPngs(
        html,
        canvas,
        jobs.map((j) => ({ ref: j.ref, slide: j.slide, x: j.x, y: j.y, w: j.w, h: j.h })),
      )
      // The writer only accepts refs shaped <40-hex-sha1>.<ext> (REF_RE); a synthetic graphic-0-0 ref
      // would be dropped without a word, leaving an image block nothing can resolve.
      for (const slide of model.slides) {
        for (const b of slide.blocks) {
          if (b.kind !== 'image' || typeof b.mediaRef !== 'string') continue
          const buf = shot.get(b.mediaRef)
          if (!buf) continue
          b.mediaRef = `${createHash('sha1').update(buf).digest('hex')}.png`
          byPrefix.set(b.mediaRef, buf)
        }
      }
    }
  } catch {
    // P0-B4: an uncapturable graphic degrades to the writer's alt-text placeholder, never to a
    // missing shape — label it so the degraded diagram is not a surprise.
    recordDegradation('engine')
  }

  if (byPrefix.size === 0) return deckToPptx(model, { fonts })
  for (const slide of model.slides) {
    for (const b of slide.blocks) if (b.kind==='image' && typeof (b as any).mediaRef==='string') {
      const pref = (b as any).mediaRef as string
      const buf = byPrefix.get(pref)
      if (buf) {
        const sha = createHash('sha1').update(buf).digest('hex')
        const ext = images.find(im => im.dataUrl === pref)?.ext ?? 'png'
        ;(b as any).mediaRef = `${sha}.${ext}`
        // store for readMedia map keyed by sha.ext
        byPrefix.set((b as any).mediaRef, buf)
      }
    }
  }
  return deckToPptx(model, { readMedia: async (ref:string)=> byPrefix.get(ref) ?? null })
}
