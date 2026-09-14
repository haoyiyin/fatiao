import { Document, Packer, Paragraph, TextRun, HeadingLevel } from 'docx'
import type { ArtifactDocumentType } from './schema'
import type { SheetCell, SheetModel } from './officeModel'
import { resolveArtifactPath } from './store'
import { existsSync, readFileSync } from 'fs'
import { extname } from 'path'

// ── Types ──

export interface ExportResult {
  filename: string
  ext: string
  buffer: Buffer
}

export interface ExportFormat {
  ext: string
  binary: boolean
}

// ── Image helpers (F2) ──
const IMAGE_ALLOWED_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'svg'])

function mimeToImageExt(mime: string): string | null {
  const m = mime.toLowerCase().split(';')[0].trim()
  switch (m) {
    case 'image/png': return 'png'
    case 'image/jpeg':
    case 'image/jpg': return 'jpg'
    case 'image/gif': return 'gif'
    case 'image/bmp': return 'bmp'
    case 'image/webp': return 'webp'
    case 'image/svg+xml': return 'svg'
    default: return null
  }
}

// ── Filename sanitizer ──

const ILLEGAL_CHARS_RE = /[\\/:*?"<>|\x00-\x1f]/g

function sanitizeFilename(title: string): string {
  let safe = title.replace(ILLEGAL_CHARS_RE, '')
  // Trim leading/trailing dots and spaces
  safe = safe.replace(/^[. ]+/, '').replace(/[. ]+$/, '')
  if (safe.length === 0) return 'artifact'
  return safe
}

// ── Export filename ──
// An artifact's `title` already contains its extension (the chat card shows "notes.md"),
// so naively appending the target ext yields a doubled extension (报告.docx.docx).
// REPLACE the trailing extension instead of stacking it.
const TRAILING_EXT_RE = /(?:\.[^.\s]*)?[.\s]*$/

export function exportFileName(title: string | undefined, ext: string, fallback = 'artifact'): string {
  // `title` can carry path structure — an imported file's name may be "a/b.md", "../../x" or
  // "C:\Users\y\x.docx" — and it flows straight into dialog defaultPath, which would point the
  // save dialog outside the intended directory. Keep only the last real path segment
  // (dropping empty / "." / ".." traversal segments) so the result is always a plain file name.
  const leaf = (title ?? '').split(/[\\/]/).filter((s) => s !== '' && s !== '.' && s !== '..').pop() ?? ''
  // Drop only the last extension (and any trailing dot/space: "notes." → "notes"), then append.
  // Leading dots are a NAME, not an extension, so they are held back first: that keeps dotfiles
  // ("..hidden" → ".hidden.pdf") while a dots-only/empty base (".", "..", "...") still falls back.
  const body = leaf.replace(/^\.+/, '').replace(TRAILING_EXT_RE, '')
  const base = (leaf.startsWith('.') ? '.' : '') + body
  return `${body ? base : fallback}.${ext}`
}

// ── Resolve export format ──

export function resolveExportFormat(
  doc: ArtifactDocumentType,
  binary: boolean,
  ext?: string,
): ExportFormat {
  switch (doc.content.format) {
    case 'document': {
      // ponytail: ext overrides sourcePath; keeps txt/json/js md routing simple. Add more exts when menus need them.
      if (ext === 'docx') return { ext: 'docx', binary: true }
      if (ext === 'md') return { ext: 'md', binary: false }
      const src = typeof doc.sourcePath === 'string' ? extname(doc.sourcePath).replace(/^\./, '').toLowerCase() : ''
      if (src === 'txt' || src === 'json' || src === 'js') return { ext: src, binary: false }
      return { ext: 'md', binary: false }
    }
    case 'word':
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'deck':
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      if (ext === 'pptx') return { ext: 'pptx', binary: true }
      return { ext: 'pptx', binary: true }
    case 'doc':
      if (ext === 'md') return { ext: 'md', binary: false }
      if (ext === 'docx') return { ext: 'docx', binary: true }
      return { ext: 'docx', binary: true }
    case 'sheet': {
      // ponytail: sheet single ext override; binary flag fallback kept simple.
      if (ext === 'csv') return { ext: 'csv', binary: false }
      if (ext === 'xlsx') return { ext: 'xlsx', binary: true }
      return { ext: 'xlsx', binary: true }
    }
    case 'spreadsheet': {
      if (ext === 'csv') return { ext: 'csv', binary: false }
      if (ext === 'xlsx') return { ext: 'xlsx', binary: true }
      return binary ? { ext: 'xlsx', binary: true } : { ext: 'csv', binary: false }
    }
    case 'html': {
      // ponytail: html never exports as html file; pdf default. Add html ext when menu needs it.
      if (ext === 'pptx') return { ext: 'pptx', binary: true }
      if (ext === 'pdf') return { ext: 'pdf', binary: true }
      return { ext: 'pdf', binary: true }
    }
    case 'pdf':
      return { ext: 'pdf', binary: true }
    case 'file': {
      const e = extname(doc.content.path).replace(/^\./, '').toLowerCase() || 'bin'
      return { ext: e, binary: true }
    }
    case 'image': {
      const c = doc.content as { format: 'image'; path?: string; dataUrl?: string }
      if (typeof c.path === 'string' && c.path) {
        const e = extname(c.path).replace(/^\./, '').toLowerCase()
        if (e && IMAGE_ALLOWED_EXTS.has(e)) return { ext: e, binary: true }
        return { ext: 'bin', binary: true }
      }
      if (typeof c.dataUrl === 'string' && c.dataUrl) {
        const comma = c.dataUrl.indexOf(',')
        const header = comma === -1 ? c.dataUrl : c.dataUrl.slice(0, comma)
        const mimeMatch = /^data:([^;,]+)/i.exec(header)
        const mime = mimeMatch ? mimeMatch[1] : ''
        const mapped = mime ? mimeToImageExt(mime) : null
        return { ext: mapped ?? 'bin', binary: true }
      }
      throw new Error('Image artifact has no source')
    }
    default:
      throw new Error(`Unsupported artifact format: ${(doc.content as { format: string }).format}`)
  }
}

// ── v1 Markdown → docx paragraphs ──
// Simple line-based parser: headers, bullets, fenced code blocks, plain text.
// No full Markdown engine — kept intentionally small for v1.

function markdownToDocxChildren(
  markdown: string,
): Paragraph[] {
  const lines = markdown.split('\n')
  const children: Paragraph[] = []
  let inCodeBlock = false
  const codeLines: string[] = []

  function flushCodeBlock(): void {
    if (codeLines.length === 0) return
    for (const cl of codeLines) {
      children.push(
        new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [new TextRun({ text: cl || ' ', font: 'Courier New', size: 20 })],
        }),
      )
    }
    codeLines.length = 0
  }

  for (const raw of lines) {
    const line = raw.trimEnd()

    // Fenced code block toggle
    if (line.startsWith('```')) {
      if (inCodeBlock) {
        flushCodeBlock()
        inCodeBlock = false
      } else {
        flushCodeBlock() // flush preceding paragraphs-in-progress isn't needed —
        // just close any open non-code context
        inCodeBlock = true
      }
      continue
    }

    if (inCodeBlock) {
      codeLines.push(line)
      continue
    }

    // Empty line → blank paragraph
    if (line.trim() === '') {
      children.push(new Paragraph({ spacing: { before: 0, after: 0 }, children: [] }))
      continue
    }

    // Heading 1
    const h1 = /^# (.+)$/.exec(line)
    if (h1) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_1,
          spacing: { before: 240, after: 120 },
          children: [new TextRun({ text: h1[1], bold: true, size: 32 })],
        }),
      )
      continue
    }

    // Heading 2
    const h2 = /^## (.+)$/.exec(line)
    if (h2) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_2,
          spacing: { before: 200, after: 100 },
          children: [new TextRun({ text: h2[1], bold: true, size: 28 })],
        }),
      )
      continue
    }

    // Heading 3
    const h3 = /^### (.+)$/.exec(line)
    if (h3) {
      children.push(
        new Paragraph({
          heading: HeadingLevel.HEADING_3,
          spacing: { before: 160, after: 80 },
          children: [new TextRun({ text: h3[1], bold: true, size: 24 })],
        }),
      )
      continue
    }

    // Bullet: "- " or "* "
    const bullet = /^[-*] (.+)$/.exec(line)
    if (bullet) {
      children.push(
        new Paragraph({
          spacing: { before: 0, after: 0 },
          children: [new TextRun({ text: `• ${bullet[1]}`, size: 22 })],
          indent: { left: 360 },
        }),
      )
      continue
    }

    // Plain paragraph
    children.push(
      new Paragraph({
        spacing: { before: 0, after: 60 },
        children: [new TextRun({ text: line, size: 22 })],
      }),
    )
  }

  // Close any dangling code block
  flushCodeBlock()

  return children
}

// ── CSV quoting (RFC4180-ish) ──

function csvQuote(value: string): string {
  // Mitigate CSV injection: prefix with single quote when first char is a formula trigger
  // Ref: OWASP CSV Injection
  // Exempt plain numbers: '-5' is data, not a formula, and prefixing it silently turns the
  // number into text for every downstream CSV parser (Excel/Sheets/pandas).
  // '-5%' / '-$5' are NOT exempt — those need a real expression parser, which is out of scope.
  const isNumber = value.length > 0 && /^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(value.trim())
  const dangerous = value.length > 0 && /^[=+\-@\t]/.test(value)
  let safe = dangerous && !isNumber ? `'${value}` : value
  if (!safe.includes(',') && !safe.includes('"') && !safe.includes('\n') && !safe.includes('\r')) {
    return safe
  }
  return `"${safe.replace(/"/g, '""')}"`
}

// ── Legacy `spreadsheet` content → SheetModel ──
// The legacy shape ({ columns, rows }) has no cell/coordinate model, so map it positionally:
// header row is row 1, data rows follow. Every cell (including empty strings) is emitted so row
// structure — and therefore the sheet's dimensions — survives the round trip instead of collapsing.

function colLetterOf(index: number): string {
  let n = index
  let s = ''
  do {
    s = String.fromCharCode(65 + (n % 26)) + s
    n = Math.floor(n / 26) - 1
  } while (n >= 0)
  return s
}

function spreadsheetToSheetModel(columns: string[], rows: string[][]): SheetModel {
  const cells: SheetCell[] = []
  let maxRow = 0
  let maxCol = 0
  const put = (row: number, col: number, v: string): void => {
    cells.push({ ref: `${colLetterOf(col)}${row + 1}`, row, col, value: { t: 's', v } })
    if (row > maxRow) maxRow = row
    if (col > maxCol) maxCol = col
  }
  columns.forEach((header, c) => put(0, c, header))
  rows.forEach((dataRow, ri) => dataRow.forEach((v, c) => put(ri + 1, c, v)))
  return { version: 1, sheets: [{ name: 'Sheet1', cells, maxRow, maxCol }] }
}

// ── Package shape normalizer for third-party writers ──
// `Packer.toBuffer` from the `docx` library is jszip-backed with `createFolders` left at its default:
// it synthesizes `dir/` entries and stores parts uncompressed, neither of which our own writers emit
// (see apps/desktop/scripts/opcPackageConventions.selfcheck.mjs, which pins both). Re-packing the same
// members through jszip with folders dropped is a shape change only — no content is touched.
async function repackOoxmlConventionally(buf: Buffer): Promise<Buffer> {
  const { default: JSZip } = await import('jszip')
  const src = await JSZip.loadAsync(buf)
  const out = new JSZip()
  // Copy FILE members only into a fresh container. Do NOT `src.remove('word/')` — jszip's remove()
  // delete a folder together with everything under it, which silently emptied the package the first
  // time this was written (the gate's XSD check still "passed" because the one remaining member,
  // [Content_Types].xml, is itself valid).
  for (const [name, entry] of Object.entries(src.files)) {
    if ((entry as { dir?: boolean }).dir) continue
    out.file(name, await (entry as { async(t: 'nodebuffer'): Promise<Buffer> }).async('nodebuffer'), {
      createFolders: false,
    })
  }
  return out.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
}

// ── Main export ──

export async function exportArtifactFile(
  doc: ArtifactDocumentType,
  opts?: { binary?: boolean; ext?: string },
): Promise<ExportResult> {
  const binary = opts?.binary ?? false
  const ext = opts?.ext
  const format = resolveExportFormat(doc, binary, ext)
  const safeName = sanitizeFilename(doc.title)

  if (doc.content.format === 'file') {
    const abs = resolveArtifactPath(doc.content.path)
    if (!existsSync(abs)) throw new Error('File not found')
    const buffer = readFileSync(abs)
    const e = extname(abs).replace(/^\./, '') || 'bin'
    return { filename: `${safeName}.${e}`, ext: e, buffer }
  }

  if (doc.content.format === 'image') {
    const c = doc.content as { format: 'image'; path?: string; dataUrl?: string }
    if (typeof c.path === 'string' && c.path) {
      const abs = resolveArtifactPath(c.path)
      if (!existsSync(abs)) throw new Error('File not found')
      const buffer = readFileSync(abs)
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer }
    }
    if (typeof c.dataUrl === 'string' && c.dataUrl) {
      const comma = c.dataUrl.indexOf(',')
      if (comma === -1) throw new Error('Image artifact has no source')
      const b64 = c.dataUrl.slice(comma + 1)
      const buffer = Buffer.from(b64, 'base64')
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer }
    }
    throw new Error('Image artifact has no source')
  }

  switch (format.ext) {
    // ── DOCX ──
    case 'docx': {
      if ((doc.content as { format: string }).format === 'doc') {
        const { docToDocx } = await import('./docxOoxml')
        const m = (doc.content as { format: 'doc'; doc: import('./officeModel').DocModel }).doc
        const docxBuf = await docToDocx(m)
        return { filename: `${safeName}.docx`, ext: 'docx', buffer: docxBuf }
      }
      let markdown: string
      if (doc.content.format === 'html') {
        const TurndownService = (await import('turndown')).default
        const td = new TurndownService({
          headingStyle: 'atx',
          bulletListMarker: '-',
          codeBlockStyle: 'fenced',
          emDelimiter: '*',
        })
        markdown = td.turndown(doc.content.html)
      } else if (doc.content.format === 'word' || doc.content.format === 'document') {
        markdown = doc.content.markdown
      } else {
        throw new Error('Content format mismatch for docx export')
      }
      const docxDoc = new Document({
        sections: [
          {
            properties: {},
            children: markdownToDocxChildren(markdown),
          },
        ],
      })
      const buf = await repackOoxmlConventionally(Buffer.from(await Packer.toBuffer(docxDoc)))
      return { filename: `${safeName}.docx`, ext: 'docx', buffer: buf }
    }

    // ── XLSX ──
    case 'xlsx': {
      if (doc.content.format === 'sheet') {
        const { sheetToXlsx } = await import('./xlsxOoxml')
        const buf = await sheetToXlsx(doc.content.sheet)
        return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: buf }
      }
      if (doc.content.format !== 'spreadsheet') {
        throw new Error('Content format mismatch for xlsx export')
      }
      // Legacy `spreadsheet` content goes through the same validated writer as `sheet` content.
      // ExcelJS's styles.xml puts an empty <ext/> inside <extLst>, which Excel tolerates but strict
      // ISO-IEC29500 validation (and picky third-party consumers) rejects — so it is not used to
      // write xlsx here any more. CSV (`officeHtmlSanitize.ts`) is unaffected.
      const { sheetToXlsx } = await import('./xlsxOoxml')
      const buf = await sheetToXlsx(spreadsheetToSheetModel(doc.content.columns, doc.content.rows))
      return { filename: `${safeName}.xlsx`, ext: 'xlsx', buffer: buf }
    }

    // ── MD / TXT / JSON (document markdown bytes, original ext) ──
    case 'md':
    case 'txt':
    case 'json': {
      const fmt = doc.content.format
      if (fmt !== 'document' && fmt !== 'word') {
        throw new Error(`Content format mismatch for ${format.ext} export`)
      }
      const buf = Buffer.from((doc.content as { markdown: string }).markdown, 'utf-8')
      return { filename: `${safeName}.${format.ext}`, ext: format.ext, buffer: buf }
    }

    // ── CSV ──
    case 'csv': {
      if (doc.content.format !== 'spreadsheet') {
        throw new Error('Content format mismatch for csv export')
      }
      const lines: string[] = []
      // Header
      lines.push(doc.content.columns.map(csvQuote).join(','))
      // Rows
      for (const row of doc.content.rows) {
        lines.push(row.map(csvQuote).join(','))
      }
      const buf = Buffer.from(lines.join('\r\n') + '\r\n', 'utf-8')
      return { filename: `${safeName}.csv`, ext: 'csv', buffer: buf }
    }

    // ── HTML (non-binary) ──
    case 'html': {
      if (doc.content.format !== 'html') {
        throw new Error('Content format mismatch for html export')
      }
      const buf = Buffer.from(doc.content.html, 'utf-8')
      return { filename: `${safeName}.html`, ext: 'html', buffer: buf }
    }

    // ── PPTX (deck → pptxOoxml, html → htmlToPptxBuffer) ──
    case 'pptx': {
      if ((doc.content as { format: string }).format === 'deck') {
        const { deckToPptx } = await import('./pptxOoxml')
        const deck = (doc.content as { format: 'deck'; deck: import('./officeModel').DeckModel }).deck
        // ponytail: artifactId available on doc.id; readMediaFile is content-addressed + bounded; non-fatal — placeholders on miss. Upgrade when sidecars grow >64MB (paginate).
        let pptxBuf: Buffer
        try {
          const { readMediaFile } = await import('./pptxMedia')
          pptxBuf = await deckToPptx(deck, { artifactId: doc.id, readMedia: (ref: string) => readMediaFile(doc.id, ref) })
        } catch {
          pptxBuf = await deckToPptx(deck)
        }
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf }
      }
      if (doc.content.format === 'html') {
        const { htmlToPptxBuffer } = await import('./exportFormats')
        const pptxBuf = await htmlToPptxBuffer(doc.content.html)
        return { filename: `${safeName}.pptx`, ext: 'pptx', buffer: pptxBuf }
      }
      throw new Error('Content format mismatch for pptx export')
    }

    // ── PDF ──
    case 'pdf': {
      if ((doc.content as { format: string }).format === 'deck') {
        const deck = (doc.content as { format: 'deck'; deck: import('./officeModel').DeckModel }).deck
        const { renderDeck } = await import('./renderDeck')
        let html: string
        try {
          const { readMediaFile } = await import('./pptxMedia')
          const cache = new Map<string, string>()
          const refs = new Set<string>()
          for (const s of deck.slides ?? []) {
            for (const b of (s as unknown as { blocks: unknown[] }).blocks ?? []) {
              const r = (b as Record<string, unknown>).mediaRef
              if (typeof r === 'string' && r) refs.add(r)
              const f = (b as Record<string, unknown>).fill as Record<string, unknown> | undefined
              const fr = f?.mediaRef
              if (typeof fr === 'string' && fr) refs.add(fr)
            }
          }
          for (const ref of refs) {
            try {
              const bytes = await readMediaFile(doc.id, ref)
              if (bytes) {
                const ext2 = ref.split('.').pop()?.toLowerCase() ?? 'png'
                const mimeMap: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp', svg: 'image/svg+xml' }
                const mime = mimeMap[ext2] ?? 'image/png'
                cache.set(ref, `data:${mime};base64,${bytes.toString('base64')}`)
              }
            } catch {}
          }
          html = renderDeck(deck, { mediaDataUri: (ref: string) => cache.get(ref) ?? null })
        } catch {
          html = renderDeck(deck)
        }
        const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
        // deck → PDF: pass the 'deck' print profile so one slide lands per page at the
        // slide aspect ratio (1280x720, no margin). Preferring the CSS page size makes
        // the profile's @page size/margins actually win over the printToPDF default.
        const result = await ensureHtmlPdfGenerated(
          { id: doc.id, html },
          { preferCssPageSize: true, format: 'deck' },
        )
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      if (doc.content.format === 'html') {
        // HTML artifact → PDF via hidden BrowserWindow printToPDF.
        // Deliberately NO print profile here: this path is arbitrary author HTML (which
        // may carry its own print CSS, e.g. renderDeck's data-deck-print) and it does not
                // ask printToPDF to prefer the CSS page size, so a profile @page size/margins
        // would be ignored while its page-break rules would still re-paginate the document — changing existing
        // export output without the intended benefit. Keep the neutral default.
        const { ensureHtmlPdfGenerated } = await import('./pdf/generate')
        const result = await ensureHtmlPdfGenerated({
          id: doc.id,
          html: doc.content.html,
        })
        const abs = resolveArtifactPath(result.pdfFile)
        const buffer = readFileSync(abs)
        return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
      }
      if (doc.content.format !== 'pdf') {
        throw new Error('Content format mismatch for pdf export')
      }
      // Resolve the PDF file path: use stored pdfFile if available and exists;
      // otherwise regenerate from markdown.
      let pdfFileRel = doc.content.pdfFile ?? null
      if (pdfFileRel) {
        const abs = resolveArtifactPath(pdfFileRel)
        if (!existsSync(abs)) pdfFileRel = null
      }
      if (!pdfFileRel) {
        // Regenerate PDF from markdown
        const { ensurePdfGenerated } = await import('./pdf/generate')
        const result = await ensurePdfGenerated({
          id: doc.id,
          markdown: doc.content.markdown,
          pdfFile: doc.content.pdfFile,
        })
        pdfFileRel = result.pdfFile
      }
      const abs = resolveArtifactPath(pdfFileRel)
      const buffer = readFileSync(abs)
      return { filename: `${safeName}.pdf`, ext: 'pdf', buffer }
    }

    default:
      throw new Error(`Unsupported export ext: ${format.ext}`)
  }
}
