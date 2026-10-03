#!/usr/bin/env node
// kb-node/embed/embed.selfcheck.mjs — L1 gate for the local ONNX embedder.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/embed/embed.selfcheck.mjs
//
// Plain node, no framework, paths from import.meta.url. Needs the staged
// vendor/ payload (both models) on this linux-x64 box. Exercises:
//   · gemma dim 768 / qwen3 dim 1024, unit norm, exact determinism
//   · gemma right-pad is batch-shape invariant; profile padSide is right
//     (Phase 0: left padding is unusable — NaN rows, and a left Run after any
//      earlier Run on the same session segfaults the process)
//   · qwen queryPrefix changes the query vector; docSuffix is null
//   · merge ceiling (opts + env, 1 disables merging), queries-first, no mixed batch
//   · >=25 sequential gemma Runs with varying shapes (crash regression)
//   · exactly one Run in flight at a time, even with the merge disabled

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createEmbedder, _internals } from './index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = dirname(dirname(HERE))
const GEMMA_DIR = join(PACK, 'vendor', 'embeddinggemma-300m')
const QWEN_DIR = join(PACK, 'vendor', 'qwen3-embedding-0.6b')

const require = createRequire(import.meta.url)
const vendor = require('../vendor.cjs')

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

// ── instrument Run overlap (prototype patch reaches every session) ──────────
const ort = vendor.loadOrt()
const proto = ort.InferenceSession.prototype
const origRun = proto.run
let inFlight = 0
let maxInFlight = 0
let totalRuns = 0
proto.run = async function (...args) {
  inFlight++
  totalRuns++
  if (inFlight > maxInFlight) maxInFlight = inFlight
  try {
    return await origRun.apply(this, args)
  } finally {
    inFlight--
  }
}

const T = '发条知识库检索测试'
const SHORT = '短'
const LONG =
  '这是一个长得多的句子，用来把批次填充长度拉长，看看右填充会不会影响这一条向量。'
const EN = 'the quick brown fox jumps over the lazy dog'

const dot = (a, b) => {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}
const norm = (v) => Math.sqrt(dot(v, v))
const bytesOf = (f32) => Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
const sameBytes = (a, b) => Buffer.compare(bytesOf(a), bytesOf(b)) === 0

async function main() {
  // ── pure helpers ──────────────────────────────────────────────────────────
  const R = _internals.resolveBatchLimit
  check('batch limit default 16', R(undefined) === 16, R(undefined))
  check('batch limit from opts', R(4) === 4)
  check('batch limit clamps low', R(0) === 1 && R(-5) === 1)
  check('batch limit clamps high', R(99) === 16)
  check('batch limit ignores garbage', R('nope') === 16)
  {
    process.env.FATIAO_KB_EMBED_CONCURRENCY = '7'
    check('batch limit from env', R(undefined) === 7)
    check('opts wins over env', R(3) === 3)
    delete process.env.FATIAO_KB_EMBED_CONCURRENCY
  }
  {
    const picked = _internals.pickBatch(
      [
        { texts: ['d0'], priority: 1, seq: 1 },
        { texts: ['q0'], priority: 0, seq: 2 },
        { texts: ['d1'], priority: 1, seq: 0 },
      ],
      16,
    )
    check('queries served before docs', picked.chosen.length === 1 && picked.chosen[0].priority === 0)
    check('pickBatch never mixes classes', picked.chosen.every((r) => r.priority === 0))
    const docs = _internals.pickBatch(
      [
        { texts: ['a', 'b'], priority: 1, seq: 5 },
        { texts: ['c', 'd'], priority: 1, seq: 3 },
        { texts: ['e', 'f'], priority: 1, seq: 4 },
      ],
      4,
    )
    check('pickBatch FIFO within class', docs.chosen.length === 2 && docs.chosen[0].seq === 3 && docs.chosen[1].seq === 4)
    check('pickBatch ceiling blocks overflow', docs.chosen.reduce((n, r) => n + r.texts.length, 0) === 4)
  }
  {
    const v = _internals.normalizeInPlace(new Float32Array([3, 4]))
    check('normalizeInPlace unit', Math.abs(norm(v) - 1) < 1e-6)
    const z = _internals.normalizeInPlace(new Float32Array([0, 0]))
    check('normalizeInPlace leaves zero vector', z[0] === 0 && z[1] === 0)
  }
  {
    // <modelDir>/profile.json wins over the bundled profiles/ fallback.
    const tmp = mkdtempSync(join(tmpdir(), 'fatiao-l1-profile-'))
    try {
      writeFileSync(join(tmp, 'profile.json'), JSON.stringify({ id: 'from-model-dir', marker: 42 }))
      check('modelDir profile.json wins', _internals.resolveProfile(tmp).marker === 42)
      check('bundled profile fallback by dir name', _internals.resolveProfile(GEMMA_DIR).id === 'embeddinggemma-300m')
      let err = null
      try {
        _internals.resolveProfile(join(tmp, 'does-not-exist'), 'no-such-profile-xyz')
      } catch (e) {
        err = e
      }
      check('unknown profile throws E_KB_EMBED_NOT_READY', err && err.code === 'E_KB_EMBED_NOT_READY')
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }

  // ── gemma ─────────────────────────────────────────────────────────────────
  const gemma = await createEmbedder({ modelDir: GEMMA_DIR, threads: 2 })
  check('gemma profile id', gemma.profile.id === 'embeddinggemma-300m')
  check('gemma dim is 768', gemma.dim === 768, gemma.dim)
  check('gemma padSide is right (left pad is unusable)', gemma.profile.padSide === 'right')
  check('gemma queryPrefix is null', gemma.profile.queryPrefix === null)
  check(
    'stats keys are frozen',
    JSON.stringify(Object.keys(gemma.stats()).sort()) ===
      JSON.stringify(['batchLimit', 'batches', 'dtype', 'encodes', 'loadMs', 'maxBatch', 'model', 'runtime']),
    JSON.stringify(Object.keys(gemma.stats())),
  )
  check('stats runtime is node', gemma.stats().runtime === 'node' && gemma.stats().dtype === 'int8')

  check('empty input returns [] without a Run', (await gemma.embedDocs([])).length === 0 && (await gemma.embedQuery([])).length === 0)

  const gAlone = (await gemma.embedDocs([T]))[0]
  check('gemma row dim 768', gAlone.length === 768, gAlone.length)
  check('gemma unit norm', Math.abs(norm(gAlone) - 1) < 1e-4, norm(gAlone))

  const gLong = (await gemma.embedDocs([T, LONG]))[0]
  const gShort = (await gemma.embedDocs([T, SHORT]))[0]
  check('gemma right-pad invariant (long batch)', Math.abs(dot(gAlone, gLong) - 1) < 1e-4, dot(gAlone, gLong))
  check('gemma right-pad invariant (short batch)', Math.abs(dot(gAlone, gShort) - 1) < 1e-4, dot(gAlone, gShort))

  const gAgain = (await gemma.embedDocs([T]))[0]
  check('gemma determinism (identical bytes)', sameBytes(gAlone, gAgain))
  const gQuery = (await gemma.embedQuery([T]))[0]
  check('gemma without queryPrefix: query == doc bytes', sameBytes(gQuery, gAlone))

  // 25 sequential Runs with varying batch shapes (left-pad crash regression).
  let seqOk = true
  let seqDetail = ''
  for (let i = 0; i < 25; i++) {
    const texts = i % 3 === 0 ? [T + i] : i % 3 === 1 ? [T, SHORT + i] : [T, LONG, `${EN} ${i}`]
    const rows = await gemma.embedDocs(texts)
    if (rows.length !== texts.length || Math.abs(norm(rows[0]) - 1) > 1e-4) {
      seqOk = false
      seqDetail = `i=${i} rows=${rows.length}`
      break
    }
  }
  check('25 sequential gemma Runs, varying shapes, no crash', seqOk, seqDetail)
  const gAfter = (await gemma.embedDocs([T]))[0]
  check('gemma still deterministic after 25 Runs', sameBytes(gAfter, gAlone))

  // ── batch merging ─────────────────────────────────────────────────────────
  const merged = await createEmbedder({ modelDir: GEMMA_DIR, threads: 2, concurrency: 4 })
  check('merged batchLimit from opts', merged.stats().batchLimit === 4)
  const before = merged.stats()
  await Promise.all(Array.from({ length: 20 }, (_, i) => merged.embedDocs([`并发文档 ${i}`])))
  const after = merged.stats()
  check('merge coalesces 20 concurrent calls into <=5 Runs', after.batches - before.batches <= 5, after.batches - before.batches)
  check('merge honours the row ceiling', after.maxBatch <= 4, after.maxBatch)
  await merged.dispose()

  const unmerged = await createEmbedder({ modelDir: GEMMA_DIR, threads: 2, concurrency: 1 })
  check('concurrency 1 disables merging', unmerged.stats().batchLimit === 1)
  const ub = unmerged.stats()
  await Promise.all(Array.from({ length: 12 }, (_, i) => unmerged.embedDocs([`串行文档 ${i}`])))
  const ua = unmerged.stats()
  check('merge-disabled runs one row per Run', ua.batches - ub.batches === 12 && ua.maxBatch === 1, `${ua.batches - ub.batches}/${ua.maxBatch}`)
  await unmerged.dispose()

  // ── qwen3 ─────────────────────────────────────────────────────────────────
  const qwen = await createEmbedder({ modelDir: QWEN_DIR, threads: 2 })
  check('qwen profile id', qwen.profile.id === 'qwen3-embedding-0.6b')
  check('qwen dim is 1024', qwen.dim === 1024, qwen.dim)
  check('qwen padSide is left', qwen.profile.padSide === 'left')
  check('qwen kvPast is declared', !!qwen.profile.kvPast && qwen.profile.kvPast.tensorType === 'float32')

  const qDoc = (await qwen.embedDocs([T]))[0]
  check('qwen row dim 1024', qDoc.length === 1024, qDoc.length)
  check('qwen unit norm', Math.abs(norm(qDoc) - 1) < 1e-4, norm(qDoc))
  const qQuery = (await qwen.embedQuery([T]))[0]
  check('qwen queryPrefix changes the vector', !sameBytes(qQuery, qDoc) && dot(qQuery, qDoc) < 0.999, dot(qQuery, qDoc))
  check('qwen docSuffix is null (docs unmodified)', qwen.profile.docSuffix === null)
  const qDoc2 = (await qwen.embedDocs([T]))[0]
  check('qwen determinism (identical bytes)', sameBytes(qDoc, qDoc2))
  const qBatch = await qwen.embedQuery([T, '北京的天气怎么样', EN])
  check('qwen batch shape + unit norms', qBatch.length === 3 && qBatch.every((r) => r.length === 1024 && Math.abs(norm(r) - 1) < 1e-4))
  await qwen.dispose()

  // ── exactly one Run at a time, everywhere above ───────────────────────────
  check('exactly one Run in flight across all tests', maxInFlight === 1, `maxInFlight=${maxInFlight} totalRuns=${totalRuns}`)

  // ── dispose idempotence ───────────────────────────────────────────────────
  await gemma.dispose()
  await gemma.dispose()
  let disposedThrew = false
  try {
    await gemma.embedDocs([T])
  } catch (err) {
    disposedThrew = err && err.code === 'E_KB_EMBED_NOT_READY'
  }
  check('embed after dispose rejects with E_KB_EMBED_NOT_READY', disposedThrew)
}

try {
  await main()
} catch (err) {
  failed++
  console.error('FAIL: uncaught', err && err.stack ? err.stack : err)
}

console.log(`\nembed.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed === 0 ? 0 : 1)
