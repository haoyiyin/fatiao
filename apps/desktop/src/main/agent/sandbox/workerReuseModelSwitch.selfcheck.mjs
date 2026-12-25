#!/usr/bin/env node
/**
 * workerReuseModelSwitch.selfcheck.mjs — Desktop-BUG-6.
 *
 * Why this gate exists: a resident sandbox worker reuses `activeSession` across
 * runs. pi's AgentSession caches the `ModelRuntime` it was constructed with
 * (`_modelRuntime`), and `session.setModel()` calls
 * `this._modelRuntime.checkAuth(model.provider)`. Before the fix, runGoal built
 * a fresh `ModelRuntime` per run and applied `start.credential` / custom
 * providers / OAuth bridges to that throwaway instance, so Turn 2 switching to
 * another provider failed with `No API key for <provider>/<model>`.
 *
 * This gate drives the REAL pi `ModelRuntime`, REAL `createAgentSession`, and
 * REAL `applyWorkerCredential` against a loopback OpenAI-compatible mock server:
 *   Turn 1  provider B, credential k-b          (cold session creation)
 *   Turn 2  provider A, credential k-a          (cross-provider switch)
 *   Turn 3  same provider B, model mB2, key k-b2 (same-provider key rotation)
 *   Turn 4  same provider B/model mB2, key k-b3  (credential-only rotation)
 * and proves every actual request carries the new provider path, model id and
 * bearer key. A legacy branch recreates the old per-run runtime and verifies the
 * old bug still manifests in the same harness (negative control). Source
 * assertions pin the agentWorker.ts wiring so the harness cannot drift from it.
 *
 * Run:
 *   NODE_OPTIONS=--max-old-space-size=1024 ./node_modules/.bin/tsx \
 *     apps/desktop/src/main/agent/sandbox/workerReuseModelSwitch.selfcheck.mjs
 */
process.env['PI_OFFLINE'] = '1'

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

let checks = 0
let failed = 0
function check(name, cond, detail = '') {
  checks++
  if (cond) {
    console.log(`  PASS ${name}`)
  } else {
    failed++
    console.error(`  FAIL ${name}${detail ? ` — ${String(detail).slice(0, 500)}` : ''}`)
  }
}

// ── Source-level wiring assertions on agentWorker.ts ─────────────────────────
{
  const src = readFileSync(join(HERE, 'agentWorker.ts'), 'utf8')

  check(
    'agentWorker declares module-level activeModelRuntime beside activeSession',
    /let\s+activeSession:\s*PiSessionHandle\s*\|\s*null\s*=\s*null[\s\S]{0,500}?let\s+activeModelRuntime:\s*ModelRuntime\s*\|\s*null\s*=\s*null/.test(src),
  )
  check(
    'agentWorker reuses activeModelRuntime only when both activeSession and activeModelRuntime exist',
    /const\s+modelRuntime\s*=\s*\n?\s*activeSession\s*&&\s*activeModelRuntime\s*\?\s*activeModelRuntime\s*:\s*await\s+createFreshModelRuntime\(\)/.test(src),
  )

  const selectIdx = src.indexOf('activeSession && activeModelRuntime ? activeModelRuntime : await createFreshModelRuntime()')
  const customIdx = src.indexOf('ensureCustomProvidersRegistered(modelRuntime, dataRoot)')
  const oauthIdx = src.indexOf('registerOAuthProvidersInRuntime(modelRuntime, start.oauthBridge')
  const applyIdx = src.indexOf('applyWorkerCredential(start.credential, modelRuntime)')
  const compactIdx = src.indexOf('const compactBeforeSwitch = async')
  const setModelIdx = src.indexOf('if (session.model !== model) await session.setModel(model)')
  check(
    'runtime selection precedes custom-provider/OAuth/credential setup and switch compaction/setModel',
    selectIdx > 0 &&
      selectIdx < customIdx &&
      customIdx < oauthIdx &&
      oauthIdx < applyIdx &&
      applyIdx < compactIdx &&
      compactIdx < setModelIdx,
    JSON.stringify({ selectIdx, customIdx, oauthIdx, applyIdx, compactIdx, setModelIdx }),
  )
  check(
    'custom providers, OAuth bridge and start.credential all target the selected modelRuntime',
    src.includes('ensureCustomProvidersRegistered(modelRuntime, dataRoot)') &&
      src.includes('registerOAuthProvidersInRuntime(modelRuntime, start.oauthBridge') &&
      src.includes('applyWorkerCredential(start.credential, modelRuntime)') &&
      src.includes('await modelRuntime.setRuntimeApiKey(provider || llm.provider, llm.apiKey)'),
  )

  const createIdx = src.indexOf('const created = await createAgentSession({')
  const createBlock = createIdx >= 0 ? src.slice(createIdx, createIdx + 900) : ''
  check(
    'createAgentSession receives the selected modelRuntime and binds activeModelRuntime to the session',
    !!createBlock &&
      /modelRuntime,/.test(createBlock) &&
      /activeSession\s*=\s*session/.test(createBlock) &&
      /activeModelRuntime\s*=\s*modelRuntime/.test(createBlock),
  )

  const staleIdx = src.indexOf('if (!toolsRefreshDisabled && !toolsRefreshObserve)', src.indexOf('if (toolsStale)'))
  const staleBlock = staleIdx >= 0 ? src.slice(staleIdx, staleIdx + 500) : ''
  check(
    'disposing activeSession on stale tools hash also clears activeModelRuntime',
    !!staleBlock &&
      /activeSession\s*=\s*null/.test(staleBlock) &&
      /activeModelRuntime\s*=\s*null/.test(staleBlock),
  )
  const sessionNulls = src.match(/^\s*activeSession\s*=\s*null\s*$/gm) ?? []
  const runtimeNulls = src.match(/^\s*activeModelRuntime\s*=\s*null\s*$/gm) ?? []
  check(
    'every activeSession clear has a matching activeModelRuntime clear',
    sessionNulls.length > 0 && sessionNulls.length === runtimeNulls.length,
    `activeSession=${sessionNulls.length} activeModelRuntime=${runtimeNulls.length}`,
  )
  check(
    'fresh runtime creation stays credential-store free and keeps authPath fallback',
    /const modelRuntime = await ModelRuntime\.create\(\{\s*authPath: authPath\(dataRoot\),\s*modelsPath: modelsPath\(dataRoot\)/.test(src) &&
      !src.slice(src.indexOf('const modelRuntime = await ModelRuntime.create({'), src.indexOf('const modelRuntime = await ModelRuntime.create({') + 260).includes('credentials:'),
  )
}

// ── Behavioral: real ModelRuntime + real AgentSession + real credentials ────
const {
  ModelRuntime,
  createAgentSession,
  DefaultResourceLoader,
  SettingsManager,
  SessionManager,
} = await import('@earendil-works/pi-coding-agent')
const { applyWorkerCredential } = await import('../credentials/workerCredential.ts')

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-worker-reuse-switch-'))
const requests = []
const server = createServer((req, res) => {
  let body = ''
  req.on('data', (chunk) => (body += chunk))
  req.on('end', () => {
    let parsed = {}
    try {
      parsed = JSON.parse(body)
    } catch {
      /* keep raw body for diagnostics */
    }
    requests.push({
      url: req.url ?? '',
      auth: req.headers.authorization ?? '',
      model: parsed.model,
    })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        created: 1,
        model: parsed.model ?? 'unknown',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    )
  })
})

function closeServer() {
  return new Promise((resolve) => server.close(() => resolve()))
}

try {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const providerBase = (name) => `http://127.0.0.1:${port}/${name}/v1`

  const PROVIDERS = {
    custom_a: { baseUrl: providerBase('provider-a'), models: ['mA'] },
    custom_b: { baseUrl: providerBase('provider-b'), models: ['mB', 'mB2'] },
  }
  const registerProviders = (runtime) => {
    for (const [id, def] of Object.entries(PROVIDERS)) {
      runtime.registerProvider(id, {
        name: id,
        baseUrl: def.baseUrl,
        api: 'openai-completions',
        authHeader: true,
        models: def.models.map((modelId) => ({
          id: modelId,
          name: modelId,
          api: 'openai-completions',
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 128000,
          maxTokens: 4096,
        })),
      })
    }
  }

  const resourceLoader = new DefaultResourceLoader({
    cwd: tmp,
    agentDir: tmp,
    noExtensions: true,
    noSkills: true,
    noContextFiles: true,
    noPromptTemplates: true,
    noThemes: true,
  })
  await resourceLoader.reload()

  // Mirrors agentWorker.ts resident reuse: activeSession is paired with the
  // runtime it was created with, and every run reuses that pair.
  let activeSession = null
  let activeModelRuntime = null
  const observed = { runtimes: [], models: [] }

  async function runSimulatedTurn({ provider, modelId, credential, onBeforeSwitch }) {
    const modelRuntime =
      activeSession && activeModelRuntime
        ? activeModelRuntime
        : await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false })
    registerProviders(modelRuntime)
    const applied = await applyWorkerCredential(credential, modelRuntime)
    const model = modelRuntime.getModel(provider, modelId)
    assert.ok(model, `model ${provider}/${modelId} must resolve from the runtime`)
    observed.runtimes.push(modelRuntime)

    let session
    if (activeSession) {
      session = activeSession
      const cur = session.model
      if (!cur || cur.provider !== model.provider || cur.id !== model.id) {
        if (onBeforeSwitch) await onBeforeSwitch(modelRuntime, session)
        if (session.model !== model) await session.setModel(model)
      }
    } else {
      const sessionManager = SessionManager.inMemory(tmp)
      const settingsManager = SettingsManager.inMemory({})
      const created = await createAgentSession({
        cwd: tmp,
        agentDir: tmp,
        model,
        modelRuntime,
        resourceLoader,
        sessionManager,
        settingsManager,
        noTools: 'all',
      })
      session = created.session
      activeSession = session
      activeModelRuntime = modelRuntime
    }
    observed.models.push(`${session.model.provider}/${session.model.id}`)
    return { modelRuntime, session, model, applied }
  }

  async function issueRequest(runtime, session) {
    const before = requests.length
    await runtime.completeSimple(session.model, {
      messages: [{ role: 'user', content: 'ping', timestamp: 1 }],
    })
    return requests[before]
  }

  // Turn 1: provider B, k-b → cold create.
  const t1 = await runSimulatedTurn({
    provider: 'custom_b',
    modelId: 'mB',
    credential: { providerId: 'custom_b', type: 'api_key', key: 'k-b' },
  })
  check('Turn 1 credential applied to fresh runtime', t1.applied?.key === 'k-b' && t1.modelRuntime.hasConfiguredAuth('custom_b'))
  const req1 = await issueRequest(t1.modelRuntime, t1.session)
  check(
    'Turn 1 request uses provider B path, model mB and credential k-b',
    req1?.url === '/provider-b/v1/chat/completions' && req1?.model === 'mB' && req1?.auth === 'Bearer k-b',
    JSON.stringify(req1),
  )

  // Turn 2: cross-provider switch to A with k-a via start.credential.
  let previousProviderStillAuthed = false
  let previousProviderRequest = null
  const t2 = await runSimulatedTurn({
    provider: 'custom_a',
    modelId: 'mA',
    credential: { providerId: 'custom_a', type: 'api_key', key: 'k-a' },
    onBeforeSwitch: async (runtime, session) => {
      // compactBeforeSwitch runs BEFORE setModel and may summarise with the old
      // (provider B) model: its credential must still be present on the runtime.
      previousProviderStillAuthed = !!(await runtime.checkAuth('custom_b'))
      previousProviderRequest = await issueRequest(runtime, session)
    },
  })
  check('Turn 2 reuses the exact runtime cached by the resident session', t2.modelRuntime === t1.modelRuntime && observed.runtimes[0] === observed.runtimes[1])
  check('Turn 2 credential k-a applied onto the shared runtime', t2.applied?.key === 'k-a' && t2.modelRuntime.hasConfiguredAuth('custom_a'))
  check(
    'Turn 2 pre-switch compaction still sees the previous provider B credential',
    previousProviderStillAuthed &&
      previousProviderRequest?.url === '/provider-b/v1/chat/completions' &&
      previousProviderRequest?.auth === 'Bearer k-b',
    JSON.stringify({ previousProviderStillAuthed, previousProviderRequest }),
  )
  check('Turn 2 setModel cross-provider succeeds without No API key', t2.session.model.provider === 'custom_a' && t2.session.model.id === 'mA')
  const req2 = await issueRequest(t2.modelRuntime, t2.session)
  check(
    'Turn 2 request uses provider A path, model mA and credential k-a',
    req2?.url === '/provider-a/v1/chat/completions' && req2?.model === 'mA' && req2?.auth === 'Bearer k-a',
    JSON.stringify(req2),
  )

  // Turn 3: same provider B, new model mB2 and rotated key k-b2.
  const t3 = await runSimulatedTurn({
    provider: 'custom_b',
    modelId: 'mB2',
    credential: { providerId: 'custom_b', type: 'api_key', key: 'k-b2' },
  })
  check('Turn 3 still reuses the shared runtime', t3.modelRuntime === t1.modelRuntime)
  check('Turn 3 setModel same-provider succeeds with rotated key', t3.session.model.provider === 'custom_b' && t3.session.model.id === 'mB2')
  const req3 = await issueRequest(t3.modelRuntime, t3.session)
  check(
    'Turn 3 request uses provider B path, model mB2 and rotated credential k-b2',
    req3?.url === '/provider-b/v1/chat/completions' && req3?.model === 'mB2' && req3?.auth === 'Bearer k-b2',
    JSON.stringify(req3),
  )

  // Turn 4: same provider/model, only the API key rotates (k-b3).
  const t4 = await runSimulatedTurn({
    provider: 'custom_b',
    modelId: 'mB2',
    credential: { providerId: 'custom_b', type: 'api_key', key: 'k-b3' },
  })
  const req4 = await issueRequest(t4.modelRuntime, t4.session)
  check(
    'Turn 4 credential-only rotation reaches the actual request with k-b3',
    t4.modelRuntime === t1.modelRuntime && req4?.url === '/provider-b/v1/chat/completions' && req4?.model === 'mB2' && req4?.auth === 'Bearer k-b3',
    JSON.stringify(req4),
  )

  // Negative control: a fresh session created with provider B only, then a
  // throwaway Turn-2 runtime carrying provider A's key (the old bug's shape)
  // must still fail setModel with No API key on the resident session.
  {
    const oldRuntime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false })
    registerProviders(oldRuntime)
    await applyWorkerCredential({ providerId: 'custom_b', type: 'api_key', key: 'k-b' }, oldRuntime)
    const oldModelB = oldRuntime.getModel('custom_b', 'mB')
    const created = await createAgentSession({
      cwd: tmp,
      agentDir: tmp,
      model: oldModelB,
      modelRuntime: oldRuntime,
      resourceLoader,
      sessionManager: SessionManager.inMemory(tmp),
      settingsManager: SettingsManager.inMemory({}),
      noTools: 'all',
    })

    const throwawayRuntime = await ModelRuntime.create({ modelsPath: null, allowModelNetwork: false })
    registerProviders(throwawayRuntime)
    await applyWorkerCredential({ providerId: 'custom_a', type: 'api_key', key: 'k-a' }, throwawayRuntime)
    const modelA = throwawayRuntime.getModel('custom_a', 'mA')
    let oldError = ''
    try {
      await created.session.setModel(modelA)
    } catch (err) {
      oldError = err instanceof Error ? err.message : String(err)
    }
    try {
      created.session.dispose()
    } catch {
      /* ignore */
    }
    check(
      'NEG legacy throwaway runtime reproduces No API key on the resident session',
      /No API key for custom_a\/mA/.test(oldError),
      oldError || 'setModel unexpectedly succeeded',
    )
  }

  try {
    t1.session?.dispose?.()
  } catch {
    /* ignore */
  }
} finally {
  await closeServer()
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`\nworkerReuseModelSwitch.selfcheck: ${checks} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
