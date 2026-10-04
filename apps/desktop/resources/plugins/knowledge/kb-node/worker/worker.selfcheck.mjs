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
//      factory) and client.mjs owns spawn + ELECTRON_RUN_AS_NODE;
//   5. every exit path (dispose / stdin EOF / SIGTERM / SIGINT / fatal boot) exits
//      NATURALLY — the event loop drains (a beforeExit hook fires) instead of
//      process.exit(), which is the macOS SIGABRT teardown bug. A negative control
//      proves the discriminator can see the difference.

import { mkdtempSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn } from 'node:child_process'
import { openRemoteKnowledge, openClientCount } from './client.mjs'
import { WORKER_EXIT } from './protocol.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
/** worker/ → kb-node/ → <pack> */
const PACK_DIR = dirname(dirname(HERE))
/** The worker entry the exit-path probes drive directly. */
const MAIN = join(HERE, 'main.mjs')
/** Scratch dir holding the `--import` hook for the exit-path probes. */
const EXIT_PROBE_DIR = mkdtempSync(join(tmpdir(), 'fatiao-kb-worker-exit-'))

// The hook is the discriminator: `beforeExit` fires only when the event loop
// drains on its own. process.exit() tears the loop down and never emits it, so
// "beforeExit fired" proves the worker exited NATURALLY (the whole point of the
// macOS SIGABRT fix) instead of via the crash-triggering process.exit().
const BEFORE_EXIT_HOOK = join(EXIT_PROBE_DIR, 'beforeExit.hook.mjs')
writeFileSync(BEFORE_EXIT_HOOK, "process.on('beforeExit', () => { try { process.stderr.write('BEFOREEXIT') } catch {} })\n")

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

/**
 * Spawn `process.execPath` with a full argv, wait for its first line, fire
 * `trigger`, and report how the process ended. The `--import` hook records
 * whether the event loop drained naturally.
 * @returns {Promise<{code:(number|null), signal:(string|null), beforeExit:boolean, timeout:boolean, out:string}>}
 */
async function probeRaw(fullArgv, trigger, { waitReady = true, readyTimeoutMs = 8000, exitTimeoutMs = 8000 } = {}) {
  const child = spawn(process.execPath, fullArgv, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  let out = ''
  let err = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (c) => { out += String(c) })
  child.stderr.on('data', (c) => { err += String(c) })

  // Attach the exit listener BEFORE awaiting readiness: a fast path (e.g. the
  // fatal-boot exit) can exit while we are still waiting for the first line, and
  // a listener attached afterwards would miss the event entirely.
  const settled = new Promise((resolve) => {
    let done = false
    const killTimer = setTimeout(() => {
      if (done) return
      done = true
      // Our own hard stop for the PROBE only (not the worker): a natural exit that
      // never drains is exactly what this gate must catch, so fail it as a timeout.
      try { child.kill('SIGKILL') } catch { /* already gone */ }
      resolve({ code: child.exitCode, signal: child.signalCode, beforeExit: err.includes('BEFOREEXIT'), timeout: true, out })
    }, exitTimeoutMs)
    child.on('exit', (code, signal) => {
      if (done) return
      done = true
      clearTimeout(killTimer)
      resolve({ code, signal, beforeExit: err.includes('BEFOREEXIT'), timeout: false, out })
    })
  })

  // Wait for the worker's first protocol line before firing the trigger, so the
  // signal tests never race the boot.
  const ready = waitReady ? await until(() => out.includes('"ready"') || out.includes('"fatal"'), readyTimeoutMs) : true

  if (ready) await trigger(child)
  return settled
}

/**
 * Drive the worker entry (`main.mjs`) as `client.mjs` does.
 * @returns {Promise<{code:(number|null), signal:(string|null), beforeExit:boolean, timeout:boolean, out:string}>}
 */
async function probeExit(argv, trigger, opts) {
  return probeRaw(['--import', BEFORE_EXIT_HOOK, MAIN, ...argv], trigger, opts)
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
  check('client.mjs keeps the timeout SIGKILL escape hatch', clientSrc.includes("child.kill('SIGKILL')"))

  const mainSrc = readFileSync(MAIN, 'utf8')
  // Strip comments so the prose in shutdown() explaining WHY process.exit is
  // banned does not trip the guard.
  const mainCode = mainSrc.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1 ')
  check('main.mjs shutdown never calls process.exit(', !/process\.exit\s*\(/.test(mainCode))
  check('main.mjs shutdown sets process.exitCode + closes stdin',
    mainCode.includes('process.exitCode = code') && mainCode.includes('process.stdin.destroy()'))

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

  // ── 4. exit paths exit NATURALLY (never via process.exit) ─────────────────
  // Regression lock for the macOS SIGABRT: shutdown() must let the event loop
  // drain (→ ORT's env finalizer runs first) instead of process.exit(), which
  // runs C++ static destructors too early. `beforeExit` is the discriminator —
  // it fires ONLY on a natural drain, so a future process.exit() reintroduction
  // turns these red. NEGATIVE CONTROL below proves the probe can actually see it.
  const exitRoot = mkdtempSync(join(tmpdir(), 'fatiao-kb-worker-exitdata-'))
  const dirArg = ['--pack-dir', PACK_DIR, '--data-root', exitRoot]
  const exitPaths = [
    ['dispose request', dirArg, (child) => child.stdin.write(JSON.stringify({ id: 1, method: 'dispose' }) + '\n')],
    ['stdin EOF', dirArg, (child) => child.stdin.end()],
    ['SIGTERM', dirArg, (child) => child.kill('SIGTERM')],
    ['SIGINT', dirArg, (child) => child.kill('SIGINT')],
    ['fatal boot error', ['--pack-dir', PACK_DIR], () => {}],
  ]
  for (const [label, argv, trigger] of exitPaths) {
    const expectedCode = label === 'fatal boot error' ? 1 : 0
    const res = await probeExit(argv, trigger)
    check(`exit path "${label}": exits naturally (event loop drained, not process.exit)`, res.beforeExit === true, res)
    check(`exit path "${label}": exit code ${expectedCode}`, res.timeout === false && res.code === expectedCode && res.signal === null, {
      code: res.code,
      signal: res.signal,
      timeout: res.timeout,
    })
  }
  rmSync(exitRoot, { recursive: true, force: true })

  // NEGATIVE CONTROL: with process.exit the hook must stay silent. If THIS ever
  // reports beforeExit=true, the discriminator is broken (not the worker) and the
  // natural-exit checks above would be worthless.
  {
    const control = await probeRaw(['--import', BEFORE_EXIT_HOOK, '-e', 'process.exit(0)'], () => {}, { waitReady: false })
    check('negative control: process.exit() does NOT emit beforeExit', control.beforeExit === false, control)
  }
} finally {
  if (rt) {
    try { await rt.dispose() } catch { /* best effort */ }
  }
  delete process.env.FATIAO_KB_EMBED_STUB
  rmSync(root, { recursive: true, force: true })
  rmSync(files, { recursive: true, force: true })
  rmSync(EXIT_PROBE_DIR, { recursive: true, force: true })
}

console.log(failed === 0 ? `worker: all passed (${passed})` : `worker: ${failed} failed, ${passed} passed`)
process.exit(failed === 0 ? 0 : 1)
