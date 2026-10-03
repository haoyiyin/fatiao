#!/usr/bin/env node
// kb-node/worker/worker.selfcheck.mjs — acceptance gate for the KB worker lane.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/worker/worker.selfcheck.mjs
//
// Plain node, no framework, no model. Proves:
//   1. a LARGE ingest runs in the child process and does NOT stall the parent's
//      event loop (a 1ms interval keeps ticking the whole time) — the child uses
//      FATIAO_KB_EMBED_STUB=1 but the REAL store + splitText + parseFile;
//   2. the full RPC surface: create/list/rename/addFile/ingest→progress→done/
//      files/ask hit/removeFile/getJob/counts/isIngested/nameMap/status/ensureReady;
//   3. killing the child rejects in-flight work with E_KB_WORKER_EXIT and the next
//      call restarts it exactly once; dispose() kills and clears the handle;
//   4. source guard: backend.js reaches the child (no createKnowledge in the
//      factory) and client.mjs owns spawn + ELECTRON_RUN_AS_NODE.

import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { openRemoteKnowledge, openClientCount } from './client.mjs'
import { WORKER_EXIT } from './protocol.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** worker/ → kb-node/ → <pack> */
const PACK_DIR = dirname(dirname(HERE))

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
const delay = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (fn()) return true
    await delay(10)
  }
  return fn()
}

/** A markdown file of ~`bytes` bytes with stable, searchable tokens. */
function writeMarkdown(file, bytes) {
  const lines = []
  let total = 0
  let i = 0
  while (total < bytes) {
    const line = `段落 ${i}：alpha beta gamma delta epsilon quantum banana 知识库 检索 worker ${i}\n`
    lines.push(line)
    total += Buffer.byteLength(line)
    i++
  }
  writeFileSync(file, lines.join(''), 'utf8')
  return statSync(file).size
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-worker-'))
const files = mkdtempSync(join(tmpdir(), 'fatiao-kb-worker-files-'))
process.env.FATIAO_KB_EMBED_STUB = '1'

let rt = null
try {
  // ── source guard: the parent reaches the child, not an in-process runtime ──
  const backendSrc = readFileSync(join(PACK_DIR, 'backend.js'), 'utf8')
  check('backend.js factory never calls createKnowledge(', !backendSrc.includes('createKnowledge('))
  check('backend.js routes through the worker client', backendSrc.includes('worker/client.mjs') && backendSrc.includes('openRemoteKnowledge'))
  check('backend.js still logs the embedConcurrency mapping', backendSrc.includes('FATIAO_KB_EMBED_CONCURRENCY: String(embedCfg.concurrency)'))
  const clientSrc = readFileSync(join(HERE, 'client.mjs'), 'utf8')
  check('client.mjs spawns the child', clientSrc.includes('spawn('))
  check('client.mjs sets ELECTRON_RUN_AS_NODE', clientSrc.includes('ELECTRON_RUN_AS_NODE'))

  const progress = []
  rt = await openRemoteKnowledge({
    packDir: PACK_DIR,
    dataRoot: root,
    config: { concurrency: 2 },
    onProgress: (e) => progress.push(e),
    onLog: () => {},
  })
  check('runtime is remote (has a live child pid)', rt.__remote === true && Number.isInteger(rt.__pid), { pid: rt.__pid })
  check('child pid differs from the parent', rt.__pid !== process.pid, { child: rt.__pid, parent: process.pid })

  // ── 1. the parent event loop keeps running during a large ingest ──────────
  const bigPath = join(files, 'big.md')
  const bigSize = writeMarkdown(bigPath, 4 * 1024 * 1024)
  const bigKb = await rt.create('Big KB')
  const bigFile = await rt.addFile(bigKb.id, { id: 'big1', name: 'big.md', ext: 'md', size: bigSize })
  check('addFile returns the registered file', bigFile && bigFile.id === 'big1')

  let ticks = 0
  const timer = setInterval(() => { ticks++ }, 1)
  const ticksBefore = ticks
  const job = await rt.ingest({ kbId: bigKb.id, fileId: 'big1', name: 'big.md', absPath: bigPath })
  check('ingest returns {jobId, chunks}', typeof job?.jobId === 'string' && job.chunks > 0, job)

  // The parent can answer another RPC while the child is embedding.
  const midCounts = await rt.counts()
  check('parent stays responsive during ingest (counts answers)', midCounts && typeof midCounts.running === 'number', midCounts)

  const done = await until(() => progress.some((p) => p.phase === 'done' && p.fileId === 'big1'))
  const ticksDuring = ticks - ticksBefore
  clearInterval(timer)
  check('the large ingest completes', done)
  check('the parent event loop kept ticking during the ingest', ticksDuring >= 20, { ticksDuring })
  const bigRow = (await rt.files(bigKb.id))[0]
  check('the file row is done after ingest', bigRow?.status === 'done', bigRow)

  // ── 2. RPC surface ────────────────────────────────────────────────────────
  const kb2 = await rt.create('RPC KB')
  check('create/list', (await rt.list()).map((k) => k.name).sort().join(',') === 'Big KB,RPC KB')
  const renamed = await rt.rename(kb2.id, 'RPC KB 2')
  check('rename', renamed && renamed.name === 'RPC KB 2')
  check('nameMap', (await rt.nameMap([kb2.id]))[kb2.id] === 'RPC KB 2')

  const smallPath = join(files, 'small.md')
  const smallSize = writeMarkdown(smallPath, 6 * 1024)
  const smallFile = await rt.addFile(kb2.id, { id: 's1', name: 'small.md', ext: 'md', size: smallSize })
  const smallJob = await rt.ingest({ kbId: kb2.id, fileId: smallFile.id, name: 'small.md', absPath: smallPath })
  const smallDone = await until(() => progress.some((p) => p.phase === 'done' && p.fileId === 's1'))
  check('small ingest completes', smallDone)
  check('isIngested', (await rt.isIngested(kb2.id)) === true)
  const got = await rt.getJob(smallJob.jobId)
  check('getJob reports done', got?.status === 'done', got)
  const ask = await rt.ask({ query: 'quantum banana', kbIds: [kb2.id] })
  check('ask hits a chunk with score < 1.2', ask?.ok === true && ask.items.length > 0 && ask.items[0].score < 1.2, ask)
  check('counts shape', (await rt.counts()).queued === 0)
  check('status/ensureReady', (await rt.status()).state === 'ready' && (await rt.ensureReady()).ok === true)
  check('stats uses the stub profile', (await rt.stats()).model === 'stub-local')
  check('needsReimport is empty', (await rt.needsReimport()).length === 0)
  const removed = await rt.removeFile(kb2.id, smallFile.id)
  check('removeFile', !!removed && (await rt.files(kb2.id)).length === 0)

  // ── 3. kill → E_KB_WORKER_EXIT → one auto restart; dispose clears ──────────
  const killPath = join(files, 'kill.md')
  writeMarkdown(killPath, 24 * 1024 * 1024)
  await rt.addFile(kb2.id, { id: 'kill1', name: 'kill.md', ext: 'md', size: statSync(killPath).size })
  const oldPid = rt.__pid
  const inflight = rt.ingest({ kbId: kb2.id, fileId: 'kill1', name: 'kill.md', absPath: killPath })
  // Kill while the request is provably in flight (the 24MB parse keeps the child
  // busy long enough for the pending map to show it).
  const sawPending = await until(() => rt.__pendingCount === 1, 3000)
  check('the ingest request is in flight before the kill', sawPending)
  rt.__kill()
  let exitCode = null
  try {
    await inflight
  } catch (err) {
    exitCode = err && err.code
  }
  check('killing the child rejects in-flight work with E_KB_WORKER_EXIT', exitCode === WORKER_EXIT, { exitCode })
  const after = await rt.list()
  check('the next call auto-restarts the child', Array.isArray(after) && after.length === 2)
  check('the restarted child is a new process', Number.isInteger(rt.__pid) && rt.__pid !== oldPid, { oldPid, newPid: rt.__pid })

  await rt.dispose()
  check('dispose kills and clears the handle', rt.__pid === null)
  check('dispose removes the client from the singleton map', openClientCount() === 0)
  let disposedErr = null
  try {
    await rt.list()
  } catch (err) {
    disposedErr = err && err.code
  }
  check('calls after dispose fail closed', disposedErr === WORKER_EXIT, { disposedErr })
  rt = null
} finally {
  if (rt) {
    try { await rt.dispose() } catch { /* best effort */ }
  }
  delete process.env.FATIAO_KB_EMBED_STUB
  rmSync(root, { recursive: true, force: true })
  rmSync(files, { recursive: true, force: true })
}

console.log(failed === 0 ? `worker: all passed (${passed})` : `worker: ${failed} failed, ${passed} passed`)
process.exit(failed === 0 ? 0 : 1)
