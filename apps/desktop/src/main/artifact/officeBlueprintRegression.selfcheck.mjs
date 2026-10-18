/**
 * Run: cd apps/desktop && node --import tsx src/main/artifact/officeBlueprintRegression.selfcheck.mjs
 * Requires: tsx
 */
import { existsSync, rmSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

const SESSION_DIR = 'C:\\Users\\example\\AppData\\Roaming\\Fatiao\\sessions\\20260909102014'
const DOCX = join(SESSION_DIR, 'Fatiao_自我介绍.docx')
const PPTX = join(SESSION_DIR, 'Fatiao_自我介绍.pptx')
const XLSX = join(SESSION_DIR, 'Fatiao_自我介绍_配套数据.xlsx')

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}
function skip(label) { console.log('SKIP:', label) }

function luminance(hex) {
  let h = (hex || '').replace(/^#/, '')
  if (/^[0-9a-fA-F]{3}$/.test(h)) h = h[0]+h[0]+h[1]+h[1]+h[2]+h[2]
  if (!/^[0-9a-fA-F]{6}$/.test(h)) return null
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b
}
function isLightBg(bg) {
  const h = (bg || '').replace(/^#/, '').toUpperCase()
  return h === 'FFFFFF' || h === 'F8FAFC' || h === 'FFFFFFFE' || luminance(bg) >= 240
}
function docText(model) {
  let out = ''
  for (const b of model.blocks) {
    if (b.kind === 'table') {
      for (const row of b.rows) for (const cell of row) for (const r of (Array.isArray(cell) ? cell : cell.runs)) out += r.text ?? ''
    } else { for (const r of b.runs || []) out += r.text ?? '' }
  }
  return out
}

const { parseDoc } = await import('./parseDoc.ts')
const { parseDeck } = await import('./parseDeck.ts')
const { parseSheet } = await import('./parseSheet.ts')
const { renderDoc } = await import('./renderDoc.ts')
const { renderDeck } = await import('./renderDeck.ts')
const { renderSheet } = await import('./renderSheet.ts')
const { docToDocx } = await import('./docxOoxml.ts')
const { deckToPptx } = await import('./pptxOoxml.ts')
const { sheetToXlsx } = await import('./xlsxOoxml.ts')
const { ingestOffice } = await import('./officeIngest.ts')
const { ArtifactContentSchema } = await import('./schema.ts')

const hasDocx = existsSync(DOCX)
const hasPptx = existsSync(PPTX)
const hasXlsx = existsSync(XLSX)
// NOTE: do not early-exit when no disk fixtures — Group 3b (formula round-trip) is self-contained in-memory
const hasAnyDiskFixture = hasDocx || hasPptx || hasXlsx

let docModel = null, deckModel = null, sheetModel = null

// ── Group 1: docx roundtrip ──
if (!hasDocx) skip('docx roundtrip — file not found')
else {
  const m = await parseDoc(DOCX)
  assert(m !== null, 'docx parseDoc not null')
  docModel = m
  console.log(`  docx blocks: ${m.blocks.length}`)

  const buf = await docToDocx(m)
  assert(Buffer.isBuffer(buf), 'docx docToDocx returns Buffer')
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-rg-docx-'))
  try {
    const p = join(tmp, 'roundtrip.docx')
    writeFileSync(p, buf)
    const m2 = await parseDoc(p)
    assert(m2 !== null, 'docx roundtrip parseDoc not null')
    assert(m2.blocks.length === m.blocks.length, `docx blocks consistent: original ${m.blocks.length} vs roundtrip ${m2.blocks.length} (got ${m2.blocks.length})`)
    // 根治判据：无 w: 泄漏
    const text = docText(m2)
    for (const bad of ['w:', 'pBdr', 'w:ind', 'w:spacing', '<w:']) {
      assert(!text.includes(bad), `docx text no leak "${bad}"`)
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

// ── Group 2: pptx roundtrip ──
if (!hasPptx) skip('pptx roundtrip — file not found')
else {
  const m = await parseDeck(PPTX)
  assert(m !== null, 'pptx parseDeck not null')
  deckModel = m
  assert(m.slides.length === 8, `pptx slides===8 (got ${m.slides.length})`)
  console.log(`  pptx slides: ${m.slides.length}`)

  // bg/fg contrast on original
  for (let i = 0; i < m.slides.length; i++) {
    const s = m.slides[i]
    const bgL = luminance(s.bg), fgL = luminance(s.fg)
    assert(bgL !== null && fgL !== null, `pptx slide ${i} bg/fg parseable (${s.bg}/${s.fg})`)
    const diff = Math.abs(bgL - fgL)
    assert(diff >= 100, `pptx slide ${i} contrast >=100 (bg ${s.bg} L=${bgL.toFixed(0)} fg ${s.fg} L=${fgL.toFixed(0)} diff=${diff.toFixed(0)})`)
    const whiteOnLight = isLightBg(s.bg) && s.fg.toLowerCase() === '#fff'
    assert(!whiteOnLight, `pptx slide ${i} no white-on-light (bg ${s.bg} fg ${s.fg})`)
  }

  const buf = await deckToPptx(m)
  assert(Buffer.isBuffer(buf), 'pptx deckToPptx returns Buffer')
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-rg-pptx-'))
  try {
    const p = join(tmp, 'roundtrip.pptx')
    writeFileSync(p, buf)
    const m2 = await parseDeck(p)
    assert(m2 !== null, 'pptx roundtrip parseDeck not null')
    assert(m2.slides.length === m.slides.length, `pptx roundtrip slides consistent: ${m.slides.length} vs ${m2.slides.length}`)
    // contrast on roundtrip too
    for (let i = 0; i < m2.slides.length; i++) {
      const s = m2.slides[i]
      const d = Math.abs(luminance(s.bg) - luminance(s.fg))
      assert(d >= 100, `pptx roundtrip slide ${i} contrast >=100`)
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

// ── Group 3: xlsx roundtrip ──
if (!hasXlsx) skip('xlsx roundtrip — file not found')
else {
  const m = await parseSheet(XLSX)
  assert(m !== null, 'xlsx parseSheet not null — must not crash on chart anchors')
  sheetModel = m
  assert(m.sheets.length === 3, `xlsx sheets===3 (got ${m.sheets.length})`)
  console.log(`  xlsx sheets: ${m.sheets.map(s => `${s.name}(${s.cells.length})`).join(', ')}`)
  assert(m.sheets[0].cells.length > 0, `xlsx first sheet cells>0 (got ${m.sheets[0].cells.length})`)

  const buf = await sheetToXlsx(m)
  assert(Buffer.isBuffer(buf), 'xlsx sheetToXlsx returns Buffer')
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-rg-xlsx-'))
  try {
    const p = join(tmp, 'roundtrip.xlsx')
    writeFileSync(p, buf)
    const m2 = await parseSheet(p)
    assert(m2 !== null, 'xlsx roundtrip parseSheet not null')
    assert(m2.sheets.length === m.sheets.length, `xlsx roundtrip sheets consistent: ${m.sheets.length} vs ${m2.sheets.length}`)
    // sample cells roundtrip一致
    const pick = m.sheets[0].cells.slice(0, 20)
    const map2 = new Map(m2.sheets[0].cells.map(c => [c.ref, c.value]))
    for (const c of pick) {
      const v2 = map2.get(c.ref)
      assert(v2 !== undefined, `xlsx cell ${c.ref} exists after roundtrip`)
      assert(v2.t === c.value.t, `xlsx cell ${c.ref} type ${c.value.t}`)
      if (c.value.t !== 'e') assert(String(v2.v) === String(c.value.v), `xlsx cell ${c.ref} value "${c.value.v}" roundtrip`)
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

// ── Group 3b: xlsx formula round-trip (genuine, in-memory fixture) ──
{
  const JSZip = (await import('jszip')).default
  const zip = new JSZip()
  // fixture: A1=1, A2=2, A3=SUM(A1:A2) cached 3, B1 inlineStr hello, C1 escaped formula with quoted sheet
  const sheetXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" t="inlineStr"><is><t>hello</t></is></c><c r="C1"><f>SUM(&apos;My Sheet&apos;!A1:B2)&amp;&quot;x&quot;</f><v>99</v></c></row><row r="2"><c r="A2"><v>2</v></c></row><row r="3"><c r="A3"><f>SUM(A1:A2)</f><v>3</v></c></row></sheetData></worksheet>`
  zip.file('[Content_Types].xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.styles+xml"/></Types>`)
  zip.file('_rels/.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`)
  zip.file('xl/workbook.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`)
  zip.file('xl/_rels/workbook.xml.rels', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`)
  zip.file('xl/styles.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"/>`)
  zip.file('xl/worksheets/sheet1.xml', sheetXml)
  const fixtureBuf = await zip.generateAsync({ type: 'nodebuffer' })
  const tmp = mkdtempSync(join(tmpdir(), 'fatiao-rg-xlsx-formula-'))
  try {
    const p0 = join(tmp, 'formula-src.xlsx')
    writeFileSync(p0, fixtureBuf)
    const m = await parseSheet(p0)
    assert(m !== null, 'xlsx formula fixture parseSheet not null')
    assert(m.sheets.length === 1, `xlsx formula fixture sheets===1 (got ${m.sheets.length})`)
    const sh = m.sheets[0]
    const byRef = new Map(sh.cells.map(c => [c.ref, c]))
    const a3 = byRef.get('A3')
    assert(a3 !== undefined, 'xlsx formula A3 exists')
    // canonical in-memory form is '=…' (parseSheet normalizes bare <f> to '='-prefixed)
    assert(a3.formula === '=SUM(A1:A2)', `xlsx formula A3.formula==='=SUM(A1:A2)' (got ${a3.formula})`)
    assert(a3.value.t === 'n' && a3.value.v === 3, `xlsx formula A3 cached value 3 (got ${a3.value.t}:${a3.value.v})`)
    const b1 = byRef.get('B1')
    assert(b1 !== undefined && b1.value.t === 's' && b1.value.v === 'hello', `xlsx formula B1 plain string round-trips (got ${b1?.value?.v})`)
    const c1 = byRef.get('C1')
    assert(c1 !== undefined, 'xlsx formula C1 exists')
    // canonical is '=…' (same normalization as A3)
    assert(c1.formula === `=SUM('My Sheet'!A1:B2)&"x"`, `xlsx formula C1 entity decode canonical '=…' (got ${c1.formula})`)
    const origFormulaA3 = a3.formula
    const origFormulaC1 = c1.formula
    // export and inspect xml
    const exported = await sheetToXlsx(m)
    assert(Buffer.isBuffer(exported), 'xlsx formula sheetToXlsx returns Buffer')
    const z2 = await JSZip.loadAsync(exported)
    const sxml = await z2.file('xl/worksheets/sheet1.xml').async('string')
    assert(sxml.includes('<f>SUM(A1:A2)</f>'), 'xlsx formula sheet1.xml has <f>SUM(A1:A2)</f>')
    const cA3Match = sxml.match(/<c r="A3"[^>]*>.*?<\/c>/s)
    assert(cA3Match != null, 'xlsx formula A3 c found in exported sheet1.xml')
    // QA14 B1: cached values must survive export (was: asserted no <v>, which lost them)
    assert(/<v>3<\/v>/.test(cA3Match[0]), 'xlsx formula A3 c carries its cached <v> (3)')
    assert(sxml.includes('<f>SUM(&apos;My Sheet&apos;!A1:B2)&amp;&quot;x&quot;</f>'), 'xlsx formula C1 escaped in sheet1.xml')
    const cC1Match = sxml.match(/<c r="C1"[^>]*>.*?<\/c>/s)
    assert(cC1Match != null && /<v>99<\/v>/.test(cC1Match[0]), 'xlsx formula C1 c carries its cached <v> (99)')
    const wb = await z2.file('xl/workbook.xml').async('string')
    assert(wb.includes('fullCalcOnLoad="1"'), 'xlsx formula workbook has fullCalcOnLoad="1"')
    const si = wb.indexOf('</sheets>')
    const ci = wb.indexOf('<calcPr')
    assert(si !== -1 && ci !== -1 && ci > si, 'xlsx formula calcPr after </sheets>')
    const p1 = join(tmp, 'formula-rt.xlsx')
    writeFileSync(p1, exported)
    const m2 = await parseSheet(p1)
    assert(m2 !== null, 'xlsx formula re-parse not null')
    const byRef2 = new Map(m2.sheets[0].cells.map(c => [c.ref, c]))
    const a3b = byRef2.get('A3')
    const c1b = byRef2.get('C1')
    assert(a3b !== undefined, 'xlsx formula re-parse A3 exists')
    assert(c1b !== undefined, 'xlsx formula re-parse C1 exists')
    assert(a3b.formula === origFormulaA3, `xlsx formula re-parse identical A3 (got ${a3b?.formula})`)
    assert(c1b.formula === origFormulaC1, `xlsx formula re-parse identical C1 (got ${c1b?.formula})`)
    const b1b = byRef2.get('B1')
    assert(b1b !== undefined && b1b.value.t === 's' && b1b.value.v === 'hello', 'xlsx formula B1 unchanged after re-parse')
    // idempotence: re-export and compare formula cell xml byte-identical (catches double-escape)
    const exported2 = await sheetToXlsx(m2)
    const z3 = await JSZip.loadAsync(exported2)
    const sxml2 = await z3.file('xl/worksheets/sheet1.xml').async('string')
    const a3Frag1 = sxml.match(/<c r="A3"[^>]*>.*?<\/c>/s)?.[0]
    const a3Frag2 = sxml2.match(/<c r="A3"[^>]*>.*?<\/c>/s)?.[0]
    assert(a3Frag1 != null && a3Frag2 != null && a3Frag1 === a3Frag2, 'xlsx formula idempotence A3 byte-identical after re-export')
    const c1Frag1 = sxml.match(/<c r="C1"[^>]*>.*?<\/c>/s)?.[0]
    const c1Frag2 = sxml2.match(/<c r="C1"[^>]*>.*?<\/c>/s)?.[0]
    assert(c1Frag1 != null && c1Frag2 != null && c1Frag1 === c1Frag2, 'xlsx formula idempotence C1 byte-identical after re-export')
    assert(!sxml2.includes('&amp;amp;') && !sxml2.includes('&amp;quot;'), 'xlsx formula no double-escape on second export')
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

// ── Group 4: render ──
if (docModel) {
  let html
  try { html = renderDoc(docModel) } catch (e) { assert(false, `renderDoc throws: ${e?.message}`) }
  assert(typeof html === 'string' && html.includes('<'), 'renderDoc contains "<"')
} else skip('renderDoc — no docModel')
if (deckModel) {
  let html
  try { html = renderDeck(deckModel) } catch (e) { assert(false, `renderDeck throws: ${e?.message}`) }
  assert(typeof html === 'string' && html.includes('class="slide"'), 'renderDeck contains class="slide"')
  const hasWhiteOnWhite = /background:\s*#FFFFFF/i.test(html) && /color:\s*#fff/i.test(html)
  // naive check would false-positive on legit pairs on different slides; check per-slide inline: background:#FFFFFF ... color:#fff on same element
  // tighter: look for same style attribute containing both
  const slideStyles = [...html.matchAll(/style="[^"]*"/g)].map(m => m[0])
  const bad = slideStyles.some(s => /background:\s*#FFFFFF/i.test(s) && /color:\s*#fff/i.test(s))
  assert(!bad, 'renderDeck no background:#FFFFFF with color:#fff on same slide')
  void hasWhiteOnWhite
} else skip('renderDeck — no deckModel')
if (sheetModel) {
  let html
  try { html = renderSheet(sheetModel) } catch (e) { assert(false, `renderSheet throws: ${e?.message}`) }
  assert(typeof html === 'string' && html.includes('<table'), 'renderSheet contains <table')
} else skip('renderSheet — no sheetModel')

// ── Group 5: ingestOffice ──
if (hasDocx) {
  const r = await ingestOffice({ abs: DOCX, ext: '.docx', relPath: 'Fatiao_自我介绍.docx' })
  assert(r.format === 'doc', `ingest docx format===doc (got ${r.format})`)
}
if (hasPptx) {
  const r = await ingestOffice({ abs: PPTX, ext: '.pptx', relPath: 'Fatiao_自我介绍.pptx' })
  assert(r.format === 'deck', `ingest pptx format===deck (got ${r.format})`)
}
if (hasXlsx) {
  const r = await ingestOffice({ abs: XLSX, ext: '.xlsx', relPath: 'Fatiao_自我介绍_配套数据.xlsx' })
  assert(r.format === 'sheet', `ingest xlsx format===sheet (got ${r.format})`)
}

// ── Group 6: old card compat (zod) ──
for (const c of [
  { format: 'html', html: 'x' },
  { format: 'spreadsheet', columns: ['a'], rows: [['1']] },
  { format: 'document', markdown: '# x' },
  { format: 'word', markdown: 'x' },
  { format: 'file', path: 'a.pptx' },
  { format: 'office', path: 'a.docx', sub: 'docx' },
]) {
  const r = ArtifactContentSchema.safeParse(c)
  assert(r.success, `old compat ${c.format} parses`)
}

console.log('officeBlueprintRegression.selfcheck: all passed')
