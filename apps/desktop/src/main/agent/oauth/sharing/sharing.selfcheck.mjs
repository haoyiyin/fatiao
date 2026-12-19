/**
 * Selfcheck: sharing manager + model matching + lifecycle over a real
 * loopback HTTP+WS server, credential-store secret isolation, exact
 * decimal->units math, payout/transfer, IPC & preload wiring.
 *
 * run: node --import tsx apps/desktop/src/main/agent/oauth/sharing/sharing.selfcheck.mjs
 * Requires a WS implementation on the server side: uses Node's built-in
 * client WebSocket and a minimal RFC6455 server implemented here.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { ELIGIBLE_PROVIDER_IDS, matchSharableModels, modelsCanonicallyEqual } from './modelMatcher.ts'
import { SharingManager, usdDecimalToUnits, fatiaoWsUrlFromOrigin } from './sharingManager.ts'

let n = 0
const eq = (a, b, m) => { assert.strictEqual(a, b, m); n++ }
const ok = (v, m) => { assert.ok(v, m); n++ }
const deep = (a, b, m) => { assert.deepStrictEqual(a, b, m); n++ }
async function waitFor(fn, timeout = 4000) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) { if (fn()) return; await new Promise((r) => setTimeout(r, 20)) }
  throw new Error('waitFor timeout')
}

// ── model matching ──
eq(ELIGIBLE_PROVIDER_IDS.length, 9)
ok(ELIGIBLE_PROVIDER_IDS.includes('google-antigravity-acp'))
ok(!ELIGIBLE_PROVIDER_IDS.includes('fatiaoai-oauth'))
deep(matchSharableModels('fatiaoai-oauth', [{ id: 'claude-sonnet-4-6' }], ['claude-sonnet-4.6']), [])
{
  const m = matchSharableModels('claude-oauth', [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }, { id: 'claude-opus-4-6', api: 'anthropic-messages' }], ['claude-sonnet-4.6', { id: 'gpt-5.5', isFree: true }])
  eq(m.length, 1); eq(m[0].catalogModelId, 'claude-sonnet-4.6'); eq(m[0].upstreamModelId, 'claude-sonnet-4-6')
}
ok(modelsCanonicallyEqual('anthropic/claude-sonnet-4.6', 'Claude-Sonnet-4-6'))
ok(!modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-opus-4.6'))
ok(!modelsCanonicallyEqual('claude-sonnet-4.6', 'claude-sonnet-5.5'))
ok(!modelsCanonicallyEqual('gpt-4o', 'gpt-4o-mini'))
// free catalog entries excluded even when listed
deep(matchSharableModels('chatgpt-api', [{ id: 'gpt-5.5' }], [{ id: 'gpt-5.5', priceUsd: 0 }], 'openai-responses'), [])
// display-name fallback for short upstream aliases (DeepSeek)
{
  const m = matchSharableModels('deepseek-oauth', [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', api: 'anthropic-messages' }], ['deepseek-v4.1-flash'])
  eq(m.length, 1)
  eq(m[0].upstreamModelId, 'deepseek-flash')
  eq(m[0].catalogModelId, 'deepseek-v4.1-flash')
  eq(m[0].nativeApi, 'anthropic-messages')
}
// name fallback must not cross tiers/versions or collapse distinct variants
deep(matchSharableModels('deepseek-oauth', [{ id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', api: 'anthropic-messages' }], ['deepseek-v4.1-flash']), [])
deep(matchSharableModels('chatgpt-api', [{ id: 'gpt-5.6-luna-free-auto', name: 'GPT-5.6 Luna' }], ['gpt-5.6-luna']), [])
deep(matchSharableModels('claude-oauth', [{ id: 'claude-sonnet-4.6', name: 'Claude Opus 4.6', api: 'anthropic-messages' }], ['claude-opus-4.6']), [])
// all 9 eligible
{
  const ids = ['claude-oauth', 'chatgpt-api', 'deepseek-oauth', 'minimax-oauth', 'kimi-oauth', 'github-copilot', 'grok-oauth', 'nous-portal', 'google-antigravity-acp']
  for (const id of ids) ok(matchSharableModels(id, [{ id: 'm-1' }], ['m-1']).length === 1, id)
}

// ── decimal math ──
eq(usdDecimalToUnits('1.005'), '100500000')
eq(usdDecimalToUnits('0.000000001'), '0') // sub-unit truncates below half? 1e-9 = 0.1 unit -> 0
eq(usdDecimalToUnits('123456789.12345678'), '12345678912345678')
eq(usdDecimalToUnits('10'), '1000000000')
eq(usdDecimalToUnits('.5'), '50000000')
eq(usdDecimalToUnits('1.999999999'), '200000000') // rounds half-up at 9th digit
eq(usdDecimalToUnits('-1'), null)
eq(usdDecimalToUnits('abc'), null)
eq(usdDecimalToUnits(''), null)
eq(fatiaoWsUrlFromOrigin('https://fatiaoai.com'), 'wss://fatiaoai.com/v2/provider/connect')
eq(fatiaoWsUrlFromOrigin('http://127.0.0.1:9'), 'ws://127.0.0.1:9/v2/provider/connect')

// ── minimal WS server (RFC6455) ──
function sendRaw(socket, text) { try { if (socket.writable) socket.write(encodeFrame(text)) } catch {} }
function wsAccept(key) { return createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') }
function encodeFrame(text) {
  const payload = Buffer.from(text)
  let header
  if (payload.length < 126) { header = Buffer.from([0x81, payload.length]) }
  else if (payload.length < 65536) { header = Buffer.alloc(4); header[0] = 0x81; header[1] = 126; header.writeUInt16BE(payload.length, 2) }
  else { header = Buffer.alloc(10); header[0] = 0x81; header[1] = 127; header.writeBigUInt64BE(BigInt(payload.length), 2) }
  return Buffer.concat([header, payload])
}
function decodeFrames(state, chunk) {
  state.buf = Buffer.concat([state.buf, chunk])
  const frames = []
  for (;;) {
    if (state.buf.length < 2) break
    const b1 = state.buf[0], b2 = state.buf[1]
    const fin = (b1 & 0x80) !== 0, op = b1 & 0x0f, masked = (b2 & 0x80) !== 0
    let len = b2 & 0x7f, off = 2
    if (len === 126) { if (state.buf.length < 4) break; len = state.buf.readUInt16BE(2); off = 4 }
    else if (len === 127) { if (state.buf.length < 10) break; len = Number(state.buf.readBigUInt64BE(2)); off = 10 }
    let mask
    if (masked) { if (state.buf.length < off + 4) break; mask = state.buf.subarray(off, off + 4); off += 4 }
    if (state.buf.length < off + len) break
    let payload = Buffer.from(state.buf.subarray(off, off + len))
    if (masked) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
    state.buf = state.buf.subarray(off + len)
    frames.push({ fin, op, payload })
  }
  return frames
}

const tmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-'))
const store = new Map()
let settings = { enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: 2 }
let accessToken = 'fatiao-access'
const SHARABLE = ['claude-sonnet-4.6', 'gpt-5.5', 'model-m1']
const PROVIDERS = [
  { providerId: 'claude-oauth', displayName: 'Claude', signedIn: true, defaultApi: 'anthropic-messages' },
  { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
  { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' },
  { providerId: 'fatiaoai-oauth', displayName: 'FatiaoAI', signedIn: true, defaultApi: 'openai-completions' },
]
const MODELS = {
  'claude-oauth': [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
  'chatgpt-api': [{ id: 'gpt-5.5', api: 'openai-responses' }, { id: 'MODEL-M1' }],
  'google-antigravity-acp': [{ id: 'MODEL-M1' }],
}

const received = []
let wsAuth = ''
let payoutBody = null, transferBody = null, syncBodies = []
const statusUrls = []
let payoutHistoryRequests = 0
let failPayouts = false
let streamCallCount = 0
const sockets = new Set()

const server = createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString()
    const json = (obj, status = 200) => { const s = JSON.stringify(obj); res.writeHead(status, { 'content-type': 'application/json' }); res.end(s) }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (url.pathname === '/v2/provider/desktop/status') {
      statusUrls.push(req.url)
      return json({ sharableModels: SHARABLE, shareBps: 8000, earnings: { availableUsd: '12.5', minPayoutUsd: '1', settledUsd: '20', committedUsd: '0', bscPayoutsEnabled: true }, transfers: [] })
    }
    if (url.pathname === '/v2/provider/desktop/sync') {
      const parsed = JSON.parse(body || '{}')
      syncBodies.push(parsed)
      return json({ nodePublicId: `fpn_desktop_${parsed.deviceId}`, secret: 'fatiao_node_SECRET123', nodeId: 'node1' })
    }
    if (url.pathname === '/api/bsc/payouts' && req.method === 'GET') {
      payoutHistoryRequests += 1
      if (failPayouts) return json({ error: { code: 'E_DOWN', message: 'payout service down' } }, 503)
      return json({ payouts: [{ id: 'po-hist-1', status: 'completed', asset: 'USDT', chain: 'BSC', destinationAddress: '0xabc', grossUsd: '5', netUsd: '4.9', createdAt: '2026-01-02T00:00:00Z' }] })
    }
    if (url.pathname === '/api/bsc/payouts' && req.method === 'POST') {
      payoutBody = JSON.parse(body)
      if (payoutBody.destination_address === '0xbad') return json({ error: { code: 'E_INVALID_DESTINATION', message: 'bad destination address' } }, 400)
      return json({ payout: { id: 'po1', status: 'pending', asset: 'USDT', chain: 'BSC', destinationAddress: payoutBody.destination_address, grossUsd: '1.005', netUsd: '1.005', createdAt: '2026-01-01T00:00:00Z' }, replayed: false })
    }
    if (url.pathname === '/v2/provider/earnings/transfer-to-balance') {
      transferBody = JSON.parse(body)
      if (transferBody.idempotencyKey === 'idem-bad') return json({ error: { code: 'E_INSUFFICIENT_EARNINGS', message: 'not enough available earnings' } }, 400)
      return json({ transfer: { id: 'tr1', amountUnits: transferBody.amountUnits, amountUsd: '2.5', createdAt: '2026-01-01T00:00:00Z' }, replayed: false, buyerAvailableUsd: '99.00' })
    }
    res.writeHead(404); res.end('{}')
  })
})
server.on('upgrade', (req, socket) => {
  sockets.add(socket)
  wsAuth = req.headers.authorization ?? ''
  eq(req.url, '/v2/provider/connect')
  ok(!req.url.includes('?'), 'no query params on WS url')
  const accept = wsAccept(req.headers['sec-websocket-key'])
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
  const state = { buf: Buffer.alloc(0) }
  socket.on('data', (chunk) => {
    for (const f of decodeFrames(state, chunk)) {
      if (f.op === 8) { socket.end(); return }
      if (f.op === 9) { socket.write(Buffer.from([0x8a, 0x00])); continue }
      if (f.op !== 1) continue
      const text = f.payload.toString()
      received.push(JSON.parse(text))
      const msg = JSON.parse(text)
      if (msg.type === 'provider.hello') {
        // Long interval: any heartbeat observed quickly proves platform.welcome sends one immediately.
        sendRaw(socket, JSON.stringify({ type: 'platform.welcome', heartbeat_interval_ms: 60000 }))
        // request a non-streaming claude turn (openai vendor -> anthropic adapter translation)
        setTimeout(() => sendRaw(socket, JSON.stringify({ type: 'platform.request', request_id: 'req1', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [{ role: 'user', content: 'hi' }], stream: false } })), 30)
        // top-level stream:true with body omitting stream must still stream
        setTimeout(() => sendRaw(socket, JSON.stringify({ type: 'platform.request', request_id: 'req-stream', stream: true, vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [{ role: 'user', content: 'hi stream' }] } })), 60)
        setTimeout(() => sendRaw(socket, JSON.stringify({ type: 'platform.cancel', request_id: 'req-never' })), 70)
      }
    }
  })
  socket.on('close', () => sockets.delete(socket))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

let quotaRefreshed = 0
const mgr = new SharingManager({
  dataRoot: tmp,
  credentialStore: {
    read: async (id) => store.get(id),
    modify: async (id, fn) => { const next = await fn(store.get(id)); if (next) store.set(id, next); return next },
    delete: async (id) => { store.delete(id) },
  },
  origin,
  getAccessToken: async () => ({ accessToken, origin }),
  listProviders: async () => PROVIDERS,
  listAdapterModels: async (id) => MODELS[id] ?? [],
  getCredential: async () => ({ access: 'tok' }),
  refreshFatiaoQuota: async () => { quotaRefreshed++ },
  getSettings: () => settings,
  setSettings: (p) => { settings = { ...settings, ...p, pausedProviders: { ...settings.pausedProviders, ...(p.pausedProviders ?? {}) } }; return settings },
  callAdapter: async (providerId, { path, body }) => {
    const b = JSON.parse(new TextDecoder().decode(body))
    eq(b.model, providerId === 'claude-oauth' ? 'claude-sonnet-4-6' : b.model)
    if (path === '/v1/messages') {
      if (b.stream === true) {
        streamCallCount += 1
        const sse = [
          'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { id: 'msg_s', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, output_tokens: 0 } } }),
          'event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }),
          'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'hello stream' } }),
          'event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 0 }),
          'event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }),
          'event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }),
        ].join('\n\n') + '\n\n'
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(JSON.stringify({ id: 'm', content: [{ type: 'text', text: 'hello' }], usage: { input_tokens: 3, output_tokens: 2 } }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ error: 'unexpected path ' + path }), { status: 500 })
  },
  backoffMs: [10, 20, 30],
})

try {
  const st0 = await mgr.getStatus()
  eq(st0.state, 'paused'); eq(st0.providers.length, 9)
  ok(st0.providers.every((p) => p.state === 'on' || p.state === 'paused'))
  eq(st0.providers.find((p) => p.providerId === 'fatiaoai-oauth'), undefined)

  const st1 = await mgr.setEnabled(true)
  eq(st1.state, 'on')
  eq(mgr.getMappings().length, 4)
  // sync payload: exact keys, object models, dedup + maxConcurrency
  const syncBody = syncBodies[syncBodies.length - 1]
  deep(Object.keys(syncBody).sort(), ['deviceId', 'enabled', 'models', 'rotateCredential'])
  eq(syncBody.enabled, true)
  eq(syncBody.rotateCredential, false)
  eq(syncBody.models.length, 3)
  const sonnetModel = syncBody.models.find((m) => m.modelId === 'claude-sonnet-4.6')
  ok(sonnetModel, 'claude-sonnet model included')
  deep(Object.keys(sonnetModel).sort(), ['maxConcurrency', 'modelId', 'supportsStreaming', 'supportsTools', 'vendors'])
  deep(sonnetModel.vendors, ['openai', 'anthropic'])
  eq(sonnetModel.supportsStreaming, true); eq(sonnetModel.supportsTools, true)
  eq(sonnetModel.maxConcurrency, 2)
  const m1Model = syncBody.models.find((m) => m.modelId === 'model-m1')
  ok(m1Model, 'deduped model-m1 included')
  eq(m1Model.maxConcurrency, 4) // two distinct unpaused adapters * 2
  // status top-level shareBps + payout history fetch
  eq(st1.earnings.shareBps, 8000)
  eq(st1.payouts.length, 1); eq(st1.payouts[0].id, 'po-hist-1')
  ok(payoutHistoryRequests >= 1, 'payout history endpoint called')
  // secret only in credential store
  const nodeCred = store.get('fatiaoai-sharing-node')
  ok(nodeCred && JSON.stringify(nodeCred).includes('fatiao_node_SECRET123'), 'secret in cred store')
  eq(nodeCred.extra.nodePublicId, `fpn_desktop_${settings.deviceId}`)
  ok(!JSON.stringify(settings).includes('fatiao_node_'), 'secret NOT in settings')
  ok(!JSON.stringify(st1).includes('fatiao_node_') && !JSON.stringify(st1).includes('fatiao-access'), 'secret NOT in DTO')

  await waitFor(() => received.some((m) => m.type === 'provider.hello'))
  const hello = received.find((m) => m.type === 'provider.hello')
  eq(hello.protocol_version, '1')
  ok(hello.node_public_id.startsWith('fpn_desktop_'), 'hello uses canonical fpn_desktop node_public_id')
  eq(hello.node_public_id, `fpn_desktop_${settings.deviceId}`)
  eq(wsAuth, 'Bearer fatiao_node_SECRET123')
  await waitFor(() => received.some((m) => m.type === 'provider.heartbeat'))
  const hb = received.find((m) => m.type === 'provider.heartbeat')
  eq(hb.sequence, 1); eq(hb.accepting_sessions, true)
  await waitFor(() => received.some((m) => m.type === 'provider.response'))
  const resp = received.find((m) => m.type === 'provider.response')
  eq(resp.usage.input_tokens, 3); eq(resp.body.choices[0].message.content, 'hello')
  deep(Object.keys(resp).sort(), ['body', 'request_id', 'type', 'usage'])

  // top-level stream:true + body omitting stream => streaming chunk + done frames
  await waitFor(() => received.some((m) => m.type === 'provider.done' && m.request_id === 'req-stream'))
  ok(received.some((m) => m.type === 'provider.chunk' && m.request_id === 'req-stream' && typeof m.data === 'string'), 'stream chunk emitted')
  const streamDone = received.find((m) => m.type === 'provider.done' && m.request_id === 'req-stream')
  deep(Object.keys(streamDone).sort(), ['request_id', 'type', 'usage'])
  ok(!received.some((m) => m.type === 'provider.response' && m.request_id === 'req-stream'), 'no response frame for stream')
  ok(streamCallCount >= 1, 'upstream called with stream')

  // resync while WS open: sync + heartbeat, NEVER a second provider.hello
  const helloBefore = received.filter((m) => m.type === 'provider.hello').length
  const hbBefore = received.filter((m) => m.type === 'provider.heartbeat').length
  const syncBefore = syncBodies.length
  await mgr.resyncProviders()
  await waitFor(() => received.filter((m) => m.type === 'provider.heartbeat').length > hbBefore)
  eq(received.filter((m) => m.type === 'provider.hello').length, helloBefore)
  ok(syncBodies.length > syncBefore, 'resync calls sync')

  // payout history fail-soft keeps previous payouts
  failPayouts = true
  const stFailSoft = await mgr.getStatus({ refresh: true })
  eq(stFailSoft.payouts.length, 1); eq(stFailSoft.payouts[0].id, 'po-hist-1')
  failPayouts = false

  // pause claude -> new dispatch refused immediately, state strictly paused
  const st2 = await mgr.setProviderPaused('claude-oauth', true)
  eq(st2.providers.find((p) => p.providerId === 'claude-oauth').state, 'paused')
  eq(statusUrls[statusUrls.length - 1], `/v2/provider/desktop/status?deviceId=${encodeURIComponent(settings.deviceId)}`)
  const pausedSync = syncBodies[syncBodies.length - 1]
  ok(!pausedSync.models.some((m) => m.modelId === 'claude-sonnet-4.6'), 'paused provider model excluded from sync')
  const before = received.filter((m) => m.type === 'provider.response').length
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-paused', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-paused'))
  eq(received.filter((m) => m.type === 'provider.response').length, before)

  // unpausing one provider while master off turns master on, others paused
  await mgr.setEnabled(false)
  const st3 = await mgr.setProviderPaused('chatgpt-api', false)
  eq(st3.enabled, true)
  eq(st3.providers.find((p) => p.providerId === 'chatgpt-api').state, 'on')
  eq(st3.providers.find((p) => p.providerId === 'claude-oauth').state, 'paused')

  // fatiaoai-oauth pause rejected
  let threw = false
  try { await mgr.setProviderPaused('fatiaoai-oauth', true) } catch { threw = true }
  ok(threw)

  // payout + transfer exact wire bodies and math
  const po = await mgr.requestPayout({ amountUsd: '1.005', destinationAddress: '0xabc', idempotencyKey: 'idem-1' })
  deep(Object.keys(payoutBody).sort(), ['destination_address', 'gross_units', 'idempotency_key'])
  eq(payoutBody.gross_units, '100500000'); eq(payoutBody.destination_address, '0xabc'); eq(payoutBody.idempotency_key, 'idem-1')
  eq(po.payout.id, 'po1'); eq(po.status.state, 'on')
  const tr = await mgr.transferToBalance({ amountUsd: '2.5', idempotencyKey: 'idem-2' })
  deep(Object.keys(transferBody).sort(), ['amountUnits', 'idempotencyKey'])
  eq(transferBody.amountUnits, '250000000'); eq(transferBody.idempotencyKey, 'idem-2')
  eq(tr.transfer.amountUnits, '250000000'); eq(tr.buyerAvailableUsd, '99.00'); eq(quotaRefreshed, 1)

  // backend error code/message preserved and sanitized
  let payoutErr = ''
  try { await mgr.requestPayout({ amountUsd: '1', destinationAddress: '0xbad', idempotencyKey: 'idem-bad' }) } catch (e) { payoutErr = String(e?.message ?? e) }
  ok(payoutErr.includes('E_INVALID_DESTINATION') && payoutErr.includes('bad destination address'), 'payout backend error surfaced: ' + payoutErr)
  let transferErr = ''
  try { await mgr.transferToBalance({ amountUsd: '1', idempotencyKey: 'idem-bad' }) } catch (e) { transferErr = String(e?.message ?? e) }
  ok(transferErr.includes('E_INSUFFICIENT_EARNINGS') && transferErr.includes('not enough available earnings'), 'transfer backend error surfaced: ' + transferErr)

  // graceful drain closes WS
  await mgr.stopAndDrain(500)
  eq(mgr.isConnected(), false)
  const disabledSync = syncBodies.find((b) => b.enabled === false)
  ok(disabledSync, 'drain syncs enabled:false')
  deep(disabledSync.models, [])

  // signed-out getStatus clears cached status and skips network calls
  accessToken = ''
  const statusCountBefore = statusUrls.length
  const payoutsCountBefore = payoutHistoryRequests
  const stOut = await mgr.getStatus({ refresh: true })
  eq(stOut.fatiaoSignedIn, false)
  eq(stOut.earnings, null)
  deep(stOut.payouts, [])
  deep(stOut.transfers, [])
  eq(stOut.error, undefined)
  eq(statusUrls.length, statusCountBefore)
  eq(payoutHistoryRequests, payoutsCountBefore)
  accessToken = 'fatiao-access'

  // settings roundtrip via real store module (secret never persisted)
  const { setSettingsDataRoot, getSharingSettings, setSharingSettings } = await import('../../../settings/store.ts')
  setSettingsDataRoot(tmp)
  setSharingSettings({ enabled: true, pausedProviders: { 'claude-oauth': true } })
  const raw = readFileSync(join(tmp, 'settings.json'), 'utf8')
  ok(!raw.includes('fatiao_node_'))
  eq(getSharingSettings().pausedProviders['claude-oauth'], true)
  ok(existsSync(join(tmp, 'settings.json')))

  // IPC + preload wiring (source pins)
  const ipcSrc = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  for (const ch of ['modelAuth:sharingGetStatus', 'modelAuth:sharingSetEnabled', 'modelAuth:sharingSetProviderPaused', 'modelAuth:sharingRequestPayout', 'modelAuth:sharingTransferToBalance']) ok(ipcSrc.includes(`'${ch}'`), ch)
  const preloadSrc = readFileSync(new URL('../../../../preload/index.ts', import.meta.url), 'utf8')
  for (const m of ['modelAuthSharingGetStatus', 'modelAuthSharingSetEnabled', 'modelAuthSharingSetProviderPaused', 'modelAuthSharingRequestPayout', 'modelAuthSharingTransferToBalance']) ok(preloadSrc.includes(m), m)
  ok(preloadSrc.includes("'modelAuth:sharingGetStatus'"))
} finally {
  await mgr.stopAndDrain(200).catch(() => {})
  for (const s of sockets) { try { s.destroy() } catch {} }
  await new Promise((r) => server.close(r))
  rmSync(tmp, { recursive: true, force: true })
}
console.log(`sharing.selfcheck: ${n} assertions passed`)
