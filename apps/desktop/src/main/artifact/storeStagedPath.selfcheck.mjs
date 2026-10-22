/**
 * Run: node --import tsx apps/desktop/src/main/artifact/storeStagedPath.selfcheck.mjs
 *
 * Why: an upload staged before the first send is stored as the dataRoot-relative
 * path `sessions/.staging/<sessionId>/uploads/<name>` (artifact/tools.ts
 * storedArtifactPath). The first send calls session/store.ts#moveStagedUploads,
 * which renames the file into `<session dir>/uploads/<name>` and rm -rf's the
 * staging root — so the stored content.path pointed at a deleted file and clicking
 * the card rendered "Artifact not found" (E_ARTIFACT_NOT_FOUND).
 *
 * The fix lives at the read seam only: resolveArtifactPathForSession rewrites the
 * staging prefix onto the session's own storage dir and then runs the unchanged
 * jail. This selfcheck pins that rewrite, keeps foreign-session staging paths and
 * traversal suffixes refused, and proves ordinary paths resolve exactly as before.
 *
 * Node only. Temp dataRoot + session index. No electron.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { join, dirname, normalize } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

let passed = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  passed += 1
  console.log('PASS:', label)
}

const {
  setArtifactDataRoot,
  resolveArtifactPathForSession,
  resolveArtifactPath,
  saveArtifact,
  loadArtifact,
} = await jiti.import('./store.ts')
const { setSessionsDataRoot, moveStagedUploads } = await jiti.import('../session/store.ts')

const root = mkdtempSync(join(tmpdir(), 'fatiao-staged-path-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)
setSessionsDataRoot(root)

const sessionId = 'sess_staged_1'
const otherSessionId = 'sess_staged_other'
const relativeDir = '20260824/120000'

function writeSessionIndex(items) {
  mkdirSync(join(root, 'sessions'), { recursive: true })
  writeFileSync(
    join(root, 'sessions', 'index.json'),
    JSON.stringify({ version: 1, items }),
  )
}

function throwLabel(fn) {
  try {
    fn()
    return null
  } catch (err) {
    return String(err && err.message ? err.message : err)
  }
}

try {
  // ── (a) staged upload survives moveStagedUploads ──
  writeSessionIndex([
    {
      sessionId,
      relativeDir,
      createdDate: '20260824',
      folderName: '120000',
      createdAt: Date.now(),
    },
  ])

  const stagedRel = `sessions/.staging/${sessionId}/uploads/a.png`
  const stagedAbs = join(root, 'sessions', '.staging', sessionId, 'uploads', 'a.png')
  mkdirSync(dirname(stagedAbs), { recursive: true })
  writeFileSync(stagedAbs, 'PNGDATA')

  await saveArtifact({
    id: 'art_staged_1',
    sessionId,
    format: 'file',
    title: 'a.png',
    status: 'draft',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    content: { format: 'file', path: stagedRel, name: 'a.png', size: 7 },
  })
  const stored = await loadArtifact('art_staged_1')
  assert(
    stored !== null && stored.content.format === 'file' && stored.content.path === stagedRel,
    '(a) artifact row stores the staged relative path',
  )

  const beforeMove = resolveArtifactPathForSession(stagedRel, sessionId)
  assert(
    beforeMove === normalize(stagedAbs) && existsSync(beforeMove),
    '(a) before the first send the staged file itself resolves (existing behaviour kept)',
  )

  const sessionDirAbs = join(root, 'sessions', relativeDir)
  mkdirSync(sessionDirAbs, { recursive: true })
  const moved = moveStagedUploads(sessionId, sessionDirAbs)
  assert(moved.moved.length === 1 && moved.moved[0] === 'a.png', '(a) moveStagedUploads moved a.png')

  const movedAbs = join(sessionDirAbs, 'uploads', 'a.png')
  assert(existsSync(movedAbs), '(a) moved file exists in the session folder')
  assert(!existsSync(stagedAbs), '(a) staging copy is gone (old stored path would dangle)')

  const resolved = resolveArtifactPathForSession(stagedRel, sessionId)
  assert(resolved === normalize(movedAbs), '(a) staged path now resolves to the moved file')
  assert(existsSync(resolved), '(a) resolved file EXISTS (no Artifact not found)')

  // ── (b) a staged path owned by ANOTHER session is refused ──
  const foreignRel = `sessions/.staging/${otherSessionId}/uploads/b.png`
  const foreignErr = throwLabel(() => resolveArtifactPathForSession(foreignRel, sessionId))
  assert(foreignErr === 'Path escapes session directory', '(b) foreign staging session id is refused')
  const ownStaged = resolveArtifactPathForSession(
    `sessions/.staging/${sessionId}/uploads/b.png`,
    sessionId,
  )
  assert(
    ownStaged === normalize(join(sessionDirAbs, 'uploads', 'b.png')),
    '(b) this session own staged prefix maps onto its uploads dir, not a foreign folder',
  )

  // ── (c) ordinary session-relative uploads path is byte-identical to today ──
  const ordinaryRel = `sessions/${relativeDir}/uploads/x.png`
  writeFileSync(join(root, ordinaryRel), 'X')
  const ordinary = resolveArtifactPathForSession(ordinaryRel, sessionId)
  assert(ordinary === resolveArtifactPath(ordinaryRel), '(c) ordinary path resolves exactly as before')
  assert(ordinary === normalize(join(root, ordinaryRel)), '(c) ordinary path keeps its dataRoot-relative meaning')

  // ── (d) traversal after the staging prefix is still refused by the jail ──
  const evilRel = `sessions/.staging/${sessionId}/../../evil`
  const evilErr = throwLabel(() => resolveArtifactPathForSession(evilRel, sessionId))
  assert(evilErr === 'Path escapes session directory', '(d) traversal suffix is refused by the jail')

  const nestedEvilErr = throwLabel(() =>
    resolveArtifactPathForSession(`sessions/.staging/${sessionId}/uploads/../../../../evil`, sessionId),
  )
  assert(nestedEvilErr === 'Path escapes session directory', '(d) deep traversal suffix is refused too')

  console.log(`OK: ${passed} assertions passed (staged upload path rewritten onto the session dir)`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
