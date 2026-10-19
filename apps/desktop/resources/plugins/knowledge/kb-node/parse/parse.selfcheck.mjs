#!/usr/bin/env node
// kb-node/parse/parse.selfcheck.mjs — L2 gate for the pure-Node parser.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/parse/parse.selfcheck.mjs
//
// Plain node, no framework. Fixtures are built in a fresh temp dir (paths from
// import.meta.url, never process.cwd()). Selfchecks may use host node_modules
// (jszip / @napi-rs/canvas) to *build* fixtures; shipped parse code may not.
// OCR and whisper need the staged <pack>/vendor payload; when it is absent the
// recognition assertions SKIP (the explicit-error assertion still runs).

import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { deflateSync } from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = dirname(dirname(HERE))
const REPO = resolve(HERE, '..', '..', '..', '..', '..', '..', '..')
const require = createRequire(join(REPO, 'package.json'))

const { parseFile } = await import(pathToFileURL(join(HERE, 'index.mjs')).href)
const { extractPdf } = await import(pathToFileURL(join(HERE, 'pdf.mjs')).href)
const { KbError, KB_ERROR } = await import(pathToFileURL(join(HERE, '..', 'errors.mjs')).href)
const { ocrStatus } = await import(pathToFileURL(join(HERE, 'ocr.mjs')).href)
const { whisperStatus } = await import(pathToFileURL(join(HERE, 'audio.mjs')).href)

const JSZip = require('jszip')
let canvas = null
try { canvas = require('@napi-rs/canvas') } catch { canvas = null }

let passed = 0
let failed = 0
let skipped = 0
function check(label, cond, detail) {
  if (cond) { passed++; console.log('PASS:', label) }
  else { failed++; console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`) }
}
function skip(label, why) { skipped++; console.log('SKIP:', label, why ? `(${why})` : '') }

const TMP = mkdtempSync(join(tmpdir(), 'l2-parse-'))

// ── fixture builders ────────────────────────────────────────────────────────
async function writeZip(files, out) {
  const z = new JSZip()
  for (const [name, content] of Object.entries(files)) z.file(name, content)
  writeFileSync(out, await z.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }))
}

function buildPdf(lines, { withText = true } = {}) {
  const content = withText
    ? `BT /F1 12 Tf 72 700 Td ${lines.map((l, i) => `(${l}) Tj${i < lines.length - 1 ? ' 0 -20 Td' : ''}`).join(' ')} ET`
    : 'BT /F1 12 Tf 72 700 Td ET 0 0 100 100 re f'
  const comp = deflateSync(Buffer.from(content, 'latin1'))
  const S = (s) => Buffer.from(s, 'latin1')
  return Buffer.concat([
    S('%PDF-1.4\n'),
    S('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'),
    S('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'),
    S('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>\nendobj\n'),
    S(`4 0 obj\n<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`),
    comp,
    S('\nendstream\nendobj\n'),
    S('5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'),
    S('trailer\n<< /Root 1 0 R /Size 6 >>\n%%EOF\n'),
  ])
}

function buildWav(seconds = 2.0, sampleRate = 16000) {
  const n = Math.round(sampleRate * seconds)
  const pcm = Buffer.alloc(n * 2)
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate
    const f0 = 120 + 15 * Math.sin(2 * Math.PI * 3 * t)
    let s = 0
    for (let h = 1; h <= 8; h++) s += Math.sin(2 * Math.PI * f0 * h * t) / h
    s *= 0.4 * Math.min(1, t * 4) * Math.min(1, (seconds - t) * 4)
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(s * 32767))), i * 2)
  }
  const hdr = Buffer.alloc(44)
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4); hdr.write('WAVE', 8)
  hdr.write('fmt ', 12); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22)
  hdr.writeUInt32LE(sampleRate, 24); hdr.writeUInt32LE(sampleRate * 2, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34)
  hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([hdr, pcm])
}

/** 24-bit BI_RGB BMP encoder (only used to exercise the decoder). */
function encodeBmp(rgba, w, h) {
  const rowSize = Math.floor((24 * w + 31) / 32) * 4
  const dataSize = rowSize * h
  const buf = Buffer.alloc(54 + dataSize)
  buf.write('BM', 0); buf.writeUInt32LE(54 + dataSize, 2); buf.writeUInt32LE(54, 10)
  buf.writeUInt32LE(40, 14); buf.writeInt32LE(w, 18); buf.writeInt32LE(h, 22)
  buf.writeUInt16LE(1, 26); buf.writeUInt16LE(24, 28); buf.writeUInt32LE(0, 30); buf.writeUInt32LE(dataSize, 34)
  for (let y = 0; y < h; y++) {
    const srcY = h - 1 - y
    const off = 54 + y * rowSize
    for (let x = 0; x < w; x++) {
      const o = (srcY * w + x) * 4
      buf[off + x * 3] = rgba[o + 2]; buf[off + x * 3 + 1] = rgba[o + 1]; buf[off + x * 3 + 2] = rgba[o]
    }
  }
  return buf
}

function renderTextPng(text, file, { font = 'sans-serif', w = 900, h = 160 } = {}) {
  const cv = canvas.createCanvas(w, h)
  const ctx = cv.getContext('2d')
  ctx.fillStyle = 'white'; ctx.fillRect(0, 0, w, h)
  ctx.fillStyle = 'black'; ctx.font = `48px "${font}"`
  ctx.fillText(text, 20, 100)
  writeFileSync(file, cv.toBuffer('image/png'))
  return ctx.getImageData(0, 0, w, h).data
}

async function expectKbCode(label, fn, code) {
  try {
    const r = await fn()
    check(label, false, `expected ${code}, returned ${JSON.stringify(r).slice(0, 120)}`)
  } catch (err) {
    const ok = err instanceof KbError && err.code === code
    check(label, ok, `got ${err && err.name}:${err && err.code} ${err && err.message}`)
  }
}

// ── plain text family ───────────────────────────────────────────────────────
writeFileSync(join(TMP, 'zh-utf8.txt'), '发条知识库纯 Node 解析测试\nsecond line')
writeFileSync(join(TMP, 'zh-gb18030.txt'), Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a])) // 你好
writeFileSync(join(TMP, 'quoted.csv'), 'name,note\n"a,b","line1\nline2"\n')
writeFileSync(join(TMP, 'data.json'), JSON.stringify({ title: '标题', items: ['alpha', '世界'] }))
writeFileSync(join(TMP, 'conf.yaml'), 'title: 测试\nlist:\n  - one\n  - two\nnested:\n  k: v\n')
writeFileSync(join(TMP, 'page.html'), '<html><head><style>x{color:red}</style></head><body><h1>Head</h1><p>a &amp; b</p><script>evil()</script></body></html>')
writeFileSync(join(TMP, 'doc.rtf'), '{\\rtf1\\ansi Hello \\u20320?\\par world\\tab!}')
writeFileSync(join(TMP, 'book.ipynb'), JSON.stringify({ cells: [{ cell_type: 'markdown', source: ['# Title\n', 'body'] }, { cell_type: 'code', source: 'print(1)' }] }))

{
  const r = await parseFile(join(TMP, 'zh-utf8.txt'))
  check('utf-8 txt decodes', r.text.includes('发条知识库') && r.text.includes('second line'), r.text)
  const r2 = await parseFile(join(TMP, 'zh-gb18030.txt'))
  check('gb18030 fallback decodes', r2.text.trim() === '你好', JSON.stringify(r2.text))
  const c = await parseFile(join(TMP, 'quoted.csv'))
  check('csv keeps quoted commas', c.text.includes('a,b'), c.text)
  const j = await parseFile(join(TMP, 'data.json'))
  check('json emits its string values', j.text.includes('标题') && j.text.includes('世界'), j.text)
  const y = await parseFile(join(TMP, 'conf.yaml'))
  check('yaml parses keys/values', y.text.includes('title: 测试') && y.text.includes('  - one'), y.text)
  const h = await parseFile(join(TMP, 'page.html'))
  check('html strips tags/scripts and decodes entities', h.text.includes('Head') && h.text.includes('a & b') && !h.text.includes('evil'), h.text)
  const rtf = await parseFile(join(TMP, 'doc.rtf'))
  check('rtf decodes \\uN? and strips control words', rtf.text.includes('Hello 你') && rtf.text.includes('world'), rtf.text)
  const nb = await parseFile(join(TMP, 'book.ipynb'))
  check('ipynb joins cells', nb.text.includes('# Title') && nb.text.includes('print(1)'), nb.text)
}

// ── zip/xml family ──────────────────────────────────────────────────────────
await writeZip({ 'word/document.xml': '<?xml version="1.0"?><w:document xmlns:w="x"><w:body><w:p><w:r><w:t>第一段</w:t></w:r></w:p><w:p><w:r><w:t xml:space="preserve">Second </w:t><w:t>line</w:t></w:r></w:p><w:p/></w:body></w:document>' }, join(TMP, 'doc.docx'))
await writeZip({ 'ppt/slides/slide1.xml': '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>封面标题</a:t></a:r></a:p></p:sld>', 'ppt/slides/slide2.xml': '<p:sld xmlns:p="p" xmlns:a="a"><a:p><a:r><a:t>第二页</a:t></a:r></a:p></p:sld>' }, join(TMP, 'deck.pptx'))
await writeZip({
  'xl/sharedStrings.xml': '<sst xmlns="s"><si><t>名称</t></si><si><r><t>Va</t></r><r><t>lue</t></r></si></sst>',
  'xl/workbook.xml': '<workbook xmlns="w" xmlns:r="r"><sheets><sheet name="数据" sheetId="1" r:id="rId1"/><sheet name="Sheet2" sheetId="2" r:id="rId2"/></sheets></workbook>',
  'xl/_rels/workbook.xml.rels': '<Relationships xmlns="rel"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>',
  'xl/worksheets/sheet1.xml': '<worksheet xmlns="w"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2"><v>42</v></c><c r="B2" t="inlineStr"><is><t>行内</t></is></c></row></sheetData></worksheet>',
  'xl/worksheets/sheet2.xml': '<worksheet xmlns="w"><sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData></worksheet>',
}, join(TMP, 'book.xlsx'))
await writeZip({
  'META-INF/container.xml': '<container xmlns="c"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
  'OEBPS/content.opf': '<package xmlns="p"><manifest><item id="c1" href="chap1.xhtml" media-type="application/xhtml+xml"/><item id="c2" href="chap2.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="c1"/><itemref idref="c2"/></spine></package>',
  'OEBPS/chap1.xhtml': '<html><body><h1>第一章</h1><p>内容 A</p></body></html>',
  'OEBPS/chap2.xhtml': '<html><body><h1>Chapter 2</h1><p>Body B</p></body></html>',
}, join(TMP, 'book.epub'))

{
  const d = await parseFile(join(TMP, 'doc.docx'))
  check('docx w:t paragraphs in order', d.text.includes('第一段') && d.text.includes('Second line'), d.text)
  const p = await parseFile(join(TMP, 'deck.pptx'))
  check('pptx a:t per slide in order', p.text.includes('--- Slide 1 ---') && p.text.includes('封面标题') && p.text.includes('第二页'), p.text)
  const x = await parseFile(join(TMP, 'book.xlsx'))
  check('xlsx shared+inline strings and sheet names', x.text.includes('=== 数据 ===') && x.text.includes('名称\tValue') && x.text.includes('行内'), x.text)
  const e = await parseFile(join(TMP, 'book.epub'))
  check('epub spine order', e.text.indexOf('第一章') < e.text.indexOf('Chapter 2') && e.text.includes('Body B'), e.text)
}

// ── PDF ─────────────────────────────────────────────────────────────────────
const pdfLines = [
  'Hello PDF world, this is a text-layer extraction test.',
  'The quick brown fox jumps over the lazy dog 0123456789.',
  'Fatiao knowledge base pure Node PDF extractor report.',
  'A fourth line to comfortably clear the sparse-page threshold.',
  'And a fifth line for good measure, closing the document.',
]
writeFileSync(join(TMP, 'text.pdf'), buildPdf(pdfLines))
writeFileSync(join(TMP, 'scan.pdf'), buildPdf([], { withText: false }))
{
  const r = await parseFile(join(TMP, 'text.pdf'))
  check('pdf extracts text across lines', r.text.includes('quick brown fox') && r.text.includes('fifth line'), r.text)
  await expectKbCode('pdf with no text layer throws E_KB_PDF_NO_TEXT', () => parseFile(join(TMP, 'scan.pdf')), KB_ERROR.KB_PDF_NO_TEXT)
}

// R2: a short but real text layer must ingest — the old 200-char document
// floor rejected it as a "scanned document".
function buildMultiPagePdf(pageTexts) {
  const S = (s) => Buffer.from(s, 'latin1')
  const parts = [S('%PDF-1.4\n')]
  const kids = pageTexts.map((_, i) => `${3 + i} 0 R`).join(' ')
  parts.push(S(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`))
  parts.push(S(`2 0 obj\n<< /Type /Pages /Kids [${kids}] /Count ${pageTexts.length} >>\nendobj\n`))
  const fontNum = 3 + pageTexts.length * 2
  pageTexts.forEach((line, i) => {
    const pageNum = 3 + i
    const streamNum = 3 + pageTexts.length + i
    parts.push(S(`${pageNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${streamNum} 0 R >>\nendobj\n`))
  })
  pageTexts.forEach((line, i) => {
    const streamNum = 3 + pageTexts.length + i
    const comp = deflateSync(Buffer.from(`BT /F1 12 Tf 72 700 Td (${line}) Tj ET`, 'latin1'))
    parts.push(S(`${streamNum} 0 obj\n<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`))
    parts.push(comp)
    parts.push(S('\nendstream\nendobj\n'))
  })
  parts.push(S(`${fontNum} 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`))
  parts.push(S(`trailer\n<< /Root 1 0 R /Size ${fontNum + 1} >>\n%%EOF\n`))
  return Buffer.concat(parts)
}
writeFileSync(join(TMP, 'short.pdf'), buildPdf(['QA8 sample PDF page one']))
writeFileSync(join(TMP, 'sparse2.pdf'), buildMultiPagePdf(['QA8 sample PDF page one', 'page two short note']))
{
  // (1) 23-char text PDF parses and its text is returned (mutation: the old
  // PDF_SPARSE_PAGE_CHARS floor must no longer reject a non-empty doc).
  let threw = null
  let short = null
  try { short = await parseFile(join(TMP, 'short.pdf')) } catch (err) { threw = err }
  check('23-char text pdf ingests (old floor must not reject)', threw === null && short.text.includes('QA8 sample PDF page one'), threw ? `${threw.code}: ${threw.message}` : short.text)
  // truly-empty message no longer claims extracted text was "little"
  try { await parseFile(join(TMP, 'scan.pdf')); check('empty pdf throw message names the missing text layer', false, 'did not throw') }
  catch (err) {
    check('empty pdf throw message names the missing text layer', err.code === KB_ERROR.KB_PDF_NO_TEXT && /no extractable text found/.test(err.message), err.message)
  }
  // (4) sparse-page warning still emitted for a multi-page sparse doc
  const multi = await parseFile(join(TMP, 'sparse2.pdf'))
  check('multi-page sparse pdf ingests both pages', multi.text.includes('page one') && multi.text.includes('page two'), multi.text)
  check('multi-page sparse pdf keeps the scan warning', multi.warnings.some((w) => /look like scans/.test(w)), JSON.stringify(multi.warnings))
}

// CID/CJK PDF: /ToUnicode CMap + Identity-H, exercised via extractPdf directly.
{
  const cmap = '1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n2 beginbfchar\n<0001> <4F60>\n<0002> <597D>\nendbfchar\n1 beginbfrange\n<0003> <0005> <4E00>\nendbfrange'
  const content = 'BT /F1 24 Tf 72 700 Td <000100020003> Tj 0 -30 Td <0004> Tj ET'
  const S = (s) => Buffer.from(s, 'latin1')
  const cjk = Buffer.concat([
    S('%PDF-1.4\n'),
    S('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'),
    S('2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n'),
    S('3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 6 0 R >> >> /Contents 4 0 R >>\nendobj\n'),
    S(`4 0 obj\n<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream\nendobj\n`),
    S(`5 0 obj\n<< /Length ${Buffer.byteLength(cmap)} >>\nstream\n${cmap}\nendstream\nendobj\n`),
    S('6 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /Noto /Encoding /Identity-H /DescendantFonts [7 0 R] /ToUnicode 5 0 R >>\nendobj\n'),
    S('7 0 obj\n<< /Type /Font /Subtype /CIDFontType0 >>\nendobj\n'),
    S('trailer\n<< /Root 1 0 R >>\n%%EOF\n'),
  ])
  writeFileSync(join(TMP, 'cjk.pdf'), cjk)
  const res = extractPdf(cjk)
  check('pdf /ToUnicode CMap decodes CID text', res.text.includes('你好一') && res.text.includes('丁'), res.text)
}

// ── explicit error codes ────────────────────────────────────────────────────
writeFileSync(join(TMP, 'clip.mp3'), Buffer.from([0xff, 0xfb, 0x90, 0x00]))
writeFileSync(join(TMP, 'sound.flac'), Buffer.from('fLaC', 'latin1'))
writeFileSync(join(TMP, 'sound.ogg'), Buffer.from('OggS', 'latin1'))
writeFileSync(join(TMP, 'sound.m4a'), Buffer.from([0x00, 0x00, 0x00, 0x18]))
writeFileSync(join(TMP, 'photo.jpg'), Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))
writeFileSync(join(TMP, 'photo.tiff'), Buffer.from([0x49, 0x49, 0x2a, 0x00]))
writeFileSync(join(TMP, 'photo.webp'), Buffer.from('RIFF....WEBP', 'latin1'))
writeFileSync(join(TMP, 'mail.msg'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0]))
writeFileSync(join(TMP, 'mystery.xyz'), 'hello')
{
  await expectKbCode('unknown extension throws E_KB_UNSUPPORTED_FORMAT', () => parseFile(join(TMP, 'mystery.xyz')), KB_ERROR.KB_UNSUPPORTED_FORMAT)
  for (const f of ['clip.mp3', 'sound.flac', 'sound.ogg']) {
    await expectKbCode(`${f} throws E_KB_AUDIO_UNAVAILABLE`, () => parseFile(join(TMP, f)), KB_ERROR.KB_AUDIO_UNAVAILABLE)
  }
  await expectKbCode(
    'sound.m4a throws E_KB_AUDIO_UNSUPPORTED',
    () => parseFile(join(TMP, 'sound.m4a')),
    KB_ERROR.KB_AUDIO_UNSUPPORTED,
  )
  for (const f of ['photo.jpg', 'photo.tiff', 'photo.webp']) {
    await expectKbCode(`${f} throws E_KB_TESSERACT_FAILED`, () => parseFile(join(TMP, f)), KB_ERROR.KB_TESSERACT_FAILED)
  }
  await expectKbCode('msg throws E_KB_PARSE_FAILED', () => parseFile(join(TMP, 'mail.msg')), KB_ERROR.KB_PARSE_FAILED)

  // negative: no unsupported input may silently succeed with empty text
  let silent = null
  for (const f of ['mystery.xyz', 'clip.mp3', 'photo.jpg', 'mail.msg', 'scan.pdf']) {
    try { const r = await parseFile(join(TMP, f)); if (!r.text) silent = f } catch { /* expected */ }
  }
  check('unsupported inputs never return {text:""}', silent === null, silent)
}

// ── OCR (png + bmp) ─────────────────────────────────────────────────────────
const ocr = ocrStatus()
if (!canvas) {
  skip('OCR png/bmp recognition', 'host @napi-rs/canvas unavailable to build fixtures')
} else if (!ocr.ready) {
  skip('OCR png/bmp recognition', `payload missing: ${ocr.missing.join(', ')}`)
  renderTextPng('skip', join(TMP, 'skip.png'))
  await expectKbCode('missing OCR payload throws E_KB_TESSERACT_FAILED', () => parseFile(join(TMP, 'skip.png')), KB_ERROR.KB_TESSERACT_FAILED)
} else {
  const hasCjk = canvas.GlobalFonts.has('Noto Sans CJK JP')
  const font = hasCjk ? 'Noto Sans CJK JP' : 'sans-serif'
  const label = hasCjk ? '中文OCR 123' : 'OCR test 123'
  const rgba = renderTextPng(label, join(TMP, 'scan.png'), { font })
  try {
    const r = await parseFile(join(TMP, 'scan.png'))
    const okAscii = r.text.includes('123')
    const okCjk = !hasCjk || r.text.includes('中文')
    check('png OCR recognises the text layer', okAscii && okCjk, JSON.stringify(r.text))
  } catch (err) {
    check('png OCR recognises the text layer', false, `${err.code}: ${err.message}`)
  }
  writeFileSync(join(TMP, 'scan.bmp'), encodeBmp(rgba, 900, 160))
  try {
    const r = await parseFile(join(TMP, 'scan.bmp'))
    check('bmp OCR recognises the text layer', r.text.includes('123'), JSON.stringify(r.text))
  } catch (err) {
    check('bmp OCR recognises the text layer', false, `${err.code}: ${err.message}`)
  }
}

// #125 regression: a valid image with NO text (blank 2×2 PNG, exactly the
// w11/mac repro bytes) must raise the dedicated E_KB_OCR_EMPTY — never fall
// through as empty text and get misreported as E_KB_PARSE_FAILED 文件内容为空.
// Fixture is hardcoded bytes: does NOT need @napi-rs/canvas. Still needs the
// OCR payload — without it handleImage throws E_KB_TESSERACT_FAILED instead.
{
  const blankPng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAADklEQVR4nGP4DwUMMAYAj4IP8TylVlEAAAAASUVORK5CYII=',
    'base64',
  )
  writeFileSync(join(TMP, 'blank.png'), blankPng)
  if (!ocr.ready) {
    skip('valid image with no text throws E_KB_OCR_EMPTY (not PARSE_FAILED)', `payload missing: ${ocr.missing.join(', ')}`)
  } else {
    await expectKbCode(
      'valid image with no text throws E_KB_OCR_EMPTY (not PARSE_FAILED)',
      () => parseFile(join(TMP, 'blank.png')),
      KB_ERROR.KB_OCR_EMPTY,
    )
  }
  // contrast (R3): the image family must never borrow the PDF code — a text-less
  // image stays E_KB_OCR_EMPTY (or E_KB_TESSERACT_FAILED without the payload),
  // never E_KB_PDF_NO_TEXT, so the two user-facing families cannot merge.
  let imgCode = null
  try { await parseFile(join(TMP, 'blank.png')) } catch (err) { imgCode = err && err.code }
  check(
    'text-less image never reports E_KB_PDF_NO_TEXT',
    imgCode !== null && imgCode !== KB_ERROR.KB_PDF_NO_TEXT,
    imgCode,
  )
}

// ── audio (wav) ─────────────────────────────────────────────────────────────
const whisper = whisperStatus()
writeFileSync(join(TMP, 'tone.wav'), buildWav(2.0, 16000))
writeFileSync(join(TMP, 'tone48.wav'), buildWav(1.0, 48000))
if (!whisper.ready) {
  skip('WAV transcription', `payload missing: ${whisper.missing.join(', ')}`)
  await expectKbCode('missing whisper payload throws E_KB_AUDIO_UNAVAILABLE', () => parseFile(join(TMP, 'tone.wav')), KB_ERROR.KB_AUDIO_UNAVAILABLE)
} else {
  for (const f of ['tone.wav', 'tone48.wav']) {
    try {
      const r = await parseFile(join(TMP, f))
      const m = /^\[([a-z]{2,3})\] (.*)$/s.exec(r.text)
      check(`${f} transcribes with [lang] prefix`, !!m && m[2].trim().length > 0, JSON.stringify(r.text))
    } catch (err) {
      check(`${f} transcribes with [lang] prefix`, false, `${err.code}: ${err.message}`)
    }
  }
}

rmSync(TMP, { recursive: true, force: true })
console.log(`\nparse.selfcheck: ${passed} pass / ${failed} fail / ${skipped} skip`)
process.exit(failed ? 1 : 0)
