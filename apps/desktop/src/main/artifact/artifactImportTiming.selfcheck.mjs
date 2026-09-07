/**
 * Run: node apps/desktop/src/main/artifact/artifactImportTiming.selfcheck.mjs
 * Verifies E: artifact_import_timing diag written with t0..t5 deltas
 */
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'
import JSZip from 'jszip'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) { console.error('FAIL:', label); process.exit(1) }
  console.log('PASS:', label)
}

const { setArtifactDataRoot } = await jiti.import('./store.ts')
const { setSessionsDataRoot } = await jiti.import('../session/store.ts')
const { importSessionCwdFile } = await jiti.import('./tools.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-timing-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_timing_1'
const cwd = join(root, 'sessions', '20260907', '120000')
mkdirSync(cwd, { recursive: true })
mkdirSync(join(root, 'sessions'), { recursive: true })
writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items: [{ sessionId, relativeDir: '20260907/120000', createdDate: '20260907', folderName: '120000', createdAt: Date.now() }] }))

function diagLines() {
  const fp = join(root, 'logs', 'agent-diag.jsonl')
  if (!existsSync(fp)) return []
  return readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
}

try {
  // 1) non-office file (md) — should emit artifact_import_timing with fileSize, ext, totalMs
  writeFileSync(join(cwd, 'hello.md'), '# hi\nhello world\n')
  const t0 = diagLines().length
  const meta = await importSessionCwdFile({ absPath: join(cwd, 'hello.md'), sessionCwd: cwd, sessionId, chunkLoadMs: 7, callId: 'call_abc12345' })
  assert(meta && meta.format === 'document', 'md import ok')
  let lines = diagLines()
  let rec = lines.find(r => r.event === 'artifact_import_timing' && r.ext === '.md')
  assert(rec, 'found artifact_import_timing for md')
  assert(typeof rec.totalMs === 'number', 'totalMs number')
  assert(typeof rec.delta_tools_chunk === 'number' && rec.delta_tools_chunk === 7, 'chunkLoadMs 7 propagated')
  assert(rec.fileSize > 0, 'fileSize present')
  assert(rec.sessionId === sessionId, 'sessionId ok')
  assert(rec.callId === 'call_abc'.slice(0,8) || rec.callId === 'call_abc', 'callId present (sliced)')
  assert('t1_tools_chunk_loaded_ms' in rec && 't5_card_built_ms' in rec, 't1..t5 present')
  console.log('DIAG md:', JSON.stringify(rec))

  // 2) office file (pptx) — should have t2 office ingest delta path
  const zip = new JSZip()
  zip.file('ppt/slides/slide1.xml', '<p:sld xmlns:p=\"http://x\"><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>Hello Slide</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>')
  zip.file('[Content_Types].xml', '<Types/>')
  const buf = await zip.generateAsync({ type: 'nodebuffer' })
  writeFileSync(join(cwd, 'deck.pptx'), buf)
  const meta2 = await importSessionCwdFile({ absPath: join(cwd, 'deck.pptx'), sessionCwd: cwd, sessionId })
  assert(meta2, 'pptx import ok (html or file fallback)')
  lines = diagLines()
  rec = [...lines].reverse().find(r => r.event === 'artifact_import_timing' && r.ext === '.pptx')
  assert(rec, 'found artifact_import_timing for pptx')
  assert(typeof rec.t2_office_ingest_start_ms === 'number', 't2 present for office')
  assert(typeof rec.t3_parse_done_ms === 'number', 't3 present')
  assert(rec.fileSize > 0, 'pptx fileSize')
  console.log('DIAG pptx:', JSON.stringify(rec))

  // 3) skip path still emits diag (empty file)
  writeFileSync(join(cwd, 'empty.txt'), '')
  await importSessionCwdFile({ absPath: join(cwd, 'empty.txt'), sessionCwd: cwd, sessionId })
  lines = diagLines()
  rec = [...lines].reverse().find(r => r.event === 'artifact_import_timing' && r.reason === 'not_file_or_empty')
  assert(rec && rec.outcome === 'skip', 'skip still emits diag with outcome skip')
  console.log('DIAG skip:', JSON.stringify(rec))

  console.log('artifactImportTiming.selfcheck: all passed')
  // print last real diag sample for report
  const lastOk = [...diagLines()].reverse().find(r => r.event === 'artifact_import_timing' && r.outcome === 'ok')
  console.log('SAMPLE:', JSON.stringify(lastOk))
} finally {
  rmSync(root, { recursive: true, force: true })
}
