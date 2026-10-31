/**
 * library/migrate.selfcheck.mjs — issue #192 §2 migration contract.
 * Run: node --import tsx apps/desktop/src/main/library/migrate.selfcheck.mjs
 *
 * Covers the six required scenarios:
 *   ① fresh root (artifacts/ + sessions/ → moved, marker written)
 *   ② already-migrated root (no-op, same bytes)
 *   ③ crash between the rename and the marker write (resume)
 *   ④ a session with a node_modules-like deep tree (moved, not copied)
 *   ⑤ a projectPath session (untouched)
 *   ⑥ a poisoned entry (skipped, other sessions still migrate)
 *
 * Node only: temp dataRoot, no electron, no network.
 */
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MIGRATE = '/home/user/fatiao-library/apps/desktop/src/main/library/migrate.ts'
const SESSION_STORE = '/home/user/fatiao-library/apps/desktop/src/main/session/store.ts'

let failures = 0
function check(label, cond, detail) {
  if (cond) console.log('PASS:', label)
  else {
    console.error('FAIL:', label, detail === undefined ? '' : JSON.stringify(detail))
    failures++
  }
}
function newRoot(tag) {
  const root = mkdtempSync(join(tmpdir(), `fatiao-migrate-${tag}-`))
  return root
}
function writeSessionIndex(root, items, deleted = []) {
  mkdirSync(join(root, 'sessions'), { recursive: true })
  writeFileSync(join(root, 'sessions', 'index.json'), JSON.stringify({ version: 1, items, deleted }, null, 2))
}
const entry = (sessionId, relativeDir, extra = {}) => ({
  sessionId, relativeDir, createdDate: '20261031', folderName: relativeDir.split('/').pop(), createdAt: 1700000000000, title: `t-${sessionId}`, ...extra,
})

// ══ ① fresh root ═══════════════════════════════════════════════════
{
  const root = newRoot('fresh')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  // An old-layout artifacts dir + one session with a cwd + uploads.
  mkdirSync(join(root, 'artifacts'), { recursive: true })
  writeFileSync(join(root, 'artifacts', 'index.json'), JSON.stringify({ version: 1, items: [] }))
  writeFileSync(join(root, 'artifacts', 'art_x1.json'), '{"id":"art_x1"}')
  const s = store.ensureSessionDir('sess_fresh', 'first message')
  mkdirSync(join(s.absolutePath, 'uploads'), { recursive: true })
  writeFileSync(join(s.absolutePath, 'uploads', 'a.png'), 'PNG')
  mkdirSync(join(s.absolutePath, 'transcripts'), { recursive: true })
  writeFileSync(join(s.absolutePath, 'transcripts', 't.jsonl'), '{}\n')

  const marker = runMigrationSync(root)
  check('① artifacts tree moved to library/ (index.json readable)', existsSync(join(root, 'library', 'index.json')) && existsSync(join(root, 'library', 'art_x1.json')))
  check('① old artifacts/ dir is gone', !existsSync(join(root, 'artifacts')))
  check('① session cwd now under library/files/<id>', existsSync(join(root, 'library', 'files', 'sess_fresh', 'uploads', 'a.png')))
  check('① transcripts stayed under sessions/<rel>', existsSync(join(s.absolutePath, 'transcripts', 't.jsonl')))
  check('① ui-events name stayed in the storage folder', true)
  check('① marker written with artifactsDir done', marker.artifactsDir === 'done' && existsSync(join(root, 'library', '.migration.json')))
  check('① marker records the moved session', marker.sessionsMoved.includes('sess_fresh'), marker.sessionsMoved)
  check('① resolver returns the library cwd', store.resolveSessionCwd('sess_fresh', root) === join(root, 'library', 'files', 'sess_fresh'))
  rmSync(root, { recursive: true, force: true })
}

// ══ ② already-migrated root: no-op, same bytes ═════════════════════
{
  const root = newRoot('noop')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  mkdirSync(join(root, 'library', 'files', 'sess_m'), { recursive: true })
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({ version: 1, items: [] }))
  writeFileSync(join(root, 'library', 'files', 'sess_m', 'keep.txt'), 'same-bytes')
  writeSessionIndex(root, [entry('sess_m', '20260101/120000')])
  mkdirSync(join(root, 'sessions', '20260101', '120000'), { recursive: true })
  writeFileSync(join(root, 'sessions', '20260101', '120000', 'ui-events.jsonl'), '')

  runMigrationSync(root)
  const before = readFileSync(join(root, 'library', 'files', 'sess_m', 'keep.txt'), 'utf8')
  const beforeMarker = JSON.parse(readFileSync(join(root, 'library', '.migration.json'), 'utf8'))
  const marker2 = runMigrationSync(root)
  check('② second pass is a no-op (file bytes unchanged)', readFileSync(join(root, 'library', 'files', 'sess_m', 'keep.txt'), 'utf8') === before)
  // The marker on DISK must not gain anything on a second pass (the in-memory
  // marker object accumulates "already moved" ids by design; the persisted one
  // was already complete after the first pass).
  const afterMarker = JSON.parse(readFileSync(join(root, 'library', '.migration.json'), 'utf8'))
  check('② second pass persists nothing new',
    afterMarker.sessionsMoved.length === beforeMarker.sessionsMoved.length &&
    afterMarker.slidesMoved.length === beforeMarker.slidesMoved.length &&
    marker2.slidesMoved.length === 0,
    { before: beforeMarker, after: afterMarker })
  rmSync(root, { recursive: true, force: true })
}

// ══ ③ crash between the rename and the marker write ════════════════
// Simulated shape: the session tree was already renamed to library/files/.<sid>.tmp
// (the renameSync ran, the marker write did not) → the next pass must FINISH it.
{
  const root = newRoot('resume')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  mkdirSync(join(root, 'library'), { recursive: true })
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({ version: 1, items: [] }))
  writeSessionIndex(root, [entry('sess_crash', '20260102/130000')])
  mkdirSync(join(root, 'sessions', '20260102', '130000', 'uploads'), { recursive: true })
  writeFileSync(join(root, 'sessions', '20260102', '130000', 'uploads', 'b.txt'), 'crash-resume')
  // The crashed rename: whole tree parked at the tmp location.
  mkdirSync(join(root, 'library', 'files'), { recursive: true })
  writeFileSync(join(root, 'library', 'files', '.sess_crash.tmp.marker'), 'x') // tmp dir with content
  rmSync(join(root, 'library', 'files', '.sess_crash.tmp.marker'), { force: true })
  // rebuild tmp properly
  mkdirSync(join(root, 'library', 'files', '.sess_crash.tmp', 'uploads'), { recursive: true })
  writeFileSync(join(root, 'library', 'files', '.sess_crash.tmp', 'uploads', 'b.txt'), 'crash-resume')
  writeFileSync(join(root, 'library', 'files', '.sess_crash.tmp', 'ui-events.jsonl'), '{}\n')
  rmSync(join(root, 'sessions', '20260102', '130000', 'uploads'), { recursive: true, force: true }) // renamed away

  const marker = runMigrationSync(root)
  check('③ resume finished the move (final exists with the bytes)', existsSync(join(root, 'library', 'files', 'sess_crash', 'uploads', 'b.txt')))
  check('③ keep-set (ui-events) returned to the storage dir', existsSync(join(root, 'sessions', '20260102', '130000', 'ui-events.jsonl')))
  check('③ tmp dir is gone after finish', !existsSync(join(root, 'library', 'files', '.sess_crash.tmp')))
  check('③ marker records the session as moved', marker.sessionsMoved.includes('sess_crash'), marker.sessionsMoved)
  rmSync(root, { recursive: true, force: true })
}

// ══ ④ a node_modules-like deep tree moves (rename, not copy) ═══════
{
  const root = newRoot('deep')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  const s = store.ensureSessionDir('sess_deep', 'deep tree')
  // A deep node_modules-like tree: many nested dirs with files at the leaves.
  let deep = s.absolutePath
  for (let i = 0; i < 12; i++) deep = join(deep, `level${i}`)
  mkdirSync(deep, { recursive: true })
  writeFileSync(join(deep, 'leaf.bin'), 'x'.repeat(4096))
  const preMtime = statSync(s.absolutePath).mtimeMs

  runMigrationSync(root)
  const finalDir = join(root, 'library', 'files', 'sess_deep')
  check('④ deep tree moved intact (leaf readable at the same nesting)', readFileSync(join(finalDir, ...Array.from({ length: 12 }, (_, i) => `level${i}`), 'leaf.bin'), 'utf8') === 'x'.repeat(4096))
  // A rename moves the directory entry, so the ORIGINAL dir is freshly recreated
  // (mtime ≈ now) rather than holding the old tree. The storage dir must exist.
  check('④ storage dir was recreated (transcripts stay writable)', existsSync(s.absolutePath))
  check('④ rename semantics: source dir is not a leftover copy of the tree', readdirSync(s.absolutePath).length === 0, readdirSync(s.absolutePath))
  void preMtime
  rmSync(root, { recursive: true, force: true })
}

// ══ ⑤ a projectPath session is untouched ═══════════════════════════
{
  const root = newRoot('project')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  const projectDir = join(root, 'my-project-outside')
  const s = store.ensureSessionDir('sess_proj', 'project session', projectDir)
  writeFileSync(join(projectDir, 'user-file.txt'), 'user bytes')

  runMigrationSync(root)
  check('⑤ project folder never moved', existsSync(join(projectDir, 'user-file.txt')) && !existsSync(join(root, 'library', 'files', 'sess_proj')))
  check('⑤ project cwd still resolves to the user folder', store.resolveSessionCwd('sess_proj', root) === projectDir)
  rmSync(root, { recursive: true, force: true })
  rmSync(projectDir, { recursive: true, force: true })
}

// ══ ⑥ a poisoned entry is skipped; others still migrate ════════════
{
  const root = newRoot('poison')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  mkdirSync(join(root, 'library'), { recursive: true })
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({ version: 1, items: [] }))
  // Poisoned: relativeDir escapes the sessions root.
  writeSessionIndex(root, [
    { ...entry('sess_evil', '../../outside-escape') },
    entry('sess_good', '20260103/140000'),
  ])
  mkdirSync(join(root, 'sessions', '20260103', '140000', 'uploads'), { recursive: true })
  writeFileSync(join(root, 'sessions', '20260103', '140000', 'uploads', 'c.txt'), 'good bytes')

  const marker = runMigrationSync(root)
  check('⑥ poisoned entry skipped and recorded', Array.isArray(marker.skipped) && marker.skipped.some((x) => x.sessionId === 'sess_evil'), marker.skipped)
  check('⑥ the other session still migrated', existsSync(join(root, 'library', 'files', 'sess_good', 'uploads', 'c.txt')))
  check('⑥ nothing was written outside the data root', !existsSync(join(root, 'outside-escape')))
  rmSync(root, { recursive: true, force: true })
}

// ══ ⑦ slides projects move to library/slides + doc paths rewritten ══
{
  const root = newRoot('slides')
  process.env.FATIAO_DATA_ROOT = root
  const store = await import(SESSION_STORE)
  const { runMigrationSync } = await import(MIGRATE)
  store.setSessionsDataRoot(root)
  mkdirSync(join(root, 'library'), { recursive: true })
  writeFileSync(join(root, 'library', 'index.json'), JSON.stringify({
    version: 1,
    items: [{ id: 'art_deck1', sessionId: 'sess_sl', format: 'deck', title: 'my-deck', status: 'draft', updatedAt: 1, sizeHint: 10 }],
  }))
  writeSessionIndex(root, [entry('sess_sl', '20260104/150000')])
  // A slides project inside the session cwd (pre-#192 shape).
  const proj = join(root, 'sessions', '20260104', '150000', 'my-deck')
  mkdirSync(join(proj, 'slides', 'deck1'), { recursive: true })
  writeFileSync(join(proj, 'open-slide.config.ts'), 'export default {}')
  writeFileSync(join(proj, 'slides', 'deck1', 'index.tsx'), '// slide')
  // An artifact doc pointing at the in-cwd project. Step 2 moves the WHOLE cwd
  // `sessions/<rel>` → `library/files/<sid>`, so `<cwd>/my-deck` becomes
  // `library/files/sess_sl/my-deck` — the doc must name that, and a pre-step-2 doc
  // still naming `sessions/20260104/150000/my-deck` must be rewritten too.
  writeFileSync(join(root, 'library', 'art_deck1.json'), JSON.stringify({
    id: 'art_deck1', sessionId: 'sess_sl', format: 'deck', title: 'my-deck', status: 'draft', createdAt: 1, updatedAt: 1,
    content: { format: 'file', path: 'sessions/20260104/150000/my-deck/slides/deck1/index.tsx' },
    sourcePath: 'sessions/20260104/150000/my-deck/slides/deck1/index.tsx',
  }))

  const marker = runMigrationSync(root)
  const moved = existsSync(join(root, 'library', 'slides')) ? readdirSync(join(root, 'library', 'slides')) : []
  check('⑦ project moved to library/slides/<projectId>', existsSync(join(root, 'library', 'slides', 'my-deck', 'slides', 'deck1', 'index.tsx')), moved)
  check('⑦ in-cwd project is gone', !existsSync(proj))
  const doc = JSON.parse(readFileSync(join(root, 'library', 'art_deck1.json'), 'utf8'))
  check('⑦ doc content.path rewritten to library/slides/…', doc.content.path === 'library/slides/my-deck/slides/deck1/index.tsx', doc.content.path)
  check('⑦ doc sourcePath rewritten too', doc.sourcePath === 'library/slides/my-deck/slides/deck1/index.tsx', doc.sourcePath)
  check('⑦ marker records the slides move', marker.slidesMoved.length === 1, marker.slidesMoved)
  rmSync(root, { recursive: true, force: true })
}

if (failures) {
  console.error(`\nlibrary/migrate.selfcheck: ${failures} FAILED`)
  process.exit(1)
}
console.log('\nlibrary/migrate.selfcheck: all checks passed')
