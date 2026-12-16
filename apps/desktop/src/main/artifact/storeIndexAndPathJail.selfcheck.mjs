/**
 * Lane 4 — artifact index read-failure safety + cross-platform path/symlink jail.
 * Run: node --import tsx apps/desktop/src/main/artifact/storeIndexAndPathJail.selfcheck.mjs
 *
 * Why:
 *  - A corrupt/locked `library/index.json` used to look like an empty index, so
 *    sweeps deleted every blob and the next write clobbered the whole index.
 *  - Artifact ids may contain dots; extracting the id at the FIRST dot made
 *    `art.v1.2.pdf` look like orphan `art` and deleted live bytes.
 *  - Windows path containment was case-sensitive, and neither resolve path
 *    followed symlinks, so a symlink inside a session could expose host files
 *    or `<dataRoot>/agent/credentials.enc`.
 *
 * Node only. Temp dataRoot. No electron, no network.
 *
 * Negative controls:
 *  - loadIndex returning empty on parse error → corrupt-index checks fail
 *  - sweep extracting id at first dot → dot-id blob is deleted
 *  - case-sensitive containment helper → Windows case mismatch rejected
 *  - dropping realpath containment/sensitive check → symlink checks fail
 */
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  symlinkSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, normalize as normalizePath } from 'node:path'

const root = mkdtempSync(join(tmpdir(), 'fatiao-store-index-jail-'))
const outside = mkdtempSync(join(tmpdir(), 'fatiao-store-outside-'))
process.env.FATIAO_DATA_ROOT = root

const store = await import('./store.ts')
const sessionStore = await import('../session/store.ts')
store.setArtifactDataRoot(root)
sessionStore.setSessionsDataRoot(root)

let passed = 0
function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exitCode = 1
    throw new Error(label)
  }
  passed += 1
  console.log('PASS:', label)
}
function throwMessage(fn) {
  try {
    fn()
    return null
  } catch (err) {
    return String(err && err.message ? err.message : err)
  }
}

try {
  const storeDir = store.artifactStoreDir()
  mkdirSync(storeDir, { recursive: true })

  // ── B3: corrupt index must fail closed (no sweeps, no overwrite) ──
  const corruptRaw = '{"version":1,"items":['
  writeFileSync(join(storeDir, 'index.json'), corruptRaw)
  const b3Sess = sessionStore.ensureSessionDir('sess_b3_corrupt', 'b3')
  const b3Bytes = store.bytesDirForSession(b3Sess.sessionId)
  mkdirSync(b3Bytes, { recursive: true })
  writeFileSync(join(b3Bytes, 'art_live.pdf'), 'live bytes')
  writeFileSync(join(storeDir, 'art_live.json'), '{"id":"art_live"}')
  writeFileSync(join(storeDir, 'art_orphan.pdf'), 'maybe orphan')

  assert(
    store.sweepOrphanArtifactBlobs(0) === 0 &&
      existsSync(join(storeDir, 'art_orphan.pdf')) &&
      existsSync(join(storeDir, 'art_live.json')) &&
      existsSync(join(b3Bytes, 'art_live.pdf')),
    'B3.1 corrupt index aborts global sweep without deleting any file',
  )
  assert(
    store.sweepSessionArtifactBlobs(b3Sess.sessionId, 0) === 0 &&
      existsSync(join(b3Bytes, 'art_live.pdf')),
    'B3.2 corrupt index aborts session sweep without deleting any blob',
  )

  const now = Date.now()
  let saveErr = null
  try {
    await store.saveArtifact({
      id: 'art_new_during_corrupt',
      sessionId: b3Sess.sessionId,
      format: 'document',
      title: 'new',
      status: 'draft',
      createdAt: now,
      updatedAt: now,
      content: { format: 'document', markdown: 'body' },
    })
  } catch (err) {
    saveErr = err
  }
  assert(
    saveErr && /unreadable/i.test(String(saveErr.message ?? saveErr)),
    'B3.3 saveArtifact/upsert refuses an unreadable index with a diagnosable error',
  )
  assert(
    readFileSync(join(storeDir, 'index.json'), 'utf8') === corruptRaw,
    'B3.4 corrupt index.json bytes are preserved (not clobbered)',
  )
  assert(
    Array.isArray(store.listArtifactMeta()),
    'B3.5 read-only listArtifactMeta stays safe (no crash) on corrupt index',
  )
  assert(
    JSON.parse('{"version":1,"items":null}') &&
      (() => {
        writeFileSync(join(storeDir, 'index.json'), '{"version":1,"items":null}')
        return (
          store.sweepOrphanArtifactBlobs(0) === 0 &&
          existsSync(join(storeDir, 'art_orphan.pdf'))
        )
      })(),
    'B3.6 non-array items is unreadable too (sweep still aborts)',
  )

  // ── B3: dot-containing artifact ids survive both sweeps ──
  writeFileSync(join(storeDir, 'index.json'), JSON.stringify({ version: 1, items: [] }))
  rmSync(join(storeDir, 'art_orphan.pdf'), { force: true })
  rmSync(join(storeDir, 'art_live.json'), { force: true })
  rmSync(join(storeDir, 'art_new_during_corrupt.json'), { force: true })
  const dotId = 'art.v1.2'
  const dotSess = sessionStore.ensureSessionDir('sess_dot_id', 'dot')
  const dotBytes = store.bytesDirForSession(dotSess.sessionId)
  mkdirSync(dotBytes, { recursive: true })
  await store.saveArtifact({
    id: dotId,
    sessionId: dotSess.sessionId,
    format: 'document',
    title: 'dot id',
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    content: { format: 'document', markdown: 'dot body' },
  })
  writeFileSync(join(dotBytes, `${dotId}.pdf`), 'dot-id pdf')
  const orphanId = 'art.orphan.9'
  writeFileSync(join(dotBytes, `${orphanId}.pdf`), 'orphan pdf')
  writeFileSync(join(storeDir, `${orphanId}.json`), '{"id":"art.orphan.9"}')
  assert(store.sweepOrphanArtifactBlobs(0) === 1, 'B3.7 store-root sweep removes only the orphan doc')
  assert(
    existsSync(join(storeDir, `${dotId}.json`)) &&
      store.listArtifactMeta().some((it) => it.id === dotId),
    'B3.8 dot-containing artifact doc/card is preserved by the shared-root sweep',
  )
  assert(
    store.sweepSessionArtifactBlobs(dotSess.sessionId, 0) === 1 &&
      existsSync(join(dotBytes, `${dotId}.pdf`)) &&
      !existsSync(join(dotBytes, `${orphanId}.pdf`)),
    'B3.9 dot-containing artifact blob survives the session sweep',
  )

  // ── B6: Windows containment helper is case-insensitive and separator-safe ──
  assert(
    store.isPathContained('c:\\Temp\\Demo\\a.txt', 'C:\\Temp\\Demo', 'win32'),
    'B6.1 Windows drive/folder case mismatch is accepted',
  )
  assert(
    store.isPathContained('C:\\Temp\\Demo', 'c:\\temp\\demo', 'win32'),
    'B6.2 Windows equal path differing only in case is accepted',
  )
  assert(
    !store.isPathContained('C:\\Temp\\Demo2\\a.txt', 'C:\\Temp\\Demo', 'win32'),
    'B6.3 Windows sibling prefix is not confused with containment',
  )
  assert(
    !store.isPathContained('/tmp/Demo/a.txt', '/tmp/demo', 'linux'),
    'B6.4 POSIX containment stays case-sensitive',
  )

  // ── B6: symlink containment + sensitive host paths ──
  const b6 = sessionStore.ensureSessionDir('sess_b6_symlink', 'b6')
  const b6Dir = sessionStore.resolveSessionAbsolutePath(b6.sessionId)
  mkdirSync(b6Dir, { recursive: true })
  writeFileSync(join(outside, 'secret.txt'), 'outside secret')
  symlinkSync(join(outside, 'secret.txt'), join(b6Dir, 'escape.txt'))
  assert(
    throwMessage(() => store.resolveArtifactPathForSession('escape.txt', b6.sessionId)) ===
      'Path escapes session directory',
    'B6.5 symlink inside session pointing to an outside file is rejected',
  )
  symlinkSync(outside, join(b6Dir, 'linked-dir'))
  assert(
    throwMessage(() =>
      store.resolveArtifactPathForSession('linked-dir/secret.txt', b6.sessionId),
    ) === 'Path escapes session directory',
    'B6.6 file through a symlinked directory escaping the session is rejected',
  )
  symlinkSync(join(outside, 'does-not-exist'), join(b6Dir, 'broken.txt'))
  assert(
    throwMessage(() => store.resolveArtifactPathForSession('broken.txt', b6.sessionId)) ===
      'Path escapes session directory',
    'B6.7 broken symlink inside session fails closed',
  )

  mkdirSync(join(root, 'agent'), { recursive: true })
  writeFileSync(join(root, 'agent', 'credentials.enc'), 'sealed')
  symlinkSync(join(root, 'agent', 'credentials.enc'), join(b6Dir, 'creds.txt'))
  assert(
    throwMessage(() => store.resolveArtifactPathForSession('creds.txt', b6.sessionId)) ===
      'Path escapes session directory',
    'B6.8 symlink to <dataRoot>/agent/credentials.enc is rejected',
  )
  assert(
    throwMessage(() => store.resolveArtifactPathForSession('agent/credentials.enc', b6.sessionId)) ===
      'Path escapes session directory',
    'B6.9 direct dataRoot-relative agent/credentials.enc is rejected despite inDataRoot',
  )
  assert(
    throwMessage(() => store.resolveArtifactPath('agent/credentials.enc')) ===
      'Path escapes data root',
    'B6.10 resolveArtifactPath also refuses the sealed credential file',
  )

  writeFileSync(join(b6Dir, 'ok.txt'), 'legit')
  assert(
    store.resolveArtifactPathForSession('ok.txt', b6.sessionId) === normalizePath(join(b6Dir, 'ok.txt')),
    'B6.11 a normal file inside the session still resolves',
  )

  console.log(`OK: ${passed} assertions passed (index fail-safe + path/symlink jail)`)
} finally {
  rmSync(root, { recursive: true, force: true })
  rmSync(outside, { recursive: true, force: true })
}

