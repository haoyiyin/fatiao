#!/usr/bin/env node
/**
 * #316 / #318 — auth-runtime rotation & child-session OAuth runtime reuse.
 *
 * Why this file exists: `invalidateModelAuthRuntime()` used to only drop the
 * cached singleton. Resident AgentSessions (piSession.ts) and pooled sandbox
 * workers (workerHost.ts) keep their own `_modelRuntime`, so after signing in to
 * a new OAuth provider an EXISTING chat still answered
 * `No API key for <provider>/<model>` until restart. `childSession.ts` had the
 * mirror-image bug: it accepted `opts.modelRuntime` from its caller and ignored
 * it, building a runtime with no OAuth bridge providers — every subagent/pack
 * child on an OAuth model failed the same way.
 *
 * Run: node --import tsx apps/desktop/src/main/agent/modelAuthRuntime.selfcheck.mjs
 * tsx is REQUIRED: the graph imports `./foo.js` specifiers that only exist as
 * `.ts` on disk (oauth/providers/*.js). Do NOT add selfcheckHarness'
 * installTsHooks here — its resolve hook also rewrites CJS `require` calls
 * (cross-spawn's `./lib/parse` → `./lib/parse.ts`) and breaks the pi graph.
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const readSource = (rel) =>
  import('node:fs').then(({ readFileSync }) => readFileSync(join(HERE, rel), 'utf8'))

let failures = 0
function check(label, cond, detail) {
  if (cond) console.log(`PASS  ${label}`)
  else {
    failures++
    console.log(`FAIL  ${label}${detail !== undefined ? ` — ${detail}` : ''}`)
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-auth-runtime-'))
const dataRoot = join(tmp, 'data')
mkdirSync(dataRoot, { recursive: true })
process.env['FATIAO_DATA_ROOT'] = dataRoot

try {
  // ── 1. modelAuth: generation bump + listener fan-out ────────────────────────
  const modelAuth = await import(pathToFileURL(join(HERE, 'modelAuth.ts')).href)
  modelAuth.setModelAuthDataRoot(dataRoot)

  const gen0 = modelAuth.getModelAuthGeneration()
  check('1a getModelAuthGeneration starts at a number', typeof gen0 === 'number')

  const calls = []
  let throwingCalls = 0
  const offA = modelAuth.onModelAuthRuntimeInvalidated(() => calls.push('a'))
  const offThrow = modelAuth.onModelAuthRuntimeInvalidated(() => {
    throwingCalls++
    throw new Error('listener must not break rotation')
  })
  const offB = modelAuth.onModelAuthRuntimeInvalidated(() => calls.push('b'))

  modelAuth.invalidateModelAuthRuntime()
  check('1b invalidation bumps the generation by exactly 1', modelAuth.getModelAuthGeneration() === gen0 + 1)
  check('1c every listener runs', calls.join(',') === 'a,b', calls.join(','))
  check('1d a throwing listener does not stop the others', throwingCalls === 1)

  modelAuth.invalidateModelAuthRuntime()
  check('1e generation is monotonic across rotations', modelAuth.getModelAuthGeneration() === gen0 + 2)
  check('1f listeners fire on every rotation', calls.length === 4)

  offA()
  offB()
  offThrow()
  modelAuth.invalidateModelAuthRuntime()
  check('1g unsubscribe stops delivery', calls.length === 4, `calls=${calls.length}`)

  // ── 2. childSession reuses the caller's runtime (OAuth providers included) ──
  const { createChildModelRuntime } = await import(pathToFileURL(join(HERE, 'childSession.ts')).href)

  const model = { provider: 'openai-codex', id: 'gpt-5-codex' }
  const setKeyCalls = []
  const shared = {
    hasConfiguredAuth: () => true,
    setRuntimeApiKey: async (provider, key) => {
      setKeyCalls.push([provider, key])
    },
    getModel: (provider, id) => ({ provider, id }),
  }

  const reused = await createChildModelRuntime({ dataRoot, model, modelRuntime: shared })
  check('2a child uses the CALLER runtime instance', reused.runtime === shared)
  check('2b child resolves its model from that runtime', reused.model.provider === 'openai-codex' && reused.model.id === 'gpt-5-codex')
  check('2c an already-authenticated shared runtime keeps its credential', setKeyCalls.length === 0)

  // The reuse path still validates auth: an unauthenticated shared runtime with
  // no llm.json key must fail with the same product message as before.
  let missingAuthErr = ''
  try {
    await createChildModelRuntime({
      dataRoot,
      model,
      modelRuntime: {
        hasConfiguredAuth: () => false,
        setRuntimeApiKey: async () => {},
        getModel: (provider, id) => ({ provider, id }),
      },
    })
  } catch (err) {
    missingAuthErr = err instanceof Error ? err.message : String(err)
  }
  check('2d unauthenticated shared runtime still fails closed', /No credentials for openai-codex/.test(missingAuthErr), missingAuthErr)

  // Seeding an unauthenticated shared runtime from llm.json uses the SAME
  // runtime (never a second one) — otherwise the child would drift.
  writeFileSync(
    join(dataRoot, 'llm.json'),
    JSON.stringify({ provider: 'openai-codex', model: 'gpt-5-codex', apiKey: 'legacy-key' }),
  )
  let configuredAfterSeed = false
  const seeded = await createChildModelRuntime({
    dataRoot,
    // modelOverride (not `model`) is the path that binds the legacy llm.json key.
    modelOverride: { providerId: 'openai-codex', modelId: 'gpt-5-codex' },
    modelRuntime: {
      hasConfiguredAuth: () => configuredAfterSeed,
      setRuntimeApiKey: async (provider, key) => {
        setKeyCalls.push([provider, key])
        configuredAfterSeed = true
      },
      getModel: (provider, id) => ({ provider, id }),
    },
  })
  check('2e legacy llm.json key is seeded onto the shared runtime', setKeyCalls.length === 1
    && setKeyCalls[0][0] === 'openai-codex' && setKeyCalls[0][1] === 'legacy-key')
  check('2f seeding does not clone the runtime', typeof seeded.runtime.setRuntimeApiKey === 'function')

  // ── 3. source wiring: the consumers actually consume the generation ────────
  const piSession = await readSource('piSession.ts')
  check('3a piSession records the auth generation beside each resident session',
    /residentAuthGeneration\.set\(session, runAuthGeneration\)/.test(piSession))
  check('3b resident cache-hit is gated on the generation', /!authRuntimeChanged/.test(piSession)
    && /residentAuthGeneration\.get\(cached\.session\) !== runAuthGeneration/.test(piSession))
  check('3c auth rotation eagerly disposes idle residents', /onModelAuthRuntimeInvalidated\(/.test(piSession)
    && /disposeResidentSession\(trackedId\)/.test(piSession))
  check('3d the generation is snapshotted BEFORE the run runtime is composed',
    piSession.indexOf('const runAuthGeneration = getModelAuthGeneration()') > 0
      && piSession.indexOf('const runAuthGeneration = getModelAuthGeneration()')
        < piSession.indexOf('const modelRuntime = await createRunModelRuntime(dataRoot)'))

  const childSession = await readSource('childSession.ts')
  check('3e childSession has a reuse branch for opts.modelRuntime', /if \(opts\.modelRuntime\)/.test(childSession))
  check('3f fallback child runtime registers the OAuth gateway bridge',
    /buildWorkerOAuthBridge/.test(childSession) && /registerOAuthProvidersInRuntime/.test(childSession))

  const workerHost = await readSource('sandbox/workerHost.ts')
  check('3g worker pool identity includes the auth generation',
    /getModelAuthGeneration\(\)/.test(workerHost) && /authGeneration,/.test(workerHost))
  check('3h win32 global stamp dirs include the V8 compile cache',
    /const v8CompileCacheDir = join\(dr, 'cache', 'v8-compile-cache'\)/.test(workerHost)
      && /globalStampDirs = \[[\s\S]{0,400}\bv8CompileCacheDir\b/.test(workerHost))

  const spawn = await readSource('sandbox/spawnSandboxedWorker.ts')
  check('3i FATIAO_DISABLE_COMPILE_CACHE is on the worker env pass list',
    /'FATIAO_DISABLE_COMPILE_CACHE'/.test(spawn))
  check('3j spawnSandboxedWorker.ts keeps CRLF line endings', spawn.includes('\r\n'))

  const bashGuard = await readSource('bashGuard.ts')
  check('3k eager pi import has a rejection handler', /void import\('@earendil-works\/pi-coding-agent'\)\s*\n?\s*\.then\(/.test(bashGuard)
    && /\.catch\(\(\) => \{/.test(bashGuard))

  const agentIpc = await readSource('../agentIpc.ts')
  const promoteBlock = agentIpc.slice(agentIpc.indexOf("if (sb.reason === 'idle')"), agentIpc.indexOf("if (sb.reason === 'not-found')"))
  check('3l idle queuePromote submits an ATTENDED run', /return submitGoal\([\s\S]*?true,\s*\)/.test(promoteBlock), promoteBlock.slice(0, 200))
} finally {
  rmSync(tmp, { recursive: true, force: true })
}

console.log(failures === 0 ? '\nmodelAuthRuntime.selfcheck: PASS' : `\n${failures} failed`)
if (failures) process.exit(1)
