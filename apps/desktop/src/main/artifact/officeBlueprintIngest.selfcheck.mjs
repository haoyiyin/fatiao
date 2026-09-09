import { existsSync, writeFileSync, mkdirSync } from 'fs'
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

async function main() {
  // register ts alias? officeIngest.ts imports from './parseDoc' etc which are .ts files
  // Use tsx via dynamic import of tsx/esm if available, else try jiti-style transpile
  // Simplest: spawn via tsx loader
  const { ingestOffice } = await import('./officeIngest.ts')

  const need = [
    [DOCX, '.docx', `docx exists (${DOCX})`],
    [PPTX, '.pptx', `pptx exists (${PPTX})`],
    [XLSX, '.xlsx', `xlsx exists (${XLSX})`],
  ]
  let skipped = 0
  for (const [abs, , label] of need) {
    if (!existsSync(abs)) { console.log('SKIP:', label + ' not found'); skipped++ }
  }
  if (skipped === 3) { console.log('ALL SKIP: no fixtures'); process.exit(0) }

  if (existsSync(DOCX)) {
    const r = await ingestOffice({ abs: DOCX, ext: '.docx', relPath: 'Fatiao_自我介绍.docx' })
    assert(r.format === 'doc', `docx format===doc (got ${r.format})`)
    assert(r.content.doc.blocks.length > 0, `docx blocks>0 (got ${r.content.doc.blocks.length})`)
  }
  if (existsSync(PPTX)) {
    const r = await ingestOffice({ abs: PPTX, ext: '.pptx', relPath: 'Fatiao_自我介绍.pptx' })
    assert(r.format === 'deck', `pptx format===deck (got ${r.format})`)
    assert(r.content.deck.slides.length === 8, `pptx slides===8 (got ${r.content.deck.slides.length})`)
  }
  if (existsSync(XLSX)) {
    const r = await ingestOffice({ abs: XLSX, ext: '.xlsx', relPath: 'Fatiao_自我介绍_配套数据.xlsx' })
    assert(r.format === 'sheet', `xlsx format===sheet (got ${r.format})`)
    assert(r.content.sheet.sheets.length > 0, `xlsx sheets>0 (got ${r.content.sheet.sheets.length})`)
  }

  // fail-open: corrupt file
  const dir = join(tmpdir(), 'office-blueprint-fail-' + Date.now())
  mkdirSync(dir, { recursive: true })
  const corrupt = join(dir, 'corrupt.docx')
  writeFileSync(corrupt, 'not a real zip, garbage')
  const cf = await ingestOffice({ abs: corrupt, ext: '.docx', relPath: 'corrupt.docx' })
  assert(cf.format === 'file', `corrupt → file (got ${cf.format})`)

  // AbortError must propagate
  const ac = new AbortController()
  ac.abort()
  let threw = false
  try {
    await ingestOffice({ abs: DOCX, ext: '.docx', relPath: 'x.docx', signal: ac.signal })
  } catch (e) {
    if (e?.name === 'AbortError') threw = true
  }
  // If fixture missing, skip abort check
  if (existsSync(DOCX)) assert(threw, 'AbortError propagates')

  console.log('officeBlueprintIngest.selfcheck: all passed')
}
await main()
