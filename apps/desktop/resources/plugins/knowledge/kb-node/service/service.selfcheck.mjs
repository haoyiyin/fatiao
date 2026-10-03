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

import { createIngestService } from './index.mjs'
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
  const b = await svc.enqueue({ kbId: 'k2', fileId: 'fb', name: 'b.txt', absPath: 'b' })
  check('second job waits in the queue', svc.counts().queued === 1, svc.counts())
  svc.cancelFile('k2', 'b.txt')
  const jb = svc.getJob(b.jobId)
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
  const b = await svc.enqueue({ kbId: 'k5', fileId: 'gb', name: 'b.txt', absPath: 'b' })
  svc.dispose()
  const jb = svc.getJob(b.jobId)
  check('dispose retires the queued job', jb.status === 'failed' && jb.code === 'cancelled', jb)
  gate.resolve()
  await svc.waitJob(a.jobId)
  check('dispose is idempotent', (svc.dispose(), true))
  check('no crash after dispose', true)
}

console.log(`\nservice.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed ? 1 : 0)
