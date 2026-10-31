/**
 * Run: node --import tsx apps/desktop/src/main/artifact/storeQuarantine.selfcheck.mjs
 *
 * Lane C — ghost-card: after loadDoc quarantines an unparseable artifact (renames it to
 * `<id>.json.corrupt.<ts>`), the index row MUST be dropped too, otherwise the card survives as a
 * ghost ("产物不存在或已被删除") while its content is gone.
 *
 * Node only. Temp dataRoot. No electron. Directly constructs the doc (bypasses import) so the
 * assertion covers the store-layer contract regardless of what tools.ts emits.
 *
 * Layout (#214): the store root is `<dataRoot>/library/` — index.json + `<id>.json` doc cards only.
 * The quarantine rename therefore leaves `<id>.json.corrupt.<ts>` NEXT TO the doc, in `library/`.
 */
import { createRequire } from 'module'
import { mkdtempSync, readdirSync, rmSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { tmpdir } from 'os'
import { createJiti } from 'jiti'

const require = createRequire(import.meta.url)
const here = dirname(fileURLToPath(import.meta.url))
const jiti = createJiti(here)

function assert(cond, label) {
  if (!cond) {
    console.error('FAIL:', label)
    process.exit(1)
  }
  console.log('PASS:', label)
}

const { setArtifactDataRoot, saveArtifact, loadArtifact, listArtifactMeta } = await jiti.import(
  './store.ts',
)

const root = mkdtempSync(join(tmpdir(), 'fatiao-store-quarantine-'))
process.env.FATIAO_DATA_ROOT = root
setArtifactDataRoot(root)

const bigId = 'art_ghost_big'
const goodId = 'art_ghost_good'
const now = Date.now()

function mkDoc(id, markdown) {
  return {
    id,
    sessionId: 'sess_ghost_1',
    format: 'document',
    title: id,
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    content: { format: 'document', markdown },
  }
}

function hasId(id) {
  return listArtifactMeta().some((it) => it.id === id)
}

function corruptFiles(id) {
  // #214: doc cards live in `<dataRoot>/library/` (the store root), not in a bytes dir.
  const dir = join(root, 'library')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((n) => n.startsWith(`${id}.json.corrupt.`))
}

try {
  // 1. Save an over-cap document (markdown > 524288) — saveArtifact does not validate content,
  //    so this reproduces exactly what an unguarded import used to persist.
  await saveArtifact(mkDoc(bigId, 'x'.repeat(600000)))
  assert(hasId(bigId), 'over-cap doc saved + present in index before read')
  assert(corruptFiles(bigId).length === 0, 'no .corrupt. file before read')

  // 2. First read quarantines it and must drop the index row.
  const loaded = await loadArtifact(bigId)
  assert(loaded === null, 'loadArtifact(over-cap) -> null')
  assert(corruptFiles(bigId).length === 1, 'exactly one .corrupt. quarantine file on disk')
  assert(!hasId(bigId), 'index entry removed after quarantine (no ghost card)')

  // 3. Regression: a normal small document still reads back and keeps its index row.
  await saveArtifact(mkDoc(goodId, '# hi\nsmall'))
  const good = await loadArtifact(goodId)
  assert(good !== null && good.id === goodId, 'normal doc reads back non-null')
  assert(hasId(goodId), 'normal doc keeps its index entry')
  assert(corruptFiles(goodId).length === 0, 'normal doc never quarantined')

  console.log('OK: store quarantine drops the index row (no ghost card)')
} finally {
  rmSync(root, { recursive: true, force: true })
}
