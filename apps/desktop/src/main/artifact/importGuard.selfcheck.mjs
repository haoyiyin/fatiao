/**
 * Lane A (§2 import-guard) selfcheck.
 * Run: cd apps/desktop && node --import tsx src/main/artifact/importGuard.selfcheck.mjs
 *
 * Guards F-IMPORT-4: a conversion whose result exceeds the artifact schema cap must degrade to a
 * readable FILE card carrying a reason — never be saved as a document that is quarantined on the
 * first read (`.corrupt.<ts>` → dead card + ghost index row).
 * Node only: temp dataRoot, no electron, no network.
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-import-guard-'))
process.env.FATIAO_DATA_ROOT = root
process.env.FATIAO_OFFICE_ENGINE_DIR = join(root, 'no-engine') // .docx→md is pure OOXML; no engine needed

const { setArtifactDataRoot, loadArtifact, listArtifactMeta } = await import('./store.ts')
const { setSessionsDataRoot } = await import('../session/store.ts')
const { importSessionCwdFile } = await import('./tools.ts')
const { docToDocx } = await import('./docxOoxml.ts')

setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_import_guard'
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

// The import reason channel is console.warn (mirrored to the diag row); capture it.
const warns = []
const realWarn = console.warn
console.warn = (...args) => {
  warns.push(args.map(String).join(' '))
}

const MD_CAP = 524288
const artDir = join(root, 'library') // #192: store root moved to library/
const hasCorrupt = () => readdirSync(artDir).some((f) => f.includes('.corrupt.'))

// ── A. over-limit .docx → file card, alive, no quarantine ──
const big = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'A'.repeat(600000) }] }] })
writeFileSync(join(cwd, 'huge.docx'), big)
const bigMeta = await importSessionCwdFile({ absPath: join(cwd, 'huge.docx'), sessionCwd: cwd, sessionId })
assert(bigMeta && bigMeta.format === 'file', `A1 over-limit .docx -> file card (got ${bigMeta ? bigMeta.format : 'null'})`)
assert(
  warns.some((w) => w.includes('huge.docx') && w.includes('E_ARTIFACT_OUTPUT_TOO_LARGE') && w.includes(`超过上限 ${MD_CAP}`)),
  'A2 degradation reason names the cap and the code',
)
const back = bigMeta ? await loadArtifact(bigMeta.id) : null
assert(!!back && back.content.format === 'file', 'A3 file card loads back (not quarantined)')
assert(
  !!bigMeta && listArtifactMeta({ sessionId }).some((m) => m.id === bigMeta.id),
  'A4 index still lists the (alive) card',
)
assert(!hasCorrupt(), 'A5 no .corrupt. quarantine file on disk')

// ── B. regression: a normal small .docx stays an editable document ──
const small = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hello guard' }] }] })
writeFileSync(join(cwd, 'small.docx'), small)
const smallMeta = await importSessionCwdFile({ absPath: join(cwd, 'small.docx'), sessionCwd: cwd, sessionId })
assert(smallMeta && smallMeta.format === 'document', `B1 small .docx -> document (got ${smallMeta ? smallMeta.format : 'null'})`)
const smallBack = smallMeta ? await loadArtifact(smallMeta.id) : null
assert(
  !!smallBack && smallBack.content.format === 'document' && smallBack.content.markdown.includes('hello guard'),
  'B2 small document reads back with its text',
)
assert(!warns.some((w) => w.includes('small.docx')), 'B3 small .docx produced no warning')
assert(!hasCorrupt(), 'B4 no quarantine after the regression import')

console.warn = realWarn
rmSync(root, { recursive: true, force: true })

if (failures) {
  console.error(`\nimport-guard selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\nimport-guard selfcheck: all checks passed')
