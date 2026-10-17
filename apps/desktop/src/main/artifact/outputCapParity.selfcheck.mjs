/**
 * Lane E (E2 / QA14 M25) — over-cap content must degrade the SAME way on every road.
 * Run: node --import tsx apps/desktop/src/main/artifact/outputCapParity.selfcheck.mjs
 *
 * Reported on the arm box: `huge2.docx` degraded correctly (file card + `E_ARTIFACT_OUTPUT_TOO_LARGE`
 * warning) while `huge.docx` — same conversion, past the same 524288 markdown cap — came back as a
 * card with no reason attached. The cap was judged in two places (the converter's own length check and
 * the schema backstop after the build) with two different texts, and a third road (`.md`/`.html`
 * sources) skipped the judgment entirely (silent no-card).
 *
 * Node only: temp dataRoot, no electron, no network. Fixtures are generated in-process.
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-output-cap-'))
process.env.FATIAO_DATA_ROOT = root
process.env.FATIAO_OFFICE_ENGINE_DIR = join(root, 'no-engine') // .docx→md is pure OOXML; no engine needed

const store = await import('./store.ts')
const sessionStore = await import('../session/store.ts')
const { importSessionCwdFile } = await import('./tools.ts')
const { docToDocx } = await import('./docxOoxml.ts')

store.setArtifactDataRoot(root)
sessionStore.setSessionsDataRoot(root)

const sessionId = 'sess_output_cap'
const relDir = '20260824/120000'
const cwd = join(root, 'sessions', relDir)
mkdirSync(cwd, { recursive: true })
writeFileSync(
  join(root, 'sessions', 'index.json'),
  JSON.stringify({
    version: 1,
    items: [{ sessionId, relativeDir: relDir, createdDate: '20260824', folderName: '120000', createdAt: Date.now() }],
  }),
)

let failures = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    failures++
  } else {
    console.log('PASS:', label)
  }
}

const realWarn = console.warn
console.warn = () => {} // the import mirrors every reason to the log; the assertions use onWarnings

/** Import one fixture; returns { meta, warnings, content }. */
async function run(name, abs = join(cwd, name)) {
  const warnings = []
  const meta = await importSessionCwdFile({
    absPath: abs,
    sessionCwd: cwd,
    sessionId,
    onWarnings: (w) => warnings.push(...w),
  })
  const back = meta ? await store.loadArtifact(meta.id) : null
  return { meta, warnings, content: back?.content ?? null }
}

const MD_CAP = 524288
const HTML_CAP = 1048576
const hasCorrupt = () => readdirSync(join(root, 'artifacts')).some((f) => f.includes('.corrupt.'))
const isCapWarning = (w, cap) =>
  typeof w === 'string' &&
  w.includes('E_ARTIFACT_OUTPUT_TOO_LARGE') &&
  w.includes(`超过上限 ${cap}`) &&
  w.includes('已降级为文件卡')

// ── A. two .docx fixtures, same conversion, different lengths, both past the markdown cap ──
// huge.docx  ≈ arm's 37 KB / 1400-paragraph fixture (1.26 M chars of markdown)
const manyParas = await docToDocx({
  version: 1,
  blocks: Array.from({ length: 1400 }, () => ({ kind: 'paragraph', runs: [{ text: 'A'.repeat(900) }] })),
})
writeFileSync(join(cwd, 'huge.docx'), manyParas)
// huge2.docx = one huge paragraph (the fixture that already degraded correctly)
const onePara = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'B'.repeat(998888) }] }] })
writeFileSync(join(cwd, 'huge2.docx'), onePara)

const huge = await run('huge.docx')
const huge2 = await run('huge2.docx')

assert(huge.meta && huge.meta.format === 'file', `A1 huge.docx -> file card (got ${huge.meta ? huge.meta.format : 'null'})`)
assert(huge2.meta && huge2.meta.format === 'file', `A2 huge2.docx -> file card (got ${huge2.meta ? huge2.meta.format : 'null'})`)
assert(huge.warnings.length === 1, `A3 huge.docx carries exactly one reason (got ${JSON.stringify(huge.warnings)})`)
assert(huge2.warnings.length === 1, `A4 huge2.docx carries exactly one reason (got ${JSON.stringify(huge2.warnings)})`)
assert(isCapWarning(huge.warnings[0], MD_CAP), `A5 huge.docx reason names the code and the cap (got ${JSON.stringify(huge.warnings[0])})`)
assert(
  huge.warnings[0] === huge2.warnings[0],
  `A6 PARITY: both .docx fixtures degrade with byte-identical warnings\n  huge  = ${JSON.stringify(huge.warnings[0])}\n  huge2 = ${JSON.stringify(huge2.warnings[0])}`,
)
assert(huge.content && huge.content.format === 'file', 'A7 huge.docx card reads back as a file card')
assert(huge2.content && huge2.content.format === 'file', 'A8 huge2.docx card reads back as a file card')
assert(
  !!huge.meta && store.listArtifactMeta({ sessionId }).some((m) => m.id === huge.meta.id),
  'A9 huge.docx card is listed (it exists, it just degraded)',
)
assert(!hasCorrupt(), 'A10 no .corrupt. quarantine file on disk')

// ── B. the same cap reached through the other source roads ──
// Same judgment, same text: a 600 K `.md` and a 600 K `.txt` are the same situation as huge.docx.
writeFileSync(join(cwd, 'huge.md'), 'M'.repeat(600000))
const md = await run('huge.md')
assert(md.meta && md.meta.format === 'file', `B1 over-cap .md -> file card (got ${md.meta ? md.meta.format : 'null'})`)
assert(
  md.warnings[0] === huge.warnings[0],
  `B2 over-cap .md uses the SAME reason as the .docx road (got ${JSON.stringify(md.warnings[0])})`,
)

writeFileSync(join(cwd, 'huge.txt'), 'T'.repeat(600000))
const txt = await run('huge.txt')
assert(txt.meta && txt.meta.format === 'file', `B3 over-cap .txt -> file card (got ${txt.meta ? txt.meta.format : 'null'})`)
assert(
  txt.warnings[0] === huge.warnings[0],
  `B4 over-cap .txt uses the SAME reason (got ${JSON.stringify(txt.warnings[0])})`,
)

writeFileSync(join(cwd, 'huge.html'), `<html><body>${'H'.repeat(1100000)}</body></html>`)
const html = await run('huge.html')
assert(html.meta && html.meta.format === 'file', `B5 over-cap .html -> file card (got ${html.meta ? html.meta.format : 'null'})`)
assert(
  isCapWarning(html.warnings[0], HTML_CAP),
  `B6 over-cap .html names the html cap ${HTML_CAP} (got ${JSON.stringify(html.warnings[0])})`,
)

// ── C. regression: content that FITS keeps its editable card, with no warning ──
const smallDocx = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'fits fine' }] }] })
writeFileSync(join(cwd, 'small.docx'), smallDocx)
const small = await run('small.docx')
assert(small.meta && small.meta.format === 'document', `C1 small .docx -> document (got ${small.meta ? small.meta.format : 'null'})`)
assert(
  small.content && small.content.format === 'document' && small.content.markdown.includes('fits fine'),
  'C2 small document keeps its text',
)
assert(small.warnings.length === 0, `C3 small .docx has no warning (got ${JSON.stringify(small.warnings)})`)

writeFileSync(join(cwd, 'small.md'), '# hello cap\n')
const smallMd = await run('small.md')
assert(
  smallMd.meta && smallMd.meta.format === 'document' && smallMd.content && smallMd.content.markdown.includes('hello cap'),
  'C4 small .md stays an editable document',
)
assert(smallMd.warnings.length === 0, 'C5 small .md has no warning')
assert(!hasCorrupt(), 'C6 no quarantine after the fitting imports')

console.warn = realWarn
rmSync(root, { recursive: true, force: true })

if (failures) {
  console.error(`\noutput-cap-parity selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\noutput-cap-parity selfcheck: all checks passed')
