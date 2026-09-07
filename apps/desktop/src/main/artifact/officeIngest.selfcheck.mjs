/**
 * Run: node apps/desktop/src/main/artifact/officeIngest.selfcheck.mjs
 * Pure sanitize + exceljs parse. No electron / officecli.
 */
import { mkdtempSync, writeFileSync, rmSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import ExcelJS from 'exceljs'
import {
  sanitizeOfficeHtml,
  ensurePptxDeck,
  parseXlsxFirstSheet,
} from './officeHtmlSanitize.ts'

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const dirty = `<!DOCTYPE html><html><head>
<script type="importmap">{"imports":{"three":"https://evil"}}</script>
<script>alert(1)</script>
<meta http-equiv="refresh" content="0;url=https://evil">
<style>.ok{color:red}</style>
</head><body>
<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td onclick="alert(2)">2</td></tr></table>
<img src="x" onerror="alert(3)">
<a href="javascript:alert(4)">x</a>
<iframe src="https://evil"></iframe>
</body></html>`

const clean = await sanitizeOfficeHtml(dirty)
assert(!/<script/i.test(clean), 'strips script')
assert(!/importmap/i.test(clean), 'strips importmap')
assert(!/onerror=/i.test(clean), 'strips onerror')
assert(!/onclick=/i.test(clean), 'strips onclick')
assert(!/javascript:/i.test(clean), 'strips javascript: href')
assert(!/<iframe/i.test(clean), 'strips iframe')
assert(!/http-equiv="refresh"/i.test(clean), 'strips meta refresh')
assert(/<style/i.test(clean), 'keeps style')
assert(/<table/i.test(clean), 'keeps table')

const noSlide = await sanitizeOfficeHtml('<html><body><div class="page">Hello</div></body></html>')
const deck = await ensurePptxDeck(noSlide)
assert(/section class="slide"/i.test(deck) || /section class='slide'/i.test(deck), 'ensurePptxDeck wraps body')
assert((await ensurePptxDeck('<html><body><section class="slide">x</section></body></html>')).includes('section'), 'keeps existing slide')

const dir = mkdtempSync(join(tmpdir(), 'fatiao-ingest-'))
const xlsxPath = join(dir, 't.xlsx')
try {
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('发条')
  ws.addRow(['Name', 'Qty'])
  ws.addRow(['widget', 3])
  await wb.xlsx.writeFile(xlsxPath)
  const parsed = await parseXlsxFirstSheet(xlsxPath)
  assert(parsed && parsed.columns[0] === 'Name' && parsed.rows[0][1] === '3', `exceljs first sheet (got ${JSON.stringify(parsed)})`)
} finally {
  rmSync(dir, { recursive: true, force: true })
}

console.log('officeIngest.selfcheck: all passed')
