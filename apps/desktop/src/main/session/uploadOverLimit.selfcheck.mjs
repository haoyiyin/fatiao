/**
 * Issue #287 — two-phase upload contract for over-limit files:
 *
 * Phase 1 (selection): ingestSessionFiles stages bytes ONLY, returns NO artifactId,
 * NO warnings from import (because no import happens at selection time).
 *
 * Phase 2 (send-time): ingestExistingSessionFiles materializes staging to real folder,
 * imports artifacts via importSessionCwdFile, captures degradation warnings via onWarnings
 * callback, and returns rows WITH artifactId when import succeeds.
 *
 * An over-limit .docx should:
 *   - selection: ok:true, value entry, NO artifactId, NO warnings
 *   - send-time: import succeeds (file card), warnings emitted via onWarnings callback,
 *     row has artifactId, card loads back alive
 *
 * Run: node --import tsx apps/desktop/src/main/session/uploadOverLimit.selfcheck.mjs
 * Node only: temp dataRoot, fixture generated in-process, no electron, no network.
 */
import { mkdtempSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-upload-overlimit-'))
process.env.FATIAO_DATA_ROOT = root
process.env.FATIAO_OFFICE_ENGINE_DIR = join(root, 'no-engine') // .docx→md is pure OOXML

const { ingestSessionFiles, ingestExistingSessionFiles } = await import('./ingest.ts')
const { ensureSessionDir } = await import('./store.ts')
const { setSessionsDataRoot } = await import('./store.ts')
const { setArtifactDataRoot, loadArtifact } = await import('../artifact/store.ts')
const { docToDocx } = await import('../artifact/docxOoxml.ts')

setSessionsDataRoot(root)
setArtifactDataRoot(root)

let failed = 0
function check(name, cond) {
  if (cond) console.log('PASS:', name)
  else { console.error('FAIL:', name); failed++ }
}

// Over-limit fixture generated in-process (600k chars of text → markdown > 524288 cap).
const big = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'A'.repeat(600000) }] }] })

// ── Phase 1: selection (staging only) ──
const r1 = await ingestSessionFiles('sess-over-limit', [{ name: 'huge.docx', bytes: new Uint8Array(big) }])
check('phase1: result ok:true', r1.ok === true)
const entry1 = r1.ok ? r1.value.find((v) => v.name === 'huge.docx') : null
check('phase1: entry lands', !!entry1)
check('phase1: NO artifactId (selection does not import)', entry1?.artifactId === undefined)
check('phase1: NO warnings from import (import did not run)', r1.warnings === undefined || !r1.warnings.some((w) => typeof w === 'string' && w.includes('E_ARTIFACT_OUTPUT_TOO_LARGE')))

// ── Phase 2: send-time (materialize + import) ──
ensureSessionDir('sess-over-limit')
const importWarnings = []
const result = await ingestExistingSessionFiles('sess-over-limit', r1.value, (w) => {
  importWarnings.push(...w)
})
const rows = result.rows
check('phase2: rows returned', Array.isArray(rows) && rows.length > 0)
const entry2 = rows.find((v) => v.name === 'huge.docx')
check('phase2: entry has artifactId (import succeeded)', !!entry2?.artifactId)
check('phase2: card loads back (alive)', entry2?.artifactId ? (await loadArtifact(entry2.artifactId)) !== null : false)
check(
  'phase2: no quarantine file on disk',
  !readdirSync(join(root, 'library')).some((f) => f.includes('.corrupt.')),
)

// Verify warnings were captured during import
check('phase2: warnings captured via callback', importWarnings.length > 0)
check(
  'phase2: warnings contain degradation code',
  importWarnings.some((w) => w.includes('E_ARTIFACT_OUTPUT_TOO_LARGE')),
)
// File attribution comes from context (we imported huge.docx), not the warning string itself

// Regression: a small file keeps the no-warnings path.
const small = await docToDocx({ version: 1, blocks: [{ kind: 'paragraph', runs: [{ text: 'hello wiring' }] }] })
const r2 = await ingestSessionFiles('sess-small', [{ name: 'small.docx', bytes: new Uint8Array(small) }])
check('phase1 small: ok + no warnings', r2.ok === true && r2.warnings === undefined)
const entrySmall = r2.ok ? r2.value.find((v) => v.name === 'small.docx') : null
check('phase1 small: NO artifactId', entrySmall?.artifactId === undefined)

ensureSessionDir('sess-small')
const resultSmall = await ingestExistingSessionFiles('sess-small', r2.value)
const rowsSmall = resultSmall.rows
const entrySmall2 = rowsSmall.find((v) => v.name === 'small.docx')
check('phase2 small: got a live document card', entrySmall2?.artifactId ? (await loadArtifact(entrySmall2.artifactId)) !== null : false)

rmSync(root, { recursive: true, force: true })
console.log(failed === 0 ? '\nuploadOverLimit.selfcheck: all passed' : `\nuploadOverLimit.selfcheck: ${failed} FAILED`)
process.exit(failed === 0 ? 0 : 1)
