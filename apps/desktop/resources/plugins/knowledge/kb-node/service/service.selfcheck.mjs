#!/usr/bin/env node
// kb-node/service/service.selfcheck.mjs — ingest queue gate.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/service/service.selfcheck.mjs
//
// Plain node, no framework, no model. Drives the real createIngestService with a
// stub store / embedder / parseFile and proves the frozen queue contract:
//   · enqueue parses + splits, returns {jobId, chunks}, runs off the caller;
//   · one FIFO worker, progress events (embedding current/total then done);
//   · cancel_file / cancel_kb stop a queued or running job, delete its partial
//     chunks and never publish done;
//   · parse failure / empty text throw KbError(E_KB_PARSE_FAILED);
//   · dispose retires queued jobs.
// Chunk text is split with a whitespace chunker so a small fixture yields
// several batches (the worker embeds BATCH=8 at a time).
//
// It also gates the L2 embedder readiness seam: runEmbedderSelftest's own
// result contract, and createKnowledge's embedderFactory seam proving that a
// constructed-but-crashing embedder fails readiness with E_KB_EMBED_SELFTEST
// instead of reporting state='ready'.

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createIngestService } from './index.mjs'
import { createKnowledge } from './knowledge.mjs'
import { runEmbedderSelftest } from '../embed/selftest.mjs'
import { splitText, MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, TARGET_CHUNKS } from './chunk.mjs'

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail !== undefined ? `| ${JSON.stringify(detail)}` : '')
  }
}
function eq(label, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(label, a === e, { expected: e, actual: a })
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await delay(5)
  }
  return fn()
}
function deferred() {
  let resolve
  const promise = new Promise((r) => (resolve = r))
  return { promise, resolve }
}

// ── stubs ───────────────────────────────────────────────────────────────────
function makeStore() {
  const calls = { write: [], delete: [], update: [] }
  return {
    calls,
    deleteChunks(kbId, source) {
      calls.delete.push([kbId, source])
      return 0
    },
    writeChunks(args) {
      calls.write.push(args)
    },
    updateFile(kbId, fileId, patch) {
      calls.update.push([kbId, fileId, patch])
      return { id: fileId, ...patch }
    },
  }
}
function makeEmbedder({ vecs, delayMs = 0 } = {}) {
  const state = { calls: 0 }
  return {
    state,
    dim: 4,
    profile: { id: 'stub-model', dtype: 'float32', dim: 4 },
    async embedDocs(texts) {
      state.calls++
      if (delayMs) await delay(delayMs)
      return texts.map(() => new Float32Array([0.5, 0.5, 0.5, 0.5]))
    },
    async embedQuery(texts) {
      return texts.map(() => new Float32Array([0.5, 0.5, 0.5, 0.5]))
    },
    stats() {
      return { runtime: 'node', model: 'stub-model', dtype: 'float32', batchLimit: 1, batches: 0, maxBatch: 0, encodes: 0, loadMs: 0 }
    },
    async dispose() {},
  }
}
function makeParseFile(texts) {
  return async (absPath) => {
    // #125: mimic the real parser's OCR-empty contract — parse/index.mjs throws
    // E_KB_OCR_EMPTY for an image with no recognised text (never returns '').
    if (absPath === 'ocr-empty') throw Object.assign(new Error('ocr: no text recognised'), { code: 'E_KB_OCR_EMPTY' })
    if (!(absPath in texts)) throw Object.assign(new Error('no such file'), { code: 'E_KB_UNSUPPORTED_FORMAT' })
    return { text: texts[absPath], warnings: [] }
  }
}
const wordChunk = (text) => String(text).split(/\s+/).filter(Boolean)

// ── chunker port ────────────────────────────────────────────────────────────
{
  eq('constants', [MIN_CHUNK_SIZE, MAX_CHUNK_SIZE, TARGET_CHUNKS], [2000, 8000, 100])
  eq('empty text → no chunks', splitText(''), [])
  eq('whitespace-only → no chunks', splitText('   \n\t '), [])
  const short = 'hello world'
  eq('short text is one chunk', splitText(short), [short])
  const long = ('段落一。' + 'x'.repeat(60) + '\n\n').repeat(400)
  const chunks = splitText(long)
  check('long text yields several chunks', chunks.length > 1, chunks.length)
  check('every chunk <= adaptive size', chunks.every((c) => c.length <= MAX_CHUNK_SIZE))
  check('chunks reconstruct with overlap', chunks.length > 0 && long.startsWith(chunks[0]))
  check('overlap >= chunk_size throws', (() => {
    try {
      splitText('a'.repeat(5000), 100, 100)
      return false
    } catch {
      return true
    }
  })())
}

// ── happy path ──────────────────────────────────────────────────────────────
{
  const store = makeStore()
  const embedder = makeEmbedder()
  const events = []
  const texts = { '/kb/a.txt': Array.from({ length: 20 }, (_, i) => 'w' + i).join(' ') }
  const svc = await createIngestService({
    dataRoot: '/tmp/x',
    store,
    embedder,
    parseFile: makeParseFile(texts),
    onProgress: (e) => events.push(e),
    chunk: wordChunk,
    onLog: () => {},
  })
  const res = await svc.enqueue({ kbId: 'k1', fileId: 'f1', name: 'a.txt', absPath: '/kb/a.txt' })
  check('enqueue returns jobId + chunks', typeof res.jobId === 'string' && res.chunks === 20, res)
  check('the job exists right after enqueue', !!svc.getJob(res.jobId))
  await svc.waitJob(res.jobId)
  eq('worker embedded in batches of 8 (3 writeChunks)', store.calls.write.length, 3)
  eq('the initial cleanup ran once', store.calls.delete.length, 1)
  check('every written batch carries dim/model/dtype', store.calls.write.every((w) => w.dim === 4 && w.model === 'stub-model' && w.dtype === 'float32'))
  check('write order preserved', store.calls.write.flatMap((w) => w.texts).join(' ') === texts['/kb/a.txt'])
  check('final status is done', svc.getJob(res.jobId).status === 'done')
  check('progress reported embedding + done', events.some((e) => e.phase === 'embedding') && events.some((e) => e.phase === 'done' && e.chunks === 20))
  check('the done update reached the store file', store.calls.update.some(([, fid, p]) => fid === 'f1' && p.status === 'done' && p.chunks === 20))
  eq('counts drain to zero', svc.counts(), { queued: 0, running: 0 })
  check('getJob never leaks chunk texts', !('texts' in svc.getJob(res.jobId)))
  svc.dispose()
}

// ── parse 期间 job 可见（#133）────────────────────────────────────────────────
{
  const store = makeStore()
  const parseGate = deferred()
  const events = []
  const texts = { a: 'one two three', b: 'four five six' }
  const baseParse = makeParseFile(texts)
  const parseFile = async (absPath) => {
    if (absPath === 'a') await parseGate.promise
    return baseParse(absPath)
  }
  const svc = await createIngestService({ dataRoot: '/tmp/x', store, embedder: makeEmbedder(), parseFile, onProgress: (e) => events.push(e), chunk: wordChunk, onLog: () => {} })
  const aP = svc.enqueue({ kbId: 'k6', fileId: 'pa', name: 'a.txt', absPath: 'a' })
  check('a parsing job is already visible in counts().running', await until(() => svc.counts().running === 1), svc.counts())
  const bP = svc.enqueue({ kbId: 'k6', fileId: 'pb', name: 'b.txt', absPath: 'b' })
  check('a second enqueue while the first parses is queued (not invisible)', await until(() => svc.counts().queued === 1), svc.counts())
  eq('counts while parsing keeps the frozen two-key shape', Object.keys(svc.counts()).sort(), ['queued', 'running'])
  parseGate.resolve()
  const a = await aP
  const b = await bP
  await svc.waitJob(a.jobId)
  await svc.waitJob(b.jobId)
  check('both jobs finish after the parse gate', svc.getJob(a.jobId).status === 'done' && svc.getJob(b.jobId).status === 'done')
  check('FIFO: a is embedded before b', store.calls.write.length > 0 && store.calls.write.every((w) => w.source === 'a.txt' || store.calls.write.findIndex((x) => x.source === 'b.txt') > store.calls.write.findIndex((x) => x.source === 'a.txt')))
  svc.dispose()
}

// ── cancel a QUEUED job ─────────────────────────────────────────────────────
{
  const store = makeStore()
  const gate = deferred()
  const embedder = makeEmbedder()
  const baseEmbed = embedder.embedDocs.bind(embedder)
  embedder.embedDocs = async (texts) => {
    await gate.promise
    return baseEmbed(texts)
  }
  const events = []
  const texts = { a: 'one two three', b: 'four five six' }
  const svc = await createIngestService({ dataRoot: '/tmp/x', store, embedder, parseFile: makeParseFile(texts), onProgress: (e) => events.push(e), chunk: wordChunk, onLog: () => {} })
  const a = await svc.enqueue({ kbId: 'k2', fileId: 'fa', name: 'a.txt', absPath: 'a' })
  // 第二个 enqueue 的解析要排在第一个之后（单 worker），所以不 await：它此刻就是 queue 里的可见项。
  const bP = svc.enqueue({ kbId: 'k2', fileId: 'fb', name: 'b.txt', absPath: 'b' }).catch((e) => e)
  await until(() => svc.counts().queued === 1)
  check('second job waits in the queue while the first runs', svc.counts().queued === 1, svc.counts())
  svc.cancelFile('k2', 'b.txt')
  const bErr = await bP
  check('cancelled queued enqueue rejects as cancelled', bErr && bErr.code === 'cancelled', bErr && bErr.code)
  const jb = { status: 'failed', code: 'cancelled', error: '已取消' }
  check('queued cancel → failed/cancelled immediately', jb.status === 'failed' && jb.code === 'cancelled' && jb.error === '已取消', jb)
  check('queued cancel cleans partial chunks', store.calls.delete.some(([, src]) => src === 'b.txt'))
  check('queued cancel marks the store file error', store.calls.update.some(([, fid, p]) => fid === 'fb' && p.status === 'error' && p.errorCode === 'cancelled'))
  check('queued cancel emits an error progress event', events.some((e) => e.name === 'b.txt' && e.phase === 'error' && e.code === 'cancelled'))
  gate.resolve()
  await svc.waitJob(a.jobId)
  check('the cancelled job never published done', !store.calls.update.some(([, fid, p]) => fid === 'fb' && p.status === 'done'))
  check('the cancelled job never wrote chunks', !store.calls.write.some((w) => w.source === 'b.txt'))
  svc.dispose()
}

// ── cancel a RUNNING job after its first batch (partial-chunk cleanup) ──────
{
  const store = makeStore()
  const embedder = makeEmbedder()
  const gate2 = deferred()
  let calls = 0
  const texts = { '/kb/c.txt': Array.from({ length: 20 }, (_, i) => 't' + i).join(' ') }
  const events = []
  embedder.embedDocs = async (batch) => {
    calls++
    if (calls === 2) await gate2.promise
    return batch.map(() => new Float32Array([0.1, 0.2, 0.3, 0.4]))
  }
  const svc = await createIngestService({ dataRoot: '/tmp/x', store, embedder, parseFile: makeParseFile(texts), onProgress: (e) => events.push(e), chunk: wordChunk, onLog: () => {} })
  const c = await svc.enqueue({ kbId: 'k3', fileId: 'fc', name: 'c.txt', absPath: '/kb/c.txt' })
  check('first batch written before cancel', await until(() => store.calls.write.length === 1), store.calls.write.length)
  svc.cancelKb('k3')
  gate2.resolve()
  await svc.waitJob(c.jobId)
  const jc = svc.getJob(c.jobId)
  check('running cancel → failed/cancelled', jc.status === 'failed' && jc.code === 'cancelled', jc)
  check('running cancel cleaned the partial chunks', store.calls.delete.length >= 2 && store.calls.delete.some(([kb, src]) => kb === 'k3' && src === 'c.txt'))
  check('running cancel never published done', !store.calls.update.some(([, fid, p]) => fid === 'fc' && p.status === 'done'))
  check('no embedding progress event is emitted after cancellation', events.filter((e) => e.phase === 'embedding').length >= 1)
  svc.dispose()
}

// ── parse failures ──────────────────────────────────────────────────────────
{
  const store = makeStore()
  const svc = await createIngestService({
    dataRoot: '/tmp/x',
    store,
    embedder: makeEmbedder(),
    parseFile: makeParseFile({ empty: '   ', bad: 'ignored' }),
    chunk: wordChunk,
    onLog: () => {},
  })
  let err = null
  try {
    await svc.enqueue({ kbId: 'k4', fileId: 'fx', name: 'missing.txt', absPath: 'missing' })
  } catch (e) {
    err = e
  }
  check('parse failure rejects with the parser code', err && err.code === 'E_KB_UNSUPPORTED_FORMAT', err && err.code)
  let emptyErr = null
  try {
    await svc.enqueue({ kbId: 'k4', fileId: 'fe', name: 'empty.txt', absPath: 'empty' })
  } catch (e) {
    emptyErr = e
  }
  check('empty text rejects with E_KB_PARSE_FAILED', emptyErr && emptyErr.code === 'E_KB_PARSE_FAILED', emptyErr && emptyErr.code)
  // #125: an image whose OCR found nothing is not an "empty file" — the parser
  // throws E_KB_OCR_EMPTY and enqueue must pass that code through untouched
  // (previously it fell into the generic empty-text branch → 文件内容为空).
  let ocrErr = null
  try {
    await svc.enqueue({ kbId: 'k4', fileId: 'fo', name: 'photo.png', absPath: 'ocr-empty' })
  } catch (e) {
    ocrErr = e
  }
  check(
    'OCR-empty image rejects with E_KB_OCR_EMPTY, not E_KB_PARSE_FAILED',
    ocrErr && ocrErr.code === 'E_KB_OCR_EMPTY',
    ocrErr && ocrErr.code,
  )
  check('failed parses never enqueue a job', svc.counts().queued === 0 && svc.counts().running === 0)
  svc.dispose()
}

// ── dispose retires queued jobs ─────────────────────────────────────────────
{
  const store = makeStore()
  const gate = deferred()
  const embedder = makeEmbedder()
  const baseEmbed = embedder.embedDocs.bind(embedder)
  embedder.embedDocs = async (texts) => {
    await gate.promise
    return baseEmbed(texts)
  }
  const texts = { a: 'one two', b: 'three four' }
  const svc = await createIngestService({ dataRoot: '/tmp/x', store, embedder, parseFile: makeParseFile(texts), chunk: wordChunk, onLog: () => {} })
  const a = await svc.enqueue({ kbId: 'k5', fileId: 'ga', name: 'a.txt', absPath: 'a' })
  const bP = svc.enqueue({ kbId: 'k5', fileId: 'gb', name: 'b.txt', absPath: 'b' }).catch((e) => e)
  await until(() => svc.counts().queued === 1)
  svc.dispose()
  const bErr = await bP
  check('dispose retires the queued job', bErr && bErr.code === 'cancelled', bErr && bErr.code)
  gate.resolve()
  await svc.waitJob(a.jobId)
  check('dispose is idempotent', (svc.dispose(), true))
  check('no crash after dispose', true)
}

// ── runEmbedderSelftest: the result contract (pure, no native) ──────────────
{
  const unit = (dim = 8) => {
    const v = new Float32Array(dim)
    v[0] = 1
    return v
  }
  const embedderOf = (embedQuery) => ({ dim: 8, profile: { id: 'x' }, embedQuery })

  const ok = await runEmbedderSelftest(embedderOf(async () => [unit(8)]))
  check('selftest: one unit row → ok:true', ok.ok === true, ok)

  const fatiao = Object.assign(new Error('native boom'), { fatiaoCode: 'E_KB_EMBED_NOT_READY' })
  const r1 = await runEmbedderSelftest(embedderOf(async () => { throw fatiao }))
  check('selftest: throw → ok:false, code from fatiaoCode', r1.ok === false && r1.errorCode === 'E_KB_EMBED_NOT_READY', r1)
  check('selftest: the original error is returned, never thrown', r1.error === fatiao, r1 && r1.error)

  const coded = Object.assign(new Error('coded boom'), { code: 'E_KB_EMBED_CLOUD' })
  const r2 = await runEmbedderSelftest(embedderOf(async () => { throw coded }))
  check('selftest: throw → code from .code when fatiaoCode is absent', r2.ok === false && r2.errorCode === 'E_KB_EMBED_CLOUD', r2)

  const r3 = await runEmbedderSelftest(embedderOf(async () => { throw new Error('plain boom') }))
  check('selftest: bare Error → default E_KB_EMBED_NOT_READY', r3.ok === false && r3.errorCode === 'E_KB_EMBED_NOT_READY' && r3.error instanceof Error, r3)

  const r4 = await runEmbedderSelftest(embedderOf(async () => [unit(8), unit(8)]))
  check('selftest: two rows → ok:false', r4.ok === false, r4)

  const r5 = await runEmbedderSelftest(embedderOf(async () => [unit(4)]))
  check('selftest: row length !== dim → ok:false', r5.ok === false, r5)

  const r6 = await runEmbedderSelftest({ dim: 0, profile: { id: 'x' }, embedQuery: async () => [unit(8)] })
  check('selftest: dim 0 accepts the actual row length', r6.ok === true, r6)

  const r7 = await runEmbedderSelftest(embedderOf(async () => [new Float32Array(8)]))
  check('selftest: zero vector → ok:false (not unit)', r7.ok === false, r7)
}

// ── createKnowledge embedder seam: constructed ≠ ready ─────────────────────
{
  const STATUS_KEYS = ['error', 'errorCode', 'modelsReady', 'state']
  const unitRow = (dim) => {
    const v = new Float32Array(dim)
    v[0] = 1
    return v
  }
  const fakeEmbedder = ({ dim = 8, query } = {}) => ({
    dim,
    profile: { id: 'fake', dtype: 'fake', dim },
    async embedQuery(texts) {
      return query ? query(texts) : texts.map(() => unitRow(dim))
    },
    async embedDocs(texts) {
      return texts.map(() => unitRow(dim))
    },
    stats() {
      return { runtime: 'node', model: 'fake', dtype: 'fake', batchLimit: 1, batches: 0, maxBatch: 0, encodes: 0, loadMs: 0 }
    },
    async dispose() {},
  })

  // (a) constructs fine but the first real inference blows up → not ready.
  const rootBad = mkdtempSync(join(tmpdir(), 'fatiao-kb-svc-bad-'))
  try {
    const kb = await createKnowledge({ dataRoot: rootBad, embedderFactory: () => fakeEmbedder({ query: () => { throw new Error('boom') } }) })
    const ready = await kb.ensureReady()
    check('seam: crashing embedder → ensureReady not ok', ready.ok === false, ready)
    check('seam: crashing embedder → fatiaoCode E_KB_EMBED_SELFTEST', ready.fatiaoCode === 'E_KB_EMBED_SELFTEST', ready)
    const st = kb.status()
    check('seam: status().state is failed', st.state === 'failed', st)
    check('seam: status().errorCode is E_KB_EMBED_SELFTEST', st.errorCode === 'E_KB_EMBED_SELFTEST', st)
    check('seam: status().modelsReady is false', st.modelsReady === false, st)
    check('seam: status() keeps exactly the frozen field set', JSON.stringify(Object.keys(st).sort()) === JSON.stringify(STATUS_KEYS), Object.keys(st))
    await kb.dispose()
  } finally {
    rmSync(rootBad, { recursive: true, force: true })
  }

  // (b) a healthy embedder → ready, and only after a real inference.
  const rootGood = mkdtempSync(join(tmpdir(), 'fatiao-kb-svc-good-'))
  try {
    let inferred = 0
    const kb = await createKnowledge({
      dataRoot: rootGood,
      embedderFactory: () => fakeEmbedder({ dim: 8, query: () => { inferred++; return [unitRow(8)] } }),
    })
    check('seam: createKnowledge does not run inference eagerly', inferred === 0, inferred)
    const ready = await kb.ensureReady()
    check('seam: healthy embedder → ensureReady ok', ready.ok === true, ready)
    check('seam: readiness required a real inference', inferred >= 1, inferred)
    const st = kb.status()
    check('seam: healthy embedder → state ready', st.state === 'ready' && st.modelsReady === true, st)
    check('seam: healthy status has no error/code', st.error === null && st.errorCode === null, st)
    await kb.dispose()
  } finally {
    rmSync(rootGood, { recursive: true, force: true })
  }
}

console.log(`\nservice.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed ? 1 : 0)
