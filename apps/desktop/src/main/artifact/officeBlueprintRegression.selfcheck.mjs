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
      for (const row of b.rows) for (const cell of row) for (const r of cell) out += r.text ?? ''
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
if (!hasDocx && !hasPptx && !hasXlsx) { console.log('ALL SKIP: no fixtures'); process.exit(0) }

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
