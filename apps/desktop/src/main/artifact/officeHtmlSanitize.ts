import { readFileSync } from 'fs'
// ponytail: heavy deps (exceljs/jszip/linkedom) are lazy-loaded per function so
// artifact/tools dynamic import (non-office path) does not pull the ~2MB adapters chunk.
// Upgrade when bundling changes or when static import is needed for tree-shaking.

/** Schema caps (artifact/schema.ts spreadsheet + html). */
export const SHEET_MAX_COLS = 64
export const SHEET_MAX_ROWS = 2000
export const HTML_MAX_CHARS = 1_048_576

const DROP_TAGS = new Set(['script', 'noscript', 'iframe', 'object', 'embed', 'applet'])

function serializeDocument(document: Document): string {
  const html = document.documentElement?.outerHTML ?? ''
  if (!html) return ''
  if (/^<!DOCTYPE/i.test(html)) return html
  return `<!DOCTYPE html>\n${html}`
}

function scrubAttrs(el: Element): void {
  const attrs = Array.from(el.attributes)
  for (const a of attrs) {
    const name = a.name.toLowerCase()
    const val = (a.value ?? '').trim()
    if (name.startsWith('on')) {
      el.removeAttribute(a.name)
      continue
    }
    if (name === 'href' || name === 'src' || name === 'xlink:href' || name === 'action' || name === 'formaction') {
      const low = val.toLowerCase()
      if (low.startsWith('javascript:') || low.startsWith('data:text/html')) {
        el.removeAttribute(a.name)
      }
    }
  }
}

function walkDrop(root: ParentNode): void {
  const kids = Array.from(root.childNodes)
  for (const child of kids) {
    if (child.nodeType !== 1) continue
    const el = child as Element
    const tag = el.tagName.toLowerCase()
    if (DROP_TAGS.has(tag)) {
      el.remove()
      continue
    }
    if (tag === 'meta') {
      const http = (el.getAttribute('http-equiv') ?? '').toLowerCase()
      if (http === 'refresh') {
        el.remove()
        continue
      }
    }
    if (tag === 'link') {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase()
      if (rel.includes('stylesheet') || rel.includes('preload') || rel.includes('modulepreload')) {
        el.remove()
        continue
      }
    }
    scrubAttrs(el)
    walkDrop(el)
  }
}

/** Strip scripts / handlers / nested frames. Keep `<style>` and tables. */
export async function sanitizeOfficeHtml(html: string): Promise<string> {
  const { parseHTML } = await import('linkedom')
  const { document } = parseHTML(html)
  walkDrop(document)
  return serializeDocument(document)
}

/**
 * PresentationEditor keys off `section.slide`.
 * If the parsed HTML already has them, leave structure.
 * Else wrap body as one slide so the deck editor still mounts.
 */
export async function ensurePptxDeck(html: string): Promise<string> {
  const { parseHTML } = await import('linkedom')
  const { document } = parseHTML(html)
  if (document.querySelector('section.slide')) {
    return serializeDocument(document)
  }
  const body = document.body
  if (!body) {
    const root = document.documentElement
    if (!root) return html
    root.innerHTML = `<body><section class="slide">${root.innerHTML}</section></body>`
    return serializeDocument(document)
  }
  const inner = body.innerHTML
  body.innerHTML = `<section class="slide">${inner}</section>`
  return serializeDocument(document)
}

function cellStr(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim()
}

export function colLetter(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

export function capSheet(sheet: { columns: string[]; rows: string[][] }): {
  columns: string[]
  rows: string[][]
} {
  const columns = (sheet.columns.length ? sheet.columns : ['A']).slice(0, SHEET_MAX_COLS)
  const width = columns.length
  const rows = sheet.rows.slice(0, SHEET_MAX_ROWS).map((r) => {
    const next = r.slice(0, width)
    while (next.length < width) next.push('')
    return next
  })
  return {
    columns,
    rows: rows.length > 0 ? rows : [columns.map(() => '')],
  }
}

function excelCellText(value: unknown): string {
  if (value == null) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  if (typeof value === 'object') {
    const v = value as {
      text?: unknown
      result?: unknown
      formula?: unknown
      richText?: { text?: string }[]
      hyperlink?: unknown
      error?: unknown
    }
    if (Array.isArray(v.richText)) return v.richText.map((t) => t.text ?? '').join('')
    if (v.result != null) return excelCellText(v.result)
    if (typeof v.text === 'string') return v.text
    if (typeof v.formula === 'string') return `=${v.formula.replace(/^=/, '')}`
    if (typeof v.error === 'string') return v.error
  }
  return String(value)
}

/** First worksheet only. Empty book → one blank cell. Null = unreadable. */
export async function parseXlsxFirstSheet(
  abs: string,
  signal?: AbortSignal,
): Promise<{ columns: string[]; rows: string[][] } | null> {
  signal?.throwIfAborted?.()
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  try {
    await wb.xlsx.readFile(abs)
  } catch (e) {
    if ((e as DOMException)?.name === 'AbortError' || signal?.aborted) throw e
    return null
  }
  signal?.throwIfAborted?.()
  const ws = wb.worksheets[0]
  if (!ws) return { columns: ['A'], rows: [['']] }
  const maxCol = Math.min(Math.max(ws.columnCount || 0, 1), SHEET_MAX_COLS)
  const maxRow = Math.min(Math.max(ws.rowCount || 0, 1), SHEET_MAX_ROWS)
  const headerRow = ws.getRow(1)
  const columns: string[] = []
  for (let c = 1; c <= maxCol; c++) {
    const t = excelCellText(headerRow.getCell(c).value)
    columns.push(t || colLetter(c - 1))
  }
  const rows: string[][] = []
  for (let r = 2; r <= maxRow; r++) {
    const row = ws.getRow(r)
    const arr: string[] = []
    for (let c = 1; c <= maxCol; c++) {
      arr.push(excelCellText(row.getCell(c).value))
    }
    rows.push(arr)
  }
  return capSheet({ columns, rows })
}

/** CSV via exceljs. Null = unreadable. Caller must fail-open file if dims exceed caps. */
export async function parseCsvSheet(
  abs: string,
): Promise<{ columns: string[]; rows: string[][]; colCount: number; rowCount: number } | null> {
  const { default: ExcelJS } = await import('exceljs')
  const wb = new ExcelJS.Workbook()
  try {
    await wb.csv.readFile(abs)
  } catch {
    return null
  }
  const ws = wb.worksheets[0]
  if (!ws) return { columns: ['A'], rows: [['']], colCount: 1, rowCount: 1 }
  const colCount = Math.max(ws.columnCount || 0, 1)
  const rowCount = Math.max(ws.rowCount || 0, 1)
  const maxCol = Math.min(colCount, SHEET_MAX_COLS)
  const maxRow = Math.min(rowCount, SHEET_MAX_ROWS)
  const headerRow = ws.getRow(1)
  const columns: string[] = []
  for (let c = 1; c <= maxCol; c++) {
    const t = excelCellText(headerRow.getCell(c).value)
    columns.push(t || colLetter(c - 1))
  }
  const rows: string[][] = []
  for (let r = 2; r <= maxRow; r++) {
    const row = ws.getRow(r)
    const arr: string[] = []
    for (let c = 1; c <= maxCol; c++) {
      arr.push(excelCellText(row.getCell(c).value))
    }
    rows.push(arr)
  }
  const sheet = capSheet({ columns, rows })
  return { ...sheet, colCount, rowCount }
}

function esc(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function xmlDecode(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function allTexts(xml: string, tag: string): string[] {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'g')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) out.push(xmlDecode(m[1]))
  return out
}

function wrapHtml(body: string, title: string): string {
  return `<!DOCTYPE html>
<html><head><meta charset="UTF-8"><title>${esc(title)}</title>
<style>
body{font-family:system-ui,sans-serif;line-height:1.6;color:#111;max-width:800px;margin:24px auto;padding:0 16px}
table{border-collapse:collapse;width:100%;margin:12px 0}
td,th{border:1px solid #ccc;padding:6px 8px}
section.slide{width:1280px;height:720px;box-sizing:border-box;padding:48px;overflow:hidden;page-break-after:always}
</style></head><body>${body}</body></html>`
}

function runToHtml(rXml: string): string {
  const texts = allTexts(rXml, 'w:t').join('')
  if (!texts) return rXml.includes('<w:br') || rXml.includes('<w:cr') ? '<br>' : ''
  let inner = esc(texts)
  const bOff = /<w:b\b[^>]*w:val="(?:0|false)"/i.test(rXml)
  const iOff = /<w:i\b[^>]*w:val="(?:0|false)"/i.test(rXml)
  if (!bOff && /<w:b\b/.test(rXml)) inner = `<strong>${inner}</strong>`
  if (!iOff && /<w:i\b/.test(rXml)) inner = `<em>${inner}</em>`
  return inner
}

function paraToHtml(pXml: string): string {
  const style = /<w:pStyle[^>]*w:val="([^"]+)"/.exec(pXml)?.[1] ?? ''
  const runs = pXml.match(/<w:r[\s>][\s\S]*?<\/w:r>/g) ?? []
  const inner = runs.map(runToHtml).join('') || esc(allTexts(pXml, 'w:t').join(''))
  const low = style.toLowerCase()
  if (/heading\s*1|heading1|^h1$/.test(low)) return `<h1>${inner}</h1>`
  if (/heading\s*2|heading2|^h2$/.test(low)) return `<h2>${inner}</h2>`
  if (/heading\s*3|heading3|^h3$/.test(low)) return `<h3>${inner}</h3>`
  return inner.trim() ? `<p>${inner}</p>` : ''
}

function cellToHtml(tcXml: string): string {
  const paras = tcXml.match(/<w:p[\s>][\s\S]*?<\/w:p>/g) ?? []
  const text = paras.map((p) => allTexts(p, 'w:t').join('')).join(' ').trim()
  return `<td>${esc(text)}</td>`
}

function tblToHtml(tblXml: string): string {
  const rows = tblXml.match(/<w:tr[\s>][\s\S]*?<\/w:tr>/g) ?? []
  const trs = rows.map((tr) => {
    const cells = tr.match(/<w:tc[\s>][\s\S]*?<\/w:tc>/g) ?? []
    return `<tr>${cells.map(cellToHtml).join('')}</tr>`
  })
  return `<table>${trs.join('')}</table>`
}

function bodyToHtml(bodyXml: string): string {
  const blocks = bodyXml.match(/<w:tbl[\s>][\s\S]*?<\/w:tbl>|<w:p[\s>][\s\S]*?<\/w:p>/g) ?? []
  if (blocks.length === 0) {
    const t = allTexts(bodyXml, 'w:t').join('')
    return t ? `<p>${esc(t)}</p>` : ''
  }
  return blocks.map((b) => (b.startsWith('<w:tbl') ? tblToHtml(b) : paraToHtml(b))).join('')
}

async function loadZip(abs: string, signal?: AbortSignal): Promise<import('jszip')> {
  signal?.throwIfAborted?.()
  const buf = readFileSync(abs)
  signal?.throwIfAborted?.()
  const { default: JSZipCtor } = await import('jszip')
  // JSZip.loadAsync has no native signal; wrap so abort during zip parse surfaces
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

/** Lossy: paragraphs/headings/tables/bold/italic. No images. */
export async function parseDocxToHtml(abs: string, signal?: AbortSignal): Promise<string | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal)
    const file = zip.file('word/document.xml')
    if (!file) return null
    const xml = await file.async('string')
    const body = /<w:body[\s>][\s\S]*<\/w:body>/.exec(xml)?.[0] ?? xml
    const inner = bodyToHtml(body)
    if (!inner.trim()) return null
    const html = wrapHtml(inner, 'document')
    if (html.length > HTML_MAX_CHARS) return null
    return html
  } catch {
    return null
  }
}

function slideToSection(xml: string, index: number): string {
  const bg = /<a:srgbClr[^>]*val="([0-9A-Fa-f]{6})"/.exec(xml)?.[1]
  const texts = allTexts(xml, 'a:t').map((t) => t.trim()).filter(Boolean)
  const paras = texts.length
    ? texts.map((t) => `<p>${esc(t)}</p>`).join('')
    : `<p>Slide ${index + 1}</p>`
  const style = bg ? ` style="background:#${bg};color:#fff"` : ''
  return `<section class="slide"${style}>${paras}</section>`
}

/** Lossy: per-slide text boxes + solid fill. No shapes/images. */
export async function parsePptxToHtml(abs: string, signal?: AbortSignal): Promise<string | null> {
  try {
    signal?.throwIfAborted?.()
    const zip = await loadZip(abs, signal) as import('jszip')
    const names = Object.keys(zip.files)
      .filter((n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n))
      .sort((a, b) => {
        const na = Number(/slide(\d+)\.xml/i.exec(a)?.[1] ?? 0)
        const nb = Number(/slide(\d+)\.xml/i.exec(b)?.[1] ?? 0)
        return na - nb
      })
    if (names.length === 0) return null
    const sections: string[] = []
    for (let i = 0; i < names.length; i++) {
      const file = zip.file(names[i])
      if (!file) continue
      const xml = await file.async('string')
      sections.push(slideToSection(xml, i))
    }
    if (sections.length === 0) return null
    const html = await ensurePptxDeck(wrapHtml(sections.join(''), 'slides'))
    if (html.length > HTML_MAX_CHARS) return null
    return html
  } catch {
    return null
  }
}
