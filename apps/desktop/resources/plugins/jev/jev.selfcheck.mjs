#!/usr/bin/env node
// jev.selfcheck — offline, deterministic. Boots the pack against a local mock
// Jev endpoint and exercises: provider presets, request shape, key header,
// model override, Cloudflare {input} wrapping + {result} unwrapping, HTTP error
// mapping, local question validation (no HTTP on bad input), timeout.
//
// Run: node apps/desktop/resources/plugins/jev/jev.selfcheck.mjs
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { callJev, coerceQuestions, readConfig, register, resolveTarget } from './backend.js'

// ── fake host bridge ──
const handlers = {}
register({ registerTool: (name, fn) => (handlers[name] = fn) })
assert.deepEqual(Object.keys(handlers).sort(), ['decide', 'noul'], 'registers decide + noul')

// ── mock endpoint ──
const hits = []
const sockets = new Set()
let flakyLeft = 1
const server = http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    let body = null
    try {
      body = JSON.parse(raw || 'null')
    } catch {
      /* keep null */
    }
    hits.push({ url: req.url, body, auth: req.headers.authorization || null })
    const json = (code, obj) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (req.url === '/slow') return // hold the socket open
    if (req.url === '/flaky') {
      if (flakyLeft-- > 0) return json(504, { error: { message: 'Request timed out.' } })
    }
    if (req.url === '/err400') return json(400, { error: { message: 'questions.urgency.criteria is required' } })
    if (req.url === '/err401') return json(401, { error: { message: 'invalid api key' } })
    if (req.url === '/cf-bad') return json(200, { success: false, errors: [{ code: 3001, message: 'no such model' }] })
    if (req.url.startsWith('/cf/')) {
      return json(200, {
        success: true,
        result: { model: 'jev-1.13.0', answers: { answer: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 12 } },
      })
    }
    const qs = body?.input?.questions ?? body?.questions ?? {}
    const answers = {}
    for (const id of Object.keys(qs)) {
      const t = qs[id]?.type
      if (t === 'choice') {
        answers[id] = { type: 'choice', choice: 'billing', confidence: 0.99, probabilities: { billing: 0.99, bug: 0.01 } }
      } else if (t === 'score') {
        answers[id] = { type: 'score', score: 2.97, confidence: 1, probabilities: { '2': 0.03, '3': 0.97 } }
      } else {
        answers[id] = { type: 'noul', noul: 0.94 }
      }
    }
    json(200, {
      model: 'jev-1.13.0',
      answers,
      usage: { input_tokens: 62, output_tokens: 0, cost_usd: 0.0000026, credits_remaining_usd: 4.99 },
    })
  })
})
server.on('connection', (s) => {
  sockets.add(s)
  s.on('close', () => sockets.delete(s))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${server.address().port}`

// ── temp dataRoot ──
const prevRoot = process.env.FATIAO_DATA_ROOT
const root = mkdtempSync(join(tmpdir(), 'fatiao-jev-selfcheck-'))
process.env.FATIAO_DATA_ROOT = root
const configDir = join(root, 'agent', 'plugins', 'jev')
mkdirSync(configDir, { recursive: true })
const writeConfig = (cfg) => writeFileSync(join(configDir, 'config.json'), JSON.stringify(cfg, null, 2))
const before = () => hits.length

try {
  // 1. provider presets (pure)
  const withKey = (patch) => ({ ...readConfig(), 'api-key': 'k', ...patch })
  const ts = resolveTarget(withKey({ provider: 'typesafe' }))
  assert.equal(ts.url, 'https://api.typesafe.ai/v1/systemone')
  assert.equal(ts.model, 'jev-latest')
  assert.equal(resolveTarget(withKey({ provider: 'openrouter' })).model, 'jev-1.13')
  assert.equal(resolveTarget(withKey({ provider: 'vercel' })).url, 'https://ai-gateway.vercel.sh/typesafe/v1/systemone')
  assert.equal(resolveTarget(withKey({ provider: 'vercel' })).model, 'typesafe-ai/jev')
  assert.throws(() => resolveTarget(withKey({ provider: 'cloudflare' })), /cloudflare-account-id/)
  const cf = resolveTarget(withKey({ provider: 'cloudflare', 'cloudflare-account-id': 'acct-1' }))
  assert.equal(cf.url, 'https://api.cloudflare.com/client/v4/accounts/acct-1/ai/run')
  assert.equal(cf.wrap, true)
  assert.throws(() => resolveTarget(withKey({ provider: 'nope' })), /未知的 provider/)
  assert.throws(() => resolveTarget(withKey({ provider: 'custom' })), /custom-endpoint/)

  // 2. preset without key fails closed, before any HTTP
  writeConfig({ provider: 'typesafe' })
  assert.throws(() => resolveTarget(readConfig()), /API Key/)
  assert.equal(hits.length, 0, 'no HTTP before a key is configured')

  // 3. happy path through a custom endpoint (no key → no Authorization header)
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/v1/systemone', 'timeout-ms': 5000 })
  const decided = JSON.parse(
    await handlers.decide({
      state: 'I was charged twice for my subscription.',
      questions: JSON.stringify({
        route: { type: 'choice', instructions: 'Where should this go?', criteria: { billing: 'money', bug: 'broken' } },
      }),
    }),
  )
  assert.equal(decided.answers.route.choice, 'billing')
  assert.equal(decided.model, 'jev-1.13.0')
  assert.equal(decided.usage.input_tokens, 62)
  {
    const h = hits.at(-1)
    assert.equal(h.url, '/v1/systemone')
    assert.equal(h.body.state, 'I was charged twice for my subscription.')
    assert.equal(h.body.questions.route.type, 'choice')
    assert.equal(h.body.model, undefined, 'custom with empty model omits the model field')
    assert.equal(h.auth, null, 'custom without key sends no Authorization header')
  }

  // 4. key header + model override (config model beats the provider default)
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/v1/systemone', 'api-key': 'test-key', model: 'jev-1.13.0' })
  await handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' })
  {
    const h = hits.at(-1)
    assert.equal(h.auth, 'Bearer test-key')
    assert.equal(h.body.model, 'jev-1.13.0')
  }

  // 5. noul tool → single noul question, compact result
  const noul = JSON.parse(await handlers.noul({ state: 'The user asks for a refund.', question: 'Is this a refund request?' }))
  assert.equal(noul.noul, 0.94)
  assert.equal(hits.at(-1).body.questions.answer.type, 'noul')
  assert.equal(hits.at(-1).body.questions.answer.instructions, 'Is this a refund request?')

  // 6. Cloudflare: {model, input:{state,questions}} in, {result} out
  // (FATIAO_JEV_ENDPOINT pins the provider to the mock instead of api.cloudflare.com)
  process.env.FATIAO_JEV_ENDPOINT = base + '/cf/acct-1/ai/run'
  writeConfig({ provider: 'cloudflare', 'api-key': 'cfk', 'cloudflare-account-id': 'acct-1' })
  const cfOut = JSON.parse(await handlers.decide({ state: 'x', questions: '{"answer":{"type":"noul","instructions":"ok?"}}' }))
  assert.equal(cfOut.answers.answer.noul, 0.9)
  {
    const h = hits.at(-1)
    assert.equal(h.url, '/cf/acct-1/ai/run')
    assert.equal(h.auth, 'Bearer cfk')
    assert.equal(h.body.model, 'typesafe/jev')
    assert.equal(h.body.input.state, 'x')
    assert.equal(h.body.input.questions.answer.type, 'noul')
    assert.equal(h.body.state, undefined, 'cloudflare body is input-wrapped')
  }
  delete process.env.FATIAO_JEV_ENDPOINT

  // 7. Cloudflare success:false envelope (HTTP 200)
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/cf-bad' })
  await assert.rejects(handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' }), /no such model/)

  // 8. HTTP error mapping
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/err401' })
  await assert.rejects(handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' }), /API Key 无效/)
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/err400' })
  await assert.rejects(
    handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' }),
    /criteria is required/,
  )

  // 9. local validation fails before any HTTP
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/v1/systemone' })
  const n = before()
  await assert.rejects(handlers.decide({ state: 'x', questions: '{oops' }), /不是合法 JSON/)
  await assert.rejects(handlers.decide({ state: 'x', questions: '{"a":{"type":"choice","instructions":"?"}}' }), /criteria/)
  await assert.rejects(handlers.decide({ state: 'x', questions: '{"a":{"type":"score","instructions":"?","criteria":["one"]}}' }), /2–10/)
  await assert.rejects(handlers.decide({ state: '', questions: '{"a":{"type":"noul","instructions":"?"}}' }), /state 必填/)
  assert.equal(hits.length, n, 'validation errors never hit the network')

  // 10. timeout
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/slow', 'timeout-ms': 1000 })
  await assert.rejects(handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' }), /超时/)

  // 10b. one retry on a gateway 502/503/504
  flakyLeft = 1
  writeConfig({ provider: 'custom', 'custom-endpoint': base + '/flaky' })
  const n2 = before()
  const flaky = JSON.parse(await handlers.decide({ state: 'x', questions: '{"a":{"type":"noul","instructions":"ok?"}}' }))
  assert.equal(flaky.answers.a.noul, 0.94)
  assert.equal(hits.length - n2, 2, '504 retried exactly once')

  // 11. coerceQuestions accepts the object form too (agent may pass either)
  assert.equal(coerceQuestions({ a: { type: 'noul', instructions: '?' } }).a.type, 'noul')

  console.log('jev.selfcheck: all assertions passed')
} finally {
  if (prevRoot === undefined) delete process.env.FATIAO_DATA_ROOT
  else process.env.FATIAO_DATA_ROOT = prevRoot
  delete process.env.FATIAO_JEV_ENDPOINT
  for (const s of sockets) s.destroy()
  await new Promise((r) => server.close(r))
  rmSync(root, { recursive: true, force: true })
}
