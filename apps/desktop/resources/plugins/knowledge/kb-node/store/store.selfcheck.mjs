#!/usr/bin/env node
// kb-node/store/store.selfcheck.mjs — L3 gate for the pure-Node knowledge store.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/store/store.selfcheck.mjs
//
// Plain node, no framework. Real temp dirs, paths derived from import.meta.url
// (never process.cwd()). Exits non-zero on any failure.
//
// Score semantics note (spec §3.5 / TODO-lanes L3): the contract is
//   score = chromaCosineScore(cos) = 1 − cos
// The retired Python code created Chroma collections with hnsw:space:'cosine'
// (kb-service/main.py:388), so its distance was exactly 1 − cos ∈ [0,2] — which
// is also what the pack's model-facing docs still promise ("score is Chroma cosine
// distance", "cite a chunk only when score < 1.2"). The contract was briefly frozen
// as 2 − 2·cos (squared-L2); the parent corrected it back to 1 − cos on 2026-10-03
// precisely so that documented threshold keeps its meaning. The orthogonal case
// pins the difference exactly: cos=0 -> 1 (2−2cos would give 2), so switching the
// store back to 2−2·cos turns this file red.

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const { openStore } = await import(join(HERE, 'index.mjs'))
const { KB_ID_RE, EMBED_SPACE, chromaCosineScore } = await import(join(HERE, '..', 'types.mjs'))

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`)
  }
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, `got ${a} want ${e}`)
}
function near(label, actual, expected, eps = 1e-6) {
  check(label, Number.isFinite(actual) && Math.abs(actual - expected) <= eps, `got ${actual} want ~${expected}`)
}
function throwsCode(label, fn, code) {
  try {
    fn()
    check(label, false, 'did not throw')
  } catch (err) {
    check(label, err && err.code === code, `threw ${err && err.code} (${err && err.message})`)
  }
}
async function throwsCodeAsync(label, fn, code) {
  try {
    await fn()
    check(label, false, 'did not throw')
  } catch (err) {
    check(label, err && err.code === code, `threw ${err && err.code} (${err && err.message})`)
  }
}

/** Independent cosine (hand-written, deliberately not the store's). */
function cosByHand(a, b) {
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i]
    na += a[i] * a[i]
    nb += b[i] * b[i]
  }
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

const roots = []
function tmpRoot(tag) {
  const r = mkdtempSync(join(tmpdir(), `kb-store-${tag}-`))
  roots.push(r)
  return r
}
function cleanup() {
  for (const r of roots) {
    try {
      rmSync(r, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
}
// Always reap fixtures, even when an assertion fails and we exit(1).
process.on('exit', cleanup)

// ── 1. openStore + KB CRUD + duplicate name + legacy index shape ────────────
const root = tmpRoot('crud')
const store = await openStore({ dataRoot: root })
check('openStore creates knowledge/ + kb/ + originals/ + state/',
  existsSync(join(root, 'knowledge', 'kb')) &&
  existsSync(join(root, 'knowledge', 'originals')) &&
  existsSync(join(root, 'knowledge', 'state')))

const kbA = store.create('  Alpha   KB ')
eq('create trims/collapses name', kbA.name, 'Alpha KB')
check('create id matches KB_ID_RE', KB_ID_RE.test(kbA.id), kbA.id)
eq('create returns legacy file shape', [kbA.files, kbA.createdAt.length > 0], [[], true])
eq('create does not write needsReimport', 'needsReimport' in kbA, false)
throwsCode('create duplicate name -> E_KB_DUPLICATE_NAME', () => store.create('Alpha KB'), 'E_KB_DUPLICATE_NAME')
throwsCode('create empty name throws', () => store.create('   '), undefined)

const kbB = store.create('Beta')
eq('list returns index order', store.list().map((k) => k.name), ['Alpha KB', 'Beta'])
check('get returns the kb', store.get(kbA.id)?.name === 'Alpha KB')
eq('get missing -> undefined', store.get('nope'), undefined)

// legacy index.json shape on disk
{
  const raw = JSON.parse(readFileSync(join(root, 'knowledge', 'index.json'), 'utf-8'))
  eq('index.json version is 1', raw.version, 1)
  check('index.json keeps {version,kbs:[{id,name,createdAt,files}]}',
    Array.isArray(raw.kbs) && raw.kbs.every((k) => typeof k.id === 'string' && typeof k.name === 'string' &&
      typeof k.createdAt === 'string' && Array.isArray(k.files)))
}

eq('rename missing -> undefined', store.rename('nope', 'x'), undefined)
eq('rename updates name', store.rename(kbB.id, 'Beta 2')?.name, 'Beta 2')
throwsCode('rename to existing -> E_KB_DUPLICATE_NAME', () => store.rename(kbB.id, 'Alpha KB'), 'E_KB_DUPLICATE_NAME')

// ── 2. files ────────────────────────────────────────────────────────────────
eq('addFile on missing kb -> undefined', store.addFile('nope', { id: 'f1', name: 'a.txt', ext: 'txt', size: 3 }), undefined)
const f1 = store.addFile(kbA.id, { id: 'f1', name: 'a.txt', ext: 'txt', size: 3 })
eq('addFile defaults status pending', f1.status, 'pending')
eq('files lists it', store.files(kbA.id).length, 1)
eq('isIngested false while pending', store.isIngested(kbA.id), false)
eq('updateFile patches', store.updateFile(kbA.id, 'f1', { status: 'done', chunks: 3 })?.status, 'done')
eq('isIngested true after done', store.isIngested(kbA.id), true)
eq('updateFile missing -> undefined', store.updateFile(kbA.id, 'zz', { status: 'done' }), undefined)
eq('names maps existing ids in order', store.names([kbB.id, 'nope', kbA.id]), [
  { id: kbB.id, name: 'Beta 2' },
  { id: kbA.id, name: 'Alpha KB' },
])

// ── 3. originals ────────────────────────────────────────────────────────────
const srcFile = join(root, 'src.txt')
writeFileSync(srcFile, 'hello original bytes')
const saved = store.saveOriginal(kbA.id, 'f1', 'a.txt', srcFile)
check('saveOriginal returns path under originals/<kb>/<file>/',
  saved.includes(join('originals', kbA.id, 'f1')) && existsSync(saved), saved)
eq('saveOriginal copies bytes', readFileSync(saved, 'utf-8'), 'hello original bytes')
eq('originalPath resolves', store.originalPath(kbA.id, 'f1'), saved)
eq('originalPath missing -> null', store.originalPath(kbA.id, 'zz'), null)
store.removeOriginals(kbA.id, 'f1')
eq('removeOriginals deletes dir', store.originalPath(kbA.id, 'f1'), null)

// ── 4. writeChunks -> chunkCount/meta; search order + 1-cos ─────────────────
// vectors: [1,0], [0,1], [0.6,0.8]  (unit norm for the last one: 0.36+0.64=1)
store.writeChunks({
  kbId: kbA.id,
  fileId: 'f1',
  source: 'a.txt',
  texts: ['t0', 't1', 't2'],
  vectors: [
    [1, 0],
    [0, 1],
    [0.6, 0.8],
  ],
  dim: 2,
  model: 'test-model',
  dtype: 'int8',
})
eq('writeChunks updates chunkCount', store.chunkCount(kbA.id), 3)
const metaA = store.meta(kbA.id)
eq('meta dim/chunks/files', [metaA.dim, metaA.chunks, metaA.files['a.txt']], [2, 3, 3])
eq('meta reports float32 regardless of request dtype', metaA.dtype, 'float32')
eq('writeChunks writes vectors.idx.json contract',
  Object.keys(JSON.parse(readFileSync(join(root, 'knowledge', 'kb', kbA.id, 'vectors.idx.json'), 'utf-8'))).sort(),
  ['bytesPerRow', 'count', 'dim', 'dtype'])
check('chunks.jsonl row order matches vectors.bin',
  readFileSync(join(root, 'knowledge', 'kb', kbA.id, 'chunks.jsonl'), 'utf-8').trim().split('\n').length === 3)
throwsCode('writeChunks chunk/vector mismatch throws',
  () => store.writeChunks({ kbId: kbA.id, fileId: 'x', source: 'x.txt', texts: ['a'], vectors: [], dim: 2 }),
  'E_KB_INGEST_FAILED')

const hits = store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 5 })
eq('search hit shape', Object.keys(hits[0]).sort(), ['chunk', 'score', 'source', 'tag'])
near('search ascending: score[0]', hits[0].score, 0)
near('search ascending: score[1] (cos=0.6)', hits[1].score, 0.4)
near('search ascending: score[2] (cos=0)', hits[2].score, 1)
check('search ascending order holds', hits[0].score <= hits[1].score && hits[1].score <= hits[2].score)
eq('search tag always empty', hits.map((h) => h.tag), ['', '', ''])
check('search top docs are the cos=1 rows', hits.slice(0, 2).map((h) => h.chunk).sort().join(','), 't0,t2')

// PIN: orthogonal cos=0 -> score must be exactly 1 (2−2cos would yield 2).
{
  const orth = store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 5 }).find((h) => h.chunk === 't1')
  eq('PIN 1-cos: orthogonal score === 1 (not 2)', orth.score, 1)
  const cos = cosByHand([1, 0], [0, 1])
  eq('hand cosine of orthogonal vectors is 0', cos, 0)
  eq('chromaCosineScore(0) === 1', chromaCosineScore(0), 1)
  check('2 - 2cos would differ (mutation would fail this file)', 2 - 2 * cos !== chromaCosineScore(cos))
}
// Intermediate vector: score must equal 1-cos computed independently.
{
  const h2 = store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 5 }).find((h) => h.chunk === 't2')
  const cos = cosByHand([1, 0], [0.6, 0.8])
  near('score(t2) === 1 - handCos', h2.score, 1 - cos, 1e-6)
  // regression guard: must NOT be the retired 2 − 2·cos scale
  check('score(t2) is not the retired 2-2cos scale', Math.abs(h2.score - (2 - 2 * cos)) > 0.1)
}

// limit + multiple queries + missing kb + empty kb
eq('search honours limit', store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 1 }).length, 1)
eq('search limit 0 -> no hits', store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 0 }), [])
eq('search skips missing kb (no throw)', store.search({ kbIds: ['missing-kb'], queryVectors: [[1, 0]], limit: 5 }), [])
eq('search over an empty KB -> no hits (no throw)', store.search({ kbIds: [kbB.id], queryVectors: [[1, 0]], limit: 5 }), [])
throwsCode('search with no query vectors -> E_KB_INVALID_QUERY',
  () => store.search({ kbIds: [kbA.id], queryVectors: [], limit: 5 }), 'E_KB_INVALID_QUERY')

// ── 5. concurrent reads do not corrupt ──────────────────────────────────────
{
  const runs = await Promise.all(
    Array.from({ length: 24 }, () => Promise.resolve(store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 5 }))),
  )
  const first = JSON.stringify(runs[0])
  check('24 concurrent searches agree', runs.every((r) => JSON.stringify(r) === first), first)
}

// ── 6. deleteChunks ─────────────────────────────────────────────────────────
eq('deleteChunks returns removed count', store.deleteChunks(kbA.id, 'a.txt'), 3)
eq('deleteChunks -> chunkCount 0', store.chunkCount(kbA.id), 0)
eq('deleteChunks -> search empty', store.search({ kbIds: [kbA.id], queryVectors: [[1, 0]], limit: 5 }), [])
eq('deleteChunks unknown source -> 0', store.deleteChunks(kbA.id, 'a.txt'), 0)

// ── 7. removeFile + remove(id) cleanup ──────────────────────────────────────
{
  store.writeChunks({ kbId: kbA.id, fileId: 'f1', source: 'a.txt', texts: ['again'], vectors: [[1, 0]], dim: 2 })
  const removed = store.removeFile(kbA.id, 'f1')
  eq('removeFile returns the removed file', removed.id, 'f1')
  store.saveOriginal(kbA.id, 'f1', 'a.txt', srcFile)
  check('kb dir exists before remove', existsSync(join(root, 'knowledge', 'kb', kbA.id)))
  eq('remove(kb) returns true', store.remove(kbA.id), true)
  check('remove deletes kb/<id>', !existsSync(join(root, 'knowledge', 'kb', kbA.id)))
  check('remove deletes originals/<id>', !existsSync(join(root, 'knowledge', 'originals', kbA.id)))
  eq('remove missing kb -> false', store.remove('zzz'), false)
  eq('list after remove', store.list().map((k) => k.name), ['Beta 2'])
}

// ── 8. markNeedsReimport / needsReimport ────────────────────────────────────
store.markNeedsReimport(kbB.id, 'because')
eq('needsReimport returns flagged kb', store.needsReimport().map((k) => k.id), [kbB.id])
eq('flag + reason land in index.json', store.get(kbB.id).needsReimportReason, 'because')

// ── 9. migration fixture (a): legacy index + originals -> rebuild ───────────
const rootRebuild = tmpRoot('mig-rebuild')
const kbidA = '11111111-2222-3333-4444-555555555555'
const fidA = 'aaaaaaaa-0000-0000-0000-000000000001'
mkdirSync(join(rootRebuild, 'knowledge', 'originals', kbidA, fidA), { recursive: true })
writeFileSync(join(rootRebuild, 'knowledge', 'originals', kbidA, fidA, 'legacy.txt'), 'legacy body')
writeFileSync(join(rootRebuild, 'knowledge', 'index.json'), JSON.stringify({
  version: 1,
  kbs: [{ id: kbidA, name: 'Legacy', createdAt: '2026-01-01T00:00:00.000Z',
    files: [{ id: fidA, name: 'legacy.txt', ext: 'txt', size: 11, status: 'done', chunks: 1 }] }],
}, null, 2))
// legacy chroma dir must survive untouched
mkdirSync(join(rootRebuild, 'chroma'), { recursive: true })
writeFileSync(join(rootRebuild, 'chroma', 'chroma.sqlite3'), 'OLD-NOT-TOUCHED')

const storeR = await openStore({ dataRoot: rootRebuild })
eq('legacy index loads with flags absent', storeR.get(kbidA).needsReimport, undefined)
let rebuildCalls = 0
const migrateA = await storeR.migrate({
  rebuild: async (kb, { files }) => {
    rebuildCalls++
    eq('rebuild hook gets only files with originals', files.map((f) => f.fileId), [fidA])
    storeR.writeChunks({ kbId: kb.id, fileId: fidA, source: 'legacy.txt', texts: ['rebuilt text'], vectors: [[1, 0]], dim: 2, model: 'm', dtype: 'int8' })
  },
})
eq('migrate(a) rebuilt one kb', migrateA.rebuilt.map((k) => k.id), [kbidA])
eq('migrate(a) no needsReimport', migrateA.needsReimport, [])
eq('rebuild hook ran once', rebuildCalls, 1)
eq('migrate(a) marker complete', JSON.parse(readFileSync(join(rootRebuild, 'knowledge', 'state', 'migration.json'), 'utf-8')).complete, true)
eq('migrate(a) wrote embed_space', readFileSync(join(rootRebuild, 'knowledge', 'embed_space'), 'utf-8'), EMBED_SPACE)
eq('migrate(a) search works', storeR.search({ kbIds: [kbidA], queryVectors: [[1, 0]], limit: 5 }).map((h) => h.chunk), ['rebuilt text'])
eq('migrate(a) chroma untouched', readFileSync(join(rootRebuild, 'chroma', 'chroma.sqlite3'), 'utf-8'), 'OLD-NOT-TOUCHED')

// re-run = no-op (marker)
const migrateA2 = await storeR.migrate({ rebuild: async () => { rebuildCalls++ } })
eq('migrate(a) second run is a no-op', [migrateA2.rebuilt, migrateA2.pending], [[], []])
eq('migrate(a) hook not called again', rebuildCalls, 1)

// ── 10. migration fixture (b): legacy index, no originals -> needsReimport ──
const rootOld = tmpRoot('mig-old')
const kbidB = 'bbbbbbbb-2222-3333-4444-555555555555'
const fidB = 'bbbbbbbb-0000-0000-0000-000000000002'
mkdirSync(join(rootOld, 'knowledge'), { recursive: true })
writeFileSync(join(rootOld, 'knowledge', 'index.json'), JSON.stringify({
  version: 1,
  kbs: [{ id: kbidB, name: 'Old', createdAt: '2026-01-01T00:00:00.000Z',
    files: [{ id: fidB, name: 'gone.txt', ext: 'txt', size: 9, status: 'done', chunks: 5 }] }],
}, null, 2))

const storeO = await openStore({ dataRoot: rootOld })
const migrateB = await storeO.migrate({ rebuild: async () => { throw new Error('must not run without originals') } })
eq('migrate(b) no rebuild', migrateB.rebuilt, [])
eq('migrate(b) flagged needsReimport', migrateB.needsReimport.map((k) => k.id), [kbidB])
eq('migrate(b) flag written to index.json', storeO.get(kbidB).needsReimport, true)
check('migrate(b) reason mentions missing originals', /缺少原始文件/.test(storeO.get(kbidB).needsReimportReason), storeO.get(kbidB).needsReimportReason)
eq('migrate(b) search EXCLUDES flagged kb', storeO.search({ kbIds: [kbidB], queryVectors: [[1, 0]], limit: 5 }), [])
eq('migrate(b) needsReimport() lists it', storeO.needsReimport().map((k) => k.id), [kbidB])
{
  const marker = JSON.parse(readFileSync(join(rootOld, 'knowledge', 'state', 'migration.json'), 'utf-8'))
  eq('migrate(b) ledger status', marker.kbs[kbidB].status, 'needsReimport')
  eq('migrate(b) ledger missingFiles', marker.kbs[kbidB].missingFiles, [fidB])
  eq('migrate(b) complete true (all terminal)', marker.complete, true)
}
const migrateB2 = await storeO.migrate({ rebuild: async () => { throw new Error('no') } })
eq('migrate(b) second run still reports needsReimport', migrateB2.needsReimport.map((k) => k.id), [kbidB])

// ── 11. lifecycle idempotency ───────────────────────────────────────────────
store.flush()
store.flush()
store.close()
store.close()
check('flush()/close() are safe to call twice', true)

cleanup()
console.log(`\nstore.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed ? 1 : 0)
