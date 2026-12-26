#!/usr/bin/env node
/**
 * keylessLocalModel.selfcheck.mjs — run:
 *   node --import tsx apps/desktop/src/main/agent/customModels/keylessLocalModel.selfcheck.mjs
 *
 * Why: custom models must work with a stored API key (cloud providers) AND with no
 * key at all (local OpenAI-compatible endpoints such as Ollama / LM Studio / vLLM /
 * llama.cpp on localhost or a LAN IP). A keyless custom_* provider still needs a
 * provider-level fallback accepted by pi's composer, while real stored/runtime keys
 * must always win and credentials.enc must never contain the fallback.
 *
 * This gate exercises the real store, modelAuth runtimes (in-process + bare worker
 * style with no CredentialStore), credentials, and a real local HTTP server, then
 * runs the renderer hook with a stubbed window.api. Plain node needs `--import tsx`
 * for the TS modules imported here.
 */
process.env['PI_OFFLINE'] = '1'

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-keyless-local-model-'))
const agentRoot = join(dataRoot, 'agent')
mkdirSync(agentRoot, { recursive: true })

const savedEnv = {
  FATIAO_DATA_ROOT: process.env['FATIAO_DATA_ROOT'],
  PI_CODING_AGENT_DIR: process.env['PI_CODING_AGENT_DIR'],
  PI_OFFLINE: process.env['PI_OFFLINE'],
  FATIAO_LLM_API_KEY: process.env['FATIAO_LLM_API_KEY'],
  LLM_API_KEY: process.env['LLM_API_KEY'],
}
const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window')
const savedWindow = globalThis.window

process.env['FATIAO_DATA_ROOT'] = dataRoot
process.env['PI_CODING_AGENT_DIR'] = agentRoot
delete process.env['FATIAO_LLM_API_KEY']
delete process.env['LLM_API_KEY']

const { setSettingsDataRoot, getMainSettings } = await import('../../settings/store.ts')
setSettingsDataRoot(dataRoot)
const modelAuth = await import('../modelAuth.ts')
modelAuth.setModelAuthDataRoot(dataRoot)
const store = await import('./store.ts')
const { applyWorkerCredential, workerCredentialFor } = await import('../credentials/workerCredential.ts')
const { ModelRuntime } = await import('@earendil-works/pi-coding-agent')
const piAgentEntry = fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent'))
const { ModelConfig } = await import(
  pathToFileURL(join(dirname(piAgentEntry), 'core', 'model-config.js')).href
)

const modelsJsonPath = join(agentRoot, 'models.json')
const settingsPath = join(dataRoot, 'settings.json')
const KEYED_SECRET = 'sk-real-custom-key-check'

let passed = 0
let failed = 0
function check(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`  PASS ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  }
}

const requests = []
let server

async function runCompletion(rt, providerId, modelId) {
  const model = rt.getModel(providerId, modelId)
  if (!model) throw new Error(`model not found: ${providerId}/${modelId}`)
  const result = await rt.completeSimple(model, {
    messages: [{ role: 'user', content: 'ping', timestamp: Date.now() }],
  })
  const text = (result.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
  return { result, text }
}

try {
  server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += chunk
    })
    req.on('end', () => {
      if (req.method !== 'POST' || !String(req.url ?? '').endsWith('/chat/completions')) {
        res.statusCode = 404
        res.end('not found')
        return
      }
      let parsed = {}
      try {
        parsed = JSON.parse(body)
      } catch {
        /* malformed body still gets a deterministic SSE answer */
      }
      const model = typeof parsed.model === 'string' ? parsed.model : 'unknown'
      requests.push({
        method: req.method,
        url: req.url,
        authorization: String(req.headers['authorization'] ?? ''),
        model,
      })
      const text = `pong:${model}`
      const created = Math.floor(Date.now() / 1000)
      res.statusCode = 200
      res.setHeader('content-type', 'text/event-stream')
      res.setHeader('cache-control', 'no-cache')
      res.setHeader('connection', 'keep-alive')
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`)
      send({
        id: 'chatcmpl-selfcheck',
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
      })
      send({
        id: 'chatcmpl-selfcheck',
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      })
      res.write('data: [DONE]\n\n')
      res.end()
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const baseUrl = `http://127.0.0.1:${port}/v1`

  // ── 1. Keyless local custom model CRUD + auth state ─────────────────────
  const created = await store.upsertCustomModel({
    name: 'Local Qwen',
    baseUrl,
    modelId: 'qwen2.5:14b',
  })
  check('1 keyless custom model created', created.ok === true, created)
  const localId = created.ok ? created.value.model.id : ''
  check('1 created row hasKey=false', created.ok === true && created.value.model.hasKey === false, created)
  check('1 hasStoredApiKey is false for keyless model', modelAuth.hasStoredApiKey(localId) === false)
  const localRow = store.listRows().find((r) => r.id === localId)
  check('1 listed row hasKey=false and enabled=true', localRow?.hasKey === false && localRow?.enabled === true, localRow)

  let options = await modelAuth.listRunnableChatOptions()
  check(
    '1 listRunnableChatOptions includes keyless local model',
    options.some((o) => o.providerId === localId && o.modelId === 'qwen2.5:14b'),
    options,
  )
  check('1 providerHasPiAuth true for keyless local model', (await modelAuth.providerHasPiAuth(localId)) === true)
  const status = await modelAuth.buildModelAuthStatus()
  check('1 buildModelAuthStatus.canRunPi true with only keyless local model', status.canRunPi === true, {
    canRunPi: status.canRunPi,
    credentials: status.credentials,
  })

  const cfg = await ModelConfig.load(modelsJsonPath)
  check('1 agent/models.json loads cleanly via ModelConfig.load', cfg.error === undefined, cfg.error)
  const mirror = JSON.parse(readFileSync(modelsJsonPath, 'utf8'))
  check(
    '1 models.json carries CUSTOM_MODEL_NO_KEY_FALLBACK',
    mirror?.providers?.[localId]?.apiKey === modelAuth.CUSTOM_MODEL_NO_KEY_FALLBACK,
    mirror?.providers?.[localId],
  )
  check(
    '1 ModelConfig provider carries CUSTOM_MODEL_NO_KEY_FALLBACK',
    cfg.getProvider(localId)?.apiKey === modelAuth.CUSTOM_MODEL_NO_KEY_FALLBACK,
    cfg.getProvider(localId),
  )

  // ── 2. Real HTTP execution (in-process + bare worker-style runtime) ─────
  const inprocRt = await modelAuth.createRunModelRuntime(dataRoot)
  check('2 in-process runtime sees configured auth for keyless model', inprocRt.hasConfiguredAuth(localId) === true)
  const inprocRun = await runCompletion(inprocRt, localId, 'qwen2.5:14b')
  const inprocReq = requests[requests.length - 1]
  check('2 in-process keyless request reached local HTTP server', !!inprocReq && inprocReq.url.endsWith('/chat/completions'), inprocReq)
  check('2 in-process keyless request used model qwen2.5:14b', inprocReq?.model === 'qwen2.5:14b', inprocReq)
  check('2 in-process keyless request sent Authorization: Bearer no-key', inprocReq?.authorization === 'Bearer no-key', inprocReq)
  check('2 in-process keyless response text returned', inprocRun.text === 'pong:qwen2.5:14b', inprocRun.text)

  const workerRt = await ModelRuntime.create({ modelsPath: modelsJsonPath, allowModelNetwork: false })
  await modelAuth.ensureCustomProvidersRegistered(workerRt, dataRoot)
  check('2 worker-style runtime sees configured auth for keyless model', workerRt.hasConfiguredAuth(localId) === true)
  const workerRun = await runCompletion(workerRt, localId, 'qwen2.5:14b')
  const workerReq = requests[requests.length - 1]
  check('2 worker-style keyless request reached local HTTP server', !!workerReq && workerReq.url.endsWith('/chat/completions'), workerReq)
  check('2 worker-style keyless request used model qwen2.5:14b', workerReq?.model === 'qwen2.5:14b', workerReq)
  check('2 worker-style keyless request sent Authorization: Bearer no-key', workerReq?.authorization === 'Bearer no-key', workerReq)
  check('2 worker-style keyless response text returned', workerRun.text === 'pong:qwen2.5:14b', workerRun.text)

  // ── 3. Real stored/runtime API key precedence ───────────────────────────
  const keyedCreated = await store.upsertCustomModel({
    name: 'Keyed GPT',
    baseUrl,
    modelId: 'keyed-model',
  })
  check('3 keyed custom model created', keyedCreated.ok === true, keyedCreated)
  const keyedId = keyedCreated.ok ? keyedCreated.value.model.id : ''
  const keySet = await store.setCustomModelKey({ id: keyedId, apiKey: KEYED_SECRET })
  check('3 setCustomModelKey succeeds', keySet.ok === true, keySet)
  check('3 hasStoredApiKey true for keyed model', modelAuth.hasStoredApiKey(keyedId) === true)
  const settingsText = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : ''
  const modelsText = existsSync(modelsJsonPath) ? readFileSync(modelsJsonPath, 'utf8') : ''
  check('3 real key never appears in settings.json', !settingsText.includes(KEYED_SECRET))
  check('3 real key never appears in agent/models.json', !modelsText.includes(KEYED_SECRET))

  const keyedInprocRt = await modelAuth.createRunModelRuntime(dataRoot)
  const keyedInprocRun = await runCompletion(keyedInprocRt, keyedId, 'keyed-model')
  const keyedInprocReq = requests[requests.length - 1]
  check(
    '3 in-process keyed request sends real key (not no-key)',
    keyedInprocReq?.authorization === `Bearer ${KEYED_SECRET}`,
    keyedInprocReq,
  )
  check('3 in-process keyed response text returned', keyedInprocRun.text === 'pong:keyed-model', keyedInprocRun.text)

  const resolveKey = (id) => modelAuth.getCredentialStore(dataRoot).resolveApiKey(id)
  const workerCredential = workerCredentialFor(keyedId, resolveKey)
  check(
    '3 workerCredentialFor resolves real key',
    !!workerCredential && workerCredential.providerId === keyedId && workerCredential.key === KEYED_SECRET,
    workerCredential,
  )
  const workerKeyedRt = await ModelRuntime.create({ modelsPath: modelsJsonPath, allowModelNetwork: false })
  await modelAuth.ensureCustomProvidersRegistered(workerKeyedRt, dataRoot)
  await applyWorkerCredential(workerCredential, workerKeyedRt)
  const keyedWorkerRun = await runCompletion(workerKeyedRt, keyedId, 'keyed-model')
  const keyedWorkerReq = requests[requests.length - 1]
  check(
    '3 worker-style keyed request sends real key (not no-key)',
    keyedWorkerReq?.authorization === `Bearer ${KEYED_SECRET}`,
    keyedWorkerReq,
  )
  check('3 worker-style keyed response text returned', keyedWorkerRun.text === 'pong:keyed-model', keyedWorkerRun.text)

  // ── 4. Disable switch & isolation ───────────────────────────────────────
  const offRes = await store.setCustomModelEnabled({ id: localId, enabled: false })
  check('4 disable keyless local model succeeds', offRes.ok === true && offRes.value.enabled === false, offRes)
  options = await modelAuth.listRunnableChatOptions()
  check(
    '4 disabled keyless local model excluded from listRunnableChatOptions',
    !options.some((o) => o.providerId === localId),
    options,
  )
  const onRes = await store.setCustomModelEnabled({ id: localId, enabled: true })
  check('4 re-enable keyless local model succeeds', onRes.ok === true && onRes.value.enabled === true, onRes)
  options = await modelAuth.listRunnableChatOptions()
  check(
    '4 re-enabled keyless local model returns to listRunnableChatOptions',
    options.some((o) => o.providerId === localId && o.modelId === 'qwen2.5:14b'),
    options,
  )

  process.env['FATIAO_LLM_API_KEY'] = 'sk-env-should-not-auth-custom'
  try {
    check(
      '4 nonexistent custom_* provider stays unauthenticated even with env key set',
      (await modelAuth.providerHasPiAuth('custom_nonexistent')) === false,
    )
  } finally {
    if (savedEnv.FATIAO_LLM_API_KEY === undefined) delete process.env['FATIAO_LLM_API_KEY']
    else process.env['FATIAO_LLM_API_KEY'] = savedEnv.FATIAO_LLM_API_KEY
  }

  // ── 5. Renderer useChatModelOptions behavioral check ────────────────────
  const customRows = [
    {
      id: 'custom_keyless_on',
      name: 'Custom Models / Local Qwen',
      modelId: 'qwen2.5:14b',
      hasKey: false,
      enabled: true,
    },
    {
      id: 'custom_keyless_off',
      name: 'Custom Models / Disabled Qwen',
      modelId: 'qwen2.5:14b',
      hasKey: false,
      enabled: false,
    },
    {
      id: 'custom_keyed_on',
      name: 'Custom Models / Keyed GPT',
      modelId: 'gpt-keyed',
      hasKey: true,
      enabled: true,
    },
  ]
  globalThis.window = {
    api: {
      modelAuthListModels: async () => ({ ok: true, value: { models: [] } }),
      modelAuthListCustomModels: async () => ({ ok: true, value: { models: customRows } }),
      modelAuthStatus: async () => ({ ok: true, value: { credentials: [] } }),
      modelAuthListProviders: async () => ({ ok: true, value: { providers: [] } }),
    },
  }
  const hook = await import('../../../renderer/src/hooks/useChatModelOptions.ts')
  const rendererOptions = await hook.loadChatModelOptions(true)
  const keylessOpt = rendererOptions.find((o) => o.providerId === 'custom_keyless_on')
  check(
    '5 enabled keyless local model appears in renderer options with stripped label',
    !!keylessOpt &&
      keylessOpt.value === 'custom_keyless_on::qwen2.5:14b' &&
      keylessOpt.label === 'Local Qwen',
    keylessOpt,
  )
  check(
    '5 disabled keyless local model is excluded',
    !rendererOptions.some((o) => o.providerId === 'custom_keyless_off'),
    rendererOptions,
  )
  const keyedOpt = rendererOptions.find((o) => o.providerId === 'custom_keyed_on')
  check(
    '5 enabled keyed custom model still appears with stripped label',
    !!keyedOpt &&
      keyedOpt.value === 'custom_keyed_on::gpt-keyed' &&
      keyedOpt.label === 'Keyed GPT',
    keyedOpt,
  )

  const hookSrc = readFileSync(join(here, '../../../renderer/src/hooks/useChatModelOptions.ts'), 'utf8')
  check(
    '5 negative control: useChatModelOptions.ts no longer contains if (!m.hasKey) continue',
    !hookSrc.includes('if (!m.hasKey) continue'),
  )
  check(
    '5 enabled flag remains the visibility gate in useChatModelOptions.ts',
    hookSrc.includes('if (m.enabled === false) continue'),
  )
} catch (err) {
  failed += 1
  console.log(`  FAIL unexpected error — ${err instanceof Error ? err.stack || err.message : String(err)}`)
} finally {
  if (server) {
    await new Promise((resolve) => {
      try {
        server.close(() => resolve())
        server.closeAllConnections?.()
      } catch {
        resolve()
      }
    })
  }
  if (hadWindow) globalThis.window = savedWindow
  else delete globalThis.window
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    rmSync(dataRoot, { recursive: true, force: true })
  } catch {
    /* temp cleanup is best-effort */
  }
}

console.log(`\nkeylessLocalModel selfcheck: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
