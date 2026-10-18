#!/usr/bin/env node
// kbStatus.selfcheck.mjs — errorCode forwarding + D6 status self-heal.
//
//   node apps/desktop/resources/plugins/knowledge/kbStatus.selfcheck.mjs
//
// The panel depends on two properties of `knowledge:status`:
//
//   1. errorCode reaches the renderer. The UI localizes with
//      `kb.err.<errorCode>`; without it a failed load is just「未就绪」.
//      This is proven END-TO-END through the real worker bridge: the child runs
//      the real kb-node/service/knowledge.mjs in cloud mode with no key, fails
//      readiness, and the failure travels child → protocol → client → backend
//      IPC handler carrying `errorCode`.
//
//   2. a failed status poll also self-heals (D6): it kicks one fire-and-forget
//      readiness retry (dispose + recreate + ensureReady), cooldown-guarded, and
//      never retries a deterministic config failure (E_KB_EMBED_CLOUD).
//
// Plain node, no framework, no model (cloud mode never loads the ONNX payload).
// Paths come from import.meta.url, never process.cwd().

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PACK = HERE
const mod = await import(pathToFileURL(join(PACK, 'backend.js')).href)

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
async function until(fn, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return true
    await delay(10)
  }
  return fn()
}

// ── stub bridge: capture the IPC handlers backend.js registers ──────────────
const tools = new Map()
const services = new Map()
const channels = new Map()
const bridge = {
  slug: 'knowledge',
  require: () => undefined,
  host: { call: async () => null },
  registerTool: (name, fn) => tools.set(name, fn),
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: (name, fn) => channels.set(name, fn),
  registerRetrieval: () => {},
  onLifecycle: () => {},
  emitAgentEvent: () => {},
  askRaise: () => {},
  createChildSession: () => {},
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-kb-status-'))
const status = () => channels.get('knowledge:status')()

try {
  const dispose = mod.register(bridge)
  check('register() registers the status channel', typeof channels.get('knowledge:status') === 'function')

  // ── 1. errorCode end-to-end through the real worker child ─────────────────
  // Cloud mode with no key: createKnowledge boots, ensureReady fails with
  // E_KB_EMBED_CLOUD (deterministic), and status() must carry the code back.
  delete process.env.FATIAO_KB_EMBED_API_KEY
  const { openRemoteKnowledge } = await import(pathToFileURL(join(PACK, 'kb-node/worker/client.mjs')).href)
  mod.__setKnowledgeFactoryForTest((r) =>
    openRemoteKnowledge({
      packDir: PACK,
      dataRoot: r,
      config: { mode: 'cloud', baseUrl: 'http://127.0.0.1:1', model: 'stub-cloud' },
      onLog: () => {},
    }),
  )
  await services.get('setDataRoot')({ root })
  const ensure = await services.get('ensureReady')({})
  check('cloud readiness fails with the stable E_KB_EMBED_CLOUD code', ensure.ok === false && ensure.fatiaoCode === 'E_KB_EMBED_CLOUD', ensure)

  const payload = await status()
  check('status() is a success envelope', payload && payload.ok === true, payload)
  check('status() forwards errorCode end-to-end', payload?.value?.errorCode === 'E_KB_EMBED_CLOUD', payload?.value)
  check(
    'status() keeps state/modelsReady/error fields',
    payload.value.state === 'failed' && payload.value.modelsReady === false && typeof payload.value.error === 'string',
    payload.value,
  )
  // E_KB_EMBED_CLOUD is deterministic: this poll must not have kicked a retry.
  check('a deterministic config failure is not retried', mod.__kbStatusRetrySnapshot().inFlight === false && mod.__kbStatusRetrySnapshot().lastAt === 0, mod.__kbStatusRetrySnapshot())

  dispose() // tear the child down before swapping in the fake factory
  mod.__setKnowledgeFactoryForTest(null)

  // ── 2. D6 self-heal: fire-and-forget + cooldown ───────────────────────────
  let disposeCount = 0
  let ensureCount = 0
  /** A failing runtime whose dispose is slow, so "returned immediately" is measurable. */
  const failedRuntime = () => ({
    status: () => ({ state: 'failed', modelsReady: false, error: 'boom', errorCode: 'E_KB_EMBED_NOT_READY' }),
    dispose: async () => {
      disposeCount++
      await delay(300)
    },
    ensureReady: async () => {
      ensureCount++
      return { ok: false, message: 'boom', fatiaoCode: 'E_KB_EMBED_NOT_READY' }
    },
  })

  mod.__setKnowledgeFactoryForTest(() => failedRuntime())
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })

  const t0 = Date.now()
  const first = await status()
  const elapsed = Date.now() - t0
  check('first failed poll returns the failed state', first.ok === true && first.value.state === 'failed', first?.value)
  check('the poll returns immediately while the retry runs (fire-and-forget)', elapsed < 150, { elapsed })
  check('the first failed poll kicks exactly one retry (dispose)', disposeCount === 1, { disposeCount })
  check('the retry has not finished when the poll returns', ensureCount === 0, { ensureCount })

  // A second poll inside the cooldown must not kick a second attempt.
  await status()
  check('a second poll inside the cooldown does not kick again', disposeCount === 1, { disposeCount })

  await until(() => ensureCount >= 1)
  check('the retry completes exactly once', ensureCount === 1 && disposeCount === 1, { ensureCount, disposeCount })

  // Once the retry settled the in-flight guard is down again; the cooldown alone
  // must still block a new attempt (this is what the 30s guard exists for).
  await status()
  check('a poll after the retry settled but inside the cooldown does not kick again', disposeCount === 1, { disposeCount })

  // After the cooldown is cleared, the next failed poll kicks a new retry.
  mod.__resetKbStatusRetryForTest()
  await status()
  check('after the cooldown a new failed poll kicks a new retry', disposeCount === 2, { disposeCount })
  await until(() => ensureCount >= 2)
  check('the second retry completes', ensureCount === 2, { ensureCount })

  // Deterministic config failure: no kick even with a cold cooldown.
  disposeCount = 0
  ensureCount = 0
  mod.__setKnowledgeFactoryForTest(() => ({
    status: () => ({ state: 'failed', modelsReady: false, error: 'cloud', errorCode: 'E_KB_EMBED_CLOUD' }),
    dispose: async () => { disposeCount++ },
    ensureReady: async () => { ensureCount++; return { ok: false } },
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  await status()
  await delay(60)
  check('a deterministic config failure is never retried', disposeCount === 0 && ensureCount === 0, { disposeCount, ensureCount })

  // ── 3. signal crash → precise E_KB_WORKER_CRASHED (L3) ────────────────────
  // A child killed by a signal (macOS Electron BFCArena SIGTRAP) reaches the
  // backend as code E_KB_WORKER_EXIT with the「子进程已退出 … signal=…」message.
  // status() must surface the precise crash code, NOT E_KB_INGEST_FAILED /''.
  mod.__setKnowledgeFactoryForTest(() => ({
    status: () => ({
      state: 'failed',
      modelsReady: false,
      error: '知识库子进程已退出 (code=null, signal=SIGTRAP)',
      errorCode: 'E_KB_WORKER_EXIT',
    }),
    dispose: async () => {},
    ensureReady: async () => ({ ok: false }),
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const crashed = await status()
  check(
    'a signal crash maps to the precise E_KB_WORKER_CRASHED code',
    crashed?.value?.errorCode === 'E_KB_WORKER_CRASHED',
    crashed?.value,
  )
  check(
    'a signal crash is not collapsed to E_KB_INGEST_FAILED or empty',
    crashed?.value?.errorCode !== 'E_KB_INGEST_FAILED' && crashed?.value?.errorCode !== null && crashed?.value?.errorCode !== '',
    crashed?.value,
  )
  check(
    'the crash payload keeps the exact field set {state,modelsReady,error,errorCode}',
    JSON.stringify(Object.keys(crashed.value).sort()) === JSON.stringify(['error', 'errorCode', 'modelsReady', 'state']),
    crashed?.value,
  )
  mod.__resetKbStatusRetryForTest()

  // ── 4. selftest failure passes through verbatim (L3) ─────────────────────
  mod.__setKnowledgeFactoryForTest(() => ({
    status: () => ({ state: 'failed', modelsReady: false, error: '嵌入模型自检未通过', errorCode: 'E_KB_EMBED_SELFTEST' }),
    dispose: async () => {},
    ensureReady: async () => ({ ok: false }),
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const selftest = await status()
  check(
    'E_KB_EMBED_SELFTEST is forwarded verbatim (not rewritten)',
    selftest?.value?.errorCode === 'E_KB_EMBED_SELFTEST',
    selftest?.value,
  )
  mod.__resetKbStatusRetryForTest()

  // ── 3. a SLOW factory must not block the poll (QA15 w11 D3) ───────────────
  // Reproduction: the runtime factory resolves only after createKnowledge() has
  // loaded the 316MB embedding model (worker main.mjs sends READY after boot).
  // The old handler awaited ensureRuntime(), so the first poll blocked for the
  // whole model load — and the panel polls every 2s precisely while non-ready
  // (D6), so the KB page sat on a spinner that never resolved.
  mod.dispose()
  mod.__setKnowledgeFactoryForTest(null)
  await delay(50)
  let factorySettled = false
  mod.__setKnowledgeFactoryForTest(async () => {
    await delay(60_000) // never settles within this test
    factorySettled = true
    return failedRuntime()
  })
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const slowT0 = Date.now()
  const slow = await Promise.race([
    status(),
    delay(3000).then(() => ({ __timeout: true })),
  ])
  const slowElapsed = Date.now() - slowT0
  check(
    'a runtime still booting answers the poll instead of hanging (no await ensureRuntime)',
    !slow.__timeout,
    { slowElapsed },
  )
  check('a booting runtime reports state=initializing', slow?.value?.state === 'initializing', slow?.value)
  check('a booting runtime reports modelsReady=false', slow?.value?.modelsReady === false, slow?.value)
  check('the poll returned long before the factory settled', factorySettled === false, { factorySettled })
  check('the booting answer stays well under the 2s panel interval', slowElapsed < 1500, { slowElapsed })

  // ── 4. a STALLED child must not hold the handler either (QA15 w11 D3) ─────
  // The child is single-threaded: status() queues behind a model load or an
  // ingest. Measured 10.7s on a cold root after the ensureRuntime fix, which is
  // still 5× the panel's poll interval. The handler must bound the wait.
  mod.dispose()
  mod.__setKnowledgeFactoryForTest(null)
  await delay(50)
  mod.__setKnowledgeFactoryForTest(() => ({
    // never answers, like a child busy inside a 316MB model load
    status: () => new Promise(() => {}),
    dispose: () => {},
    ensureReady: async () => ({ ok: true }),
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const stallT0 = Date.now()
  const stall = await Promise.race([status(), delay(5000).then(() => ({ __timeout: true }))])
  const stallElapsed = Date.now() - stallT0
  check('a stalled child does not hold the status handler', !stall.__timeout, { stallElapsed })
  check('a stalled child answers state=initializing', stall?.value?.state === 'initializing', stall?.value)
  check(
    'a stalled child answers inside the 2s poll interval',
    stallElapsed < 2000,
    { stallElapsed },
  )

  // ── 5. queue counts (issue #133) ─────────────────────────────────────────
  // The frozen four keys stay byte-identical; queue is the one additive key.
  mod.dispose()
  mod.__setKnowledgeFactoryForTest(() => ({
    status: () => ({ state: 'ready', modelsReady: true, error: null, errorCode: null }),
    counts: () => ({ queued: 2, running: 1 }),
    dispose: () => {},
    ensureReady: async () => ({ ok: true }),
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const withQueue = await status()
  check('status carries queue {queued,running}', JSON.stringify(withQueue?.value?.queue) === JSON.stringify({ queued: 2, running: 1 }), withQueue?.value)
  check(
    'the frozen four keys are unchanged alongside queue',
    withQueue.value.state === 'ready' && withQueue.value.modelsReady === true && withQueue.value.error === null && withQueue.value.errorCode === null,
    withQueue?.value,
  )

  // A hung counts() must not delay status past the 800ms budget: queue is simply omitted.
  mod.__setKnowledgeFactoryForTest(() => ({
    status: () => ({ state: 'ready', modelsReady: true, error: null, errorCode: null }),
    counts: () => new Promise(() => {}),
    dispose: () => {},
    ensureReady: async () => ({ ok: true }),
  }))
  mod.__resetKbStatusRetryForTest()
  services.get('setDataRoot')({ root })
  const hungT0 = Date.now()
  const hung = await status()
  const hungElapsed = Date.now() - hungT0
  check('a hung counts() does not hold the status handler', hungElapsed < 1500, { hungElapsed })
  check('a hung counts() omits queue instead of failing', hung?.ok === true && !('queue' in hung.value), hung?.value)
  check(
    'a hung counts() still returns the frozen four keys',
    JSON.stringify(Object.keys(hung.value).sort()) === JSON.stringify(['error', 'errorCode', 'modelsReady', 'state']),
    hung?.value,
  )

  mod.dispose()
} finally {
  try { mod.dispose() } catch { /* best effort */ }
  mod.__setKnowledgeFactoryForTest(null)
  mod.__setSidecarEnsureForTest(null)
  mod.__resetKbStatusRetryForTest()
  rmSync(root, { recursive: true, force: true })
}

console.log(failed === 0 ? `kbStatus: all passed (${passed})` : `kbStatus: ${failed} failed, ${passed} passed`)
process.exit(failed === 0 ? 0 : 1)
