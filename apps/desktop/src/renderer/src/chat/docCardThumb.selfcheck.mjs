// Selfcheck for the document/table chat-card thumbnail core (Lane L1).
// Pure node, no framework, no DOM. Every check is a NAMED assertion: a failure
// prints `FAIL: <name>` and exits 1.
// Run (from apps/desktop): node src/renderer/src/chat/docCardThumb.selfcheck.mjs
import {
  docCardThumbHtml,
  buildDocCardThumbSrcDoc,
  _selfCheck,
  DOC_THUMB_W,
  DOC_THUMB_H,
  DOC_THUMB_MAX_BLOCKS,
  DOC_THUMB_MAX_ROWS,
  DOC_THUMB_MAX_COLS,
} from './docCardThumb.ts'

let n = 0
function assert(name, cond) {
  n++
  if (!cond) {
    console.error(`FAIL: ${name}`)
    process.exit(1)
  }
}

// ---- constants ----
assert('DOC_THUMB_W is 640', DOC_THUMB_W === 640)
assert('DOC_THUMB_H is 360', DOC_THUMB_H === 360)
assert(`DOC_THUMB_MAX_BLOCKS is ${DOC_THUMB_MAX_BLOCKS}`, DOC_THUMB_MAX_BLOCKS === 14)
assert(`DOC_THUMB_MAX_ROWS is ${DOC_THUMB_MAX_ROWS}`, DOC_THUMB_MAX_ROWS === 12)
assert(`DOC_THUMB_MAX_COLS is ${DOC_THUMB_MAX_COLS}`, DOC_THUMB_MAX_COLS === 8)

// ---- MD document: non-empty HTML with heading + body text ----
const md = docCardThumbHtml({ format: 'document', markdown: '# TitleAAA\n\nBodyBBB text' })
assert('MD document returns non-empty HTML', typeof md === 'string' && md.length > 0)
assert('MD document HTML contains the heading text', md.includes('TitleAAA'))
assert('MD document HTML contains the body text', md.includes('BodyBBB'))

// word shape takes the same branch
const word = docCardThumbHtml({ format: 'word', markdown: '# WordHeading\n\nWordBody' })
assert('word document HTML contains the heading text', word.includes('WordHeading') && word.includes('WordBody'))

// ---- MD truncation happens BEFORE render ----
const blocks = Array.from({ length: 20 }, (_, i) => `BLOK${i}END`).join('\n\n')
const capped = docCardThumbHtml({ format: 'document', markdown: blocks })
assert('MD cap keeps a block within DOC_THUMB_MAX_BLOCKS', capped.includes('BLOK13END'))
assert('MD cap drops a block beyond DOC_THUMB_MAX_BLOCKS', !capped.includes('BLOK14END'))
assert('MD cap drops the last block of a long doc', !capped.includes('BLOK19END'))

// ---- spreadsheet → <table> with header cells + capped rows/cols ----
const ssCols = Array.from({ length: 12 }, (_, i) => `HEAD${i}`)
const ssRows = Array.from({ length: 20 }, (_, r) =>
  Array.from({ length: 12 }, (_, c) => `R${r}C${c}`),
)
const ss = docCardThumbHtml({ format: 'spreadsheet', columns: ssCols, rows: ssRows })
assert('spreadsheet returns a <table>', ss.includes('<table>') && ss.includes('</table>'))
assert('spreadsheet table has the header cells', ss.includes('HEAD0') && ss.includes('HEAD7'))
assert('spreadsheet drops columns beyond DOC_THUMB_MAX_COLS', !ss.includes('HEAD8'))
assert('spreadsheet keeps a body row within DOC_THUMB_MAX_ROWS', ss.includes('R10C0'))
assert('spreadsheet drops rows beyond DOC_THUMB_MAX_ROWS', !ss.includes('R11C0'))
const ssTrs = (ss.match(/<tr>/g) || []).length
assert(`spreadsheet row count <= DOC_THUMB_MAX_ROWS`, ssTrs <= DOC_THUMB_MAX_ROWS)

// ---- sheet (SheetModel) → <table> ----
const sheetModel = {
  version: 1,
  sheets: [
    {
      name: 'Sheet1',
      cells: [
        { ref: 'A1', row: 0, col: 0, value: { t: 's', v: 'SHEET-A' } },
        { ref: 'B1', row: 0, col: 1, value: { t: 's', v: 'SHEET-B' } },
        { ref: 'A2', row: 1, col: 0, value: { t: 'n', v: 7 } },
      ],
      maxRow: 1,
      maxCol: 1,
    },
  ],
}
const sheet = docCardThumbHtml({ format: 'sheet', sheet: sheetModel })
assert('sheet returns a <table>', typeof sheet === 'string' && sheet.includes('<table>'))
assert('sheet table contains a cell text', sheet.includes('SHEET-A'))
assert('sheet table renders numeric cell text', sheet.includes('7'))

// ---- pdf (markdown fallback) → readable text face, not '' ----
const pdfThumb = docCardThumbHtml({ format: 'pdf', markdown: '# PDFTITLE\n\nbody' })
assert('pdf markdown renders through the markdown path', typeof pdfThumb === 'string' && pdfThumb.includes('PDFTITLE'))

// ---- faces owned elsewhere / content-free records → '' ----
assert('html content returns ""', docCardThumbHtml({ format: 'html', html: '<p>x</p>' }) === '')
assert('deck content returns ""', docCardThumbHtml({ format: 'deck', deck: {} }) === '')
assert('image content returns ""', docCardThumbHtml({ format: 'image', dataUrl: 'data:image/png;base64,AA' }) === '')
assert('app content returns ""', docCardThumbHtml({ format: 'app', payload: {} }) === '')

// ---- bad input → '' and never throws ----
for (const bad of [null, undefined, 42, 'nope', {}, { format: 'nope' }]) {
  let out
  let threw = false
  try {
    out = docCardThumbHtml(bad)
  } catch {
    threw = true
  }
  assert(`bad input ${JSON.stringify(bad)} does not throw`, !threw)
  assert(`bad input ${JSON.stringify(bad)} returns ""`, out === '')
}

// ---- escape: raw markup from data must not survive ----
const evil = docCardThumbHtml({ format: 'spreadsheet', columns: ['<script>'], rows: [['&"<>']] })
assert('table cell text is escaped', evil.includes('&lt;script&gt;') && !evil.includes('<script>'))

// ---- buildDocCardThumbSrcDoc ----
const srcDoc = buildDocCardThumbSrcDoc('<h1>Hi</h1>')
assert('srcDoc wraps doctype + html + head', srcDoc.startsWith('<!DOCTYPE html><html><head>'))
assert('srcDoc includes base href="file:///"', srcDoc.includes('<base href="file:///">'))
assert('srcDoc includes an inline <style>', srcDoc.includes('<style>'))
assert('srcDoc declares the 640px surface', srcDoc.includes('640px'))
assert('srcDoc declares the 360px surface', srcDoc.includes('360px'))
assert('srcDoc carries the payload into the body', srcDoc.includes('<h1>Hi</h1>') && srcDoc.endsWith('</body></html>'))
assert('srcDoc has no script tag', !/<script/i.test(srcDoc))
assert('srcDoc has no <link>', !/<link/i.test(srcDoc))
assert('buildDocCardThumbSrcDoc("") returns ""', buildDocCardThumbSrcDoc('') === '')
assert('buildDocCardThumbSrcDoc(blank) returns ""', buildDocCardThumbSrcDoc('   ') === '')

// ---- module self-check ----
assert('_selfCheck() === true', _selfCheck() === true)

console.log(`PASSED ${n} assertions`)
