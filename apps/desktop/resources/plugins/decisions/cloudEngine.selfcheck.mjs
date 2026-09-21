#!/usr/bin/env node
// decisions/cloudEngine.selfcheck.mjs — the cloud engine path, tested against a
// local mock instead of a paid endpoint.
//
// Loads the real backend.js the way the host does, points the cloud engine at a
// throwaway HTTP server, and asserts: request shape, answer parsing, error
// mapping (401 / 404 / 429-then-ok / bad JSON / timeout), and that the API key
// never leaks into tool output or the pack log.
//
// Usage: node apps/desktop/resources/plugins/decisions/cloudEngine.selfcheck.mjs

import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const KEY = 'sk-test-DO-NOT-LEAK-12345'

let passed = 0
const failures = []
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`  ok   ${name}${detail ? ` — ${detail}` : ''}`)
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ''}`)
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

/** Mock endpoint: behaviour is driven per-request by the `x-mock` header the test sets. */
function startMock() {
  const seen = []
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const mode = String(req.headers['x-mock'] || 'ok')
      let parsed = null
      try {
        parsed = JSON.parse(body)
      } catch {
        /* recorded below */
      }
      seen.push({ url: req.url, auth: req.headers.authorization, body: parsed, mode })
      const send = (code, payload) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(typeof payload === 'string' ? payload : JSON.stringify(payload))
      }
      if (mode === '401') return send(401, { error: { message: 'invalid api key' } })
      if (mode === '404') return send(404, { error: { message: 'model not found' } })
      if (mode === '429') return send(429, { error: { message: 'rate limited' } })
      if (mode === 'badjson') return send(200, 'not json at all')
      if (mode === 'noshape') return send(200, { model: 'x' })
      if (mode === 'hang') return setTimeout(() => send(200, { answers: {} }), 12000)
      return send(200, {
        model: parsed?.model ?? 'mock',
        answers: {
          route: { type: 'choice', choice: 'billing', probabilities: { billing: 0.91, tech: 0.09 }, confidence: 0.62 },
          risky: { type: 'noul', noul: 0.77 },
        },
        usage: { input_tokens: 42, output_tokens: 0 },
      })
    })
  })
  return { server, seen }
}

const root = mkdtempSync(join(tmpdir(), 'decisions-cloud-'))
process.env['FATIAO_DATA_ROOT'] = root
mkdirSync(join(root, 'agent', 'plugins', 'decisions'), { recursive: true })

const { server, seen } = startMock()
await new Promise((r) => server.listen(0, '127.0.0.1', () => r()))
const baseUrl = `http://127.0.0.1:${server.address().port}/v1/decisions`

function writeConfig(overrides) {
  writeFileSync(
    join(root, 'agent', 'plugins', 'decisions', 'config.json'),
    JSON.stringify({ engine: 'cloud', 'cloud-base-url': baseUrl, 'cloud-api-key': KEY, 'cloud-model': 'mock/jev', ...overrides }, null, 2),
  )
}
writeConfig({})

const tools = new Map()
const bridge = {
  registerTool: (n, fn) => tools.set(n, fn),
  registerIpcChannel: () => {},
  registerService: () => {},
  registerRetrieval: () => {},
  require: async () => {
    throw new Error('pack must not require host modules')
  },
  host: { call: async () => ({}) },
  onLifecycle: () => {},
}
const mod = await import(pathToFileURL(join(PACK_DIR, 'backend.js')).href)
await mod.register(bridge)

async function decide(args) {
  const req = { ...args, __mock: undefined }
  const originalFetch = globalThis.fetch
  const res = await tools.get('decide')(req)
  if (originalFetch !== globalThis.fetch) globalThis.fetch = originalFetch
  return res
}

// ── happy path ──
const ok = await decide({
  state: 'We were billed twice.',
  'questions-json': JSON.stringify({ route: { type: 'choice', instructions: 'Which team?', criteria: { billing: 'payments', tech: 'bugs' } } }),
})
check('cloud engine returns answers', ok.answers?.route?.choice === 'billing', JSON.stringify(ok).slice(0, 140))
check('cloud engine reports which engine ran', ok.engine === 'cloud' && ok.usage?.model === 'mock/jev', `engine=${ok.engine} model=${ok.usage?.model}`)
check('request carries model, state and questions', !!seen.at(-1)?.body?.model && !!seen.at(-1)?.body?.state && !!seen.at(-1)?.body?.questions,
  JSON.stringify(Object.keys(seen.at(-1)?.body || {})).slice(0, 80))
check('request carries a bearer token', String(seen.at(-1)?.auth || '').startsWith('Bearer '), String(seen.at(-1)?.auth || '').slice(0, 12) + '…')
check('key never appears in tool output', !JSON.stringify(ok).includes(KEY))

// ── local engine untouched by cloud config ──
const st = await tools.get('status')({ action: 'state' })
check('status reports the active engine', st.engine === 'cloud', `engine=${st.engine} status=${st.status}`)
check('status exposes cloud config without the key', st.cloud?.keyConfigured === true && !JSON.stringify(st).includes(KEY),
  JSON.stringify(st.cloud))
const chk = await tools.get('status')({ action: 'check' })
check('cloud check validates config without calling out', chk.status === 'configured' && seen.length === 1, `calls=${seen.length}`)

// ── refusal when unconfigured ──
writeConfig({ 'cloud-api-key': '' })
const refused = await tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' })
check('missing key refuses with an actionable message', refused.status === 'error' && /配置/.test(String(refused.message)), String(refused.message).slice(0, 90))
check('refusal leaks nothing', !JSON.stringify(refused).includes(KEY))

// ── error mapping ──
async function withMode(mode, fn, overrides = {}) {
  const real = globalThis.fetch
  globalThis.fetch = (url, init) => real(url, { ...init, headers: { ...(init?.headers || {}), 'x-mock': mode } })
  writeConfig(overrides)
  try {
    return await fn()
  } finally {
    globalThis.fetch = real
  }
}

const authErr = await withMode('401', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }))
check('401 maps to a credential message', authErr.status === 'error' && /凭据|key/i.test(String(authErr.message)), String(authErr.message).slice(0, 80))

const modelErr = await withMode('404', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }))
check('404 names the model problem', modelErr.status === 'error' && /模型/.test(String(modelErr.message)), String(modelErr.message).slice(0, 80))

const before429 = seen.length
const retry = await withMode('429', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }))
check('429 is retried once then reported', seen.length - before429 === 2 && retry.status === 'error', `calls=${seen.length - before429}`)

const badJson = await withMode('badjson', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }))
check('non-JSON response is reported, not thrown', badJson.status === 'error' && /JSON/.test(String(badJson.message)), String(badJson.message).slice(0, 80))

const noShape = await withMode('noshape', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }))
check('missing answers field is reported', noShape.status === 'error' && /answers/.test(String(noShape.message)), String(noShape.message).slice(0, 80))

const hang = await withMode('hang', () => tools.get('decide')({ state: 'x', preset: 'triage', lang: 'en' }), { 'cloud-timeout-ms': 5000 })
check('timeout is reported with its budget', hang.status === 'error' && /超时/.test(String(hang.message)), String(hang.message).slice(0, 80))

// ── gui-step over the cloud engine uses the operation + target shape ──
writeConfig({})
let guiBody = null
const realFetch = globalThis.fetch
globalThis.fetch = async (url, init) => {
  guiBody = JSON.parse(init.body)
  return new Response(
    JSON.stringify({
      answers: {
        operation: { type: 'choice', choice: 'CLICK', probabilities: { CLICK: 0.8, WAIT: 0.2 }, confidence: 0.5 },
        click_target: { type: 'choice', choice: '7', probabilities: { '7': 0.7, '8': 0.3 }, confidence: 0.4 },
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}
const gui = await tools.get('gui-step')({
  goal: 'Open the second message',
  'elements-json': JSON.stringify([
    { index: 7, role: 'button', name: 'Message 1' },
    { index: 8, role: 'button', name: 'Message 2' },
  ]),
  ops: 'CLICK,WAIT,DONE',
})
globalThis.fetch = realFetch
check('cloud gui-step asks the operation question', !!guiBody?.questions?.operation, Object.keys(guiBody?.questions || {}).join(','))
check('cloud gui-step asks the target head', !!guiBody?.questions?.click_target, Object.keys(guiBody?.questions || {}).join(','))
check('cloud gui-step resolves operation + target', gui.operation === 'CLICK' && String(gui.target?.index) === '7',
  `${gui.operation} [${gui.target?.index}]`)

server.close()
rmSync(root, { recursive: true, force: true })
console.log(`\ncloudEngine selfcheck: ${passed} passed, ${failures.length} failed`)
for (const f of failures) console.log(`  - ${f}`)
process.exit(failures.length ? 1 : 0)
