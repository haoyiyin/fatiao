#!/usr/bin/env node
// kb-node/embed/cloud.selfcheck.mjs — L1 gate for the cloud embedder.
//
//   node apps/desktop/resources/plugins/knowledge/kb-node/embed/cloud.selfcheck.mjs
//
// Plain node, no framework, no network: a local http mock stands in for the
// OpenAI-compatible /v1/embeddings endpoint. Covers config validation, the
// batch size, unit vectors, the error-code mapping and dispose idempotence.

import { createServer } from 'node:http'

import { createCloudEmbedder } from './cloud.mjs'
import { KB_ERROR, KB_ERROR_MESSAGE } from '../errors.mjs'

let passed = 0
let failed = 0
function check(label, cond, detail) {
  if (cond) {
    passed++
    console.log('PASS:', label)
  } else {
    failed++
    console.error('FAIL:', label, detail === undefined ? '' : `| ${String(detail)}`)
  }
}

const DIM = 8
const vecFor = (text, i) => {
  const v = new Float32Array(DIM)
  v[0] = text.length + 1
  v[1] = i + 1
  v[2] = 0.5
  let n = 0
  for (const x of v) n += x * x
  n = Math.sqrt(n)
  for (let k = 0; k < DIM; k++) v[k] /= n
  return Array.from(v)
}

const API_KEY = 'secret-key-DO-NOT-LEAK'
let requests = 0
let flakySeen = false

const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      res.writeHead(400)
      res.end('{}')
      return
    }
    requests++
    if (body.model === 'deny') {
      res.writeHead(401)
      res.end('{}')
      return
    }
    if (body.model === 'missing') {
      res.writeHead(404)
      res.end('{}')
      return
    }
    if (body.model === 'flaky' && !flakySeen) {
      flakySeen = true
      res.writeHead(503)
      res.end('{}')
      return
    }
    if (body.model === 'bad') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [] }))
      return
    }
    const data = (body.input || []).map((t, i) => ({ embedding: vecFor(String(t), i) }))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data }))
  })
})

const norm = (v) => Math.sqrt(v.reduce((s, x) => s + x * x, 0))

async function main() {
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const baseUrl = `http://127.0.0.1:${server.address().port}`

  // ── config validation ─────────────────────────────────────────────────────
  const frozen = KB_ERROR_MESSAGE[KB_ERROR.KB_EMBED_CLOUD]
  for (const [label, opts] of [
    ['missing all', {}],
    ['missing apiKey', { baseUrl, model: 'good' }],
    ['missing model', { baseUrl, apiKey: API_KEY }],
    ['missing baseUrl', { apiKey: API_KEY, model: 'good' }],
  ]) {
    let err = null
    try {
      await createCloudEmbedder(opts)
    } catch (e) {
      err = e
    }
    check(`construction rejects (${label}) with E_KB_EMBED_CLOUD`, err && err.code === KB_ERROR.KB_EMBED_CLOUD, err && err.code)
    check(`construction message is the frozen zh text (${label})`, err && err.message === frozen, err && err.message)
  }

  // ── happy path ────────────────────────────────────────────────────────────
  const good = await createCloudEmbedder({ baseUrl, apiKey: API_KEY, model: 'good' })
  check('stats runtime is cloud + batchLimit is 64', good.stats().runtime === 'cloud' && good.stats().batchLimit === 64)
  const rows = await good.embedDocs(['发条知识库检索测试', 'the quick brown fox'])
  check('cloud returns one unit row per text, dim 8', rows.length === 2 && rows.every((r) => r.length === DIM && Math.abs(norm(r) - 1) < 1e-4))
  check('cloud dim getter fills in after first call', good.dim === DIM, good.dim)
  const q = await good.embedQuery(['发条知识库检索测试'])
  check('cloud query == doc (no prefix on either path)', JSON.stringify(Array.from(q[0])) === JSON.stringify(Array.from(rows[0])))

  // ── batching at CLOUD_EMBED_BATCH ─────────────────────────────────────────
  const b0 = requests
  const s0 = good.stats()
  await good.embedDocs(Array.from({ length: 70 }, (_, i) => `doc-${i}`))
  const s1 = good.stats()
  check('70 texts -> exactly 2 requests (64 + 6)', requests - b0 === 2, requests - b0)
  check('cloud batches/maxBatch reflect the 64 split', s1.batches - s0.batches === 2 && s1.maxBatch === 64, `${s1.batches - s0.batches}/${s1.maxBatch}`)

  // ── error mapping ─────────────────────────────────────────────────────────
  async function expectCode(label, model, needle) {
    const e = await createCloudEmbedder({ baseUrl, apiKey: API_KEY, model })
    let err = null
    try {
      await e.embedDocs(['x'])
    } catch (er) {
      err = er
    }
    check(`${label}: E_KB_EMBED_CLOUD`, err && err.code === KB_ERROR.KB_EMBED_CLOUD, err && err.code)
    check(`${label}: message ${JSON.stringify(needle)}`, err && err.message.includes(needle), err && err.message)
    check(`${label}: apiKey not leaked`, !(err && String(err.message).includes(API_KEY)))
  }
  await expectCode('401', 'deny', '拒绝访问')
  await expectCode('404', 'missing', '不存在')
  await expectCode('incomplete payload', 'bad', '不完整')

  // ── one transient retry ───────────────────────────────────────────────────
  flakySeen = false
  const flaky = await createCloudEmbedder({ baseUrl, apiKey: API_KEY, model: 'flaky' })
  const flakyRows = await flaky.embedDocs(['retry me'])
  check('retries once on 503 then succeeds', flakyRows.length === 1 && Math.abs(norm(flakyRows[0]) - 1) < 1e-4)

  // ── dispose ───────────────────────────────────────────────────────────────
  await good.dispose()
  await good.dispose()
  let disposedThrew = false
  try {
    await good.embedDocs(['after'])
  } catch (err) {
    disposedThrew = err && err.code === KB_ERROR.KB_EMBED_CLOUD
  }
  check('embed after dispose rejects', disposedThrew)

  await new Promise((r) => server.close(r))
}

try {
  await main()
} catch (err) {
  failed++
  console.error('FAIL: uncaught', err && err.stack ? err.stack : err)
}

console.log(`\ncloud.selfcheck: ${passed} pass / ${failed} fail`)
process.exit(failed === 0 ? 0 : 1)
