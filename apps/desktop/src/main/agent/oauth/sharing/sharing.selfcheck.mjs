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
import { mkdtempSync, rmSync, readFileSync, existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { ELIGIBLE_PROVIDER_IDS, isEligibleProviderId, matchSharableModels, modelsCanonicallyEqual } from './modelMatcher.ts'
import { SharingManager, DesktopSyncError, usdDecimalToUnits, unitsToUsd8, fatiaoWsUrlFromOrigin, maskAccountLabel, DEFAULT_MIN_GIFT_CARD_UNITS, DEFAULT_MIN_GIFT_CARD_USD } from './sharingManager.ts'
import { buildReportedQuota, reportedQuotaSignature } from './quotaReport.ts'
import { createGrokOAuthAdapter, getGrokClientVersion, setGrokClientVersion, GROK_CLI_VERSION } from '../providers/grok.ts'
import { CHATGPT_AUTO_PROBE_INTERVAL_MS, CHATGPT_PROBE_COOLDOWN_MS, DEFAULT_PROVIDER_MAX_CONCURRENCY, DEFAULT_PROVIDER_MAX_RPM, DEEPSEEK_DEFAULT_MAX_CONCURRENCY, DEEPSEEK_DEFAULT_MAX_RPM, DEEPSEEK_MAX_PROVIDER_CONCURRENCY, DEEPSEEK_MAX_PROVIDER_RPM, MAX_PROVIDER_MAX_CONCURRENCY, MAX_PROVIDER_MAX_RPM, providerLimitBounds } from './types.ts'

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
eq(ELIGIBLE_PROVIDER_IDS.length, 7)
deep(
  [...ELIGIBLE_PROVIDER_IDS].sort(),
  ['chatgpt-api', 'deepseek-oauth', 'google-antigravity-acp', 'grok-oauth', 'kimi-oauth', 'minimax-oauth', 'omp-pass'],
)
ok(!ELIGIBLE_PROVIDER_IDS.includes('fatiaoai-oauth'))
ok(!isEligibleProviderId('claude-oauth'), 'claude-oauth is no longer eligible')
deep(matchSharableModels('claude-oauth', [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }], ['claude-sonnet-4.6']), [])
deep(matchSharableModels('fatiaoai-oauth', [{ id: 'claude-sonnet-4-6' }], ['claude-sonnet-4.6']), [])
{
  const m = matchSharableModels('deepseek-oauth', [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }, { id: 'claude-opus-4-6', api: 'anthropic-messages' }], ['claude-sonnet-4.6', { id: 'gpt-5.5', isFree: true }])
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
deep(matchSharableModels('deepseek-oauth', [{ id: 'claude-sonnet-4.6', name: 'Claude Opus 4.6', api: 'anthropic-messages' }], ['claude-opus-4.6']), [])
// omp-pass `<vendor>/<model>` ids strip vendor prefixes through canonical matching
{
  const m = matchSharableModels(
    'omp-pass',
    [
      { id: 'anthropic/claude-opus-5-5', api: 'anthropic-messages' },
      { id: 'openai/gpt-6.3-astra', api: 'openai-completions' },
      { id: 'deepseek/deepseek-v4.1-flash', api: 'anthropic-messages' },
    ],
    ['claude-opus-5-5', 'gpt-6.3-astra', 'deepseek-v4.1-flash'],
  )
  eq(m.length, 3)
  eq(m.find((x) => x.upstreamModelId === 'anthropic/claude-opus-5-5')?.catalogModelId, 'claude-opus-5-5')
  eq(m.find((x) => x.upstreamModelId === 'openai/gpt-6.3-astra')?.catalogModelId, 'gpt-6.3-astra')
  eq(m.find((x) => x.upstreamModelId === 'deepseek/deepseek-v4.1-flash')?.catalogModelId, 'deepseek-v4.1-flash')
}
// grok-oauth: vendor prefixes normalize cleanly while distinct variants stay distinct (#65)
{
  for (const id of ['grok-4.7', 'grok-4-7', 'xai/grok-4.7', 'x-ai/grok-4.7']) {
    const m = matchSharableModels('grok-oauth', [{ id, api: 'openai-responses' }], ['grok-4.7'])
    eq(m.length, 1, `grok-oauth maps ${id}`)
    eq(m[0].catalogModelId, 'grok-4.7', `${id} normalizes to grok-4.7`)
    eq(m[0].nativeApi, 'openai-responses', `${id} keeps openai-responses`)
  }
  deep(matchSharableModels('grok-oauth', [{ id: 'grok-4.7-build-fast', api: 'openai-responses' }], ['grok-4.7']), [], 'grok-4.7-build-fast must not collapse onto grok-4.7')
  deep(matchSharableModels('grok-oauth', [{ id: 'grok-4.7-build-fast', name: 'Grok 4.7', api: 'openai-responses' }], ['grok-4.7']), [], 'grok-4.7-build-fast name fallback must not collapse onto grok-4.7')
}

// #69: Kimi & MiniMax canonical matching with vendor prefixes and distinct variants
{
  const kimCatalog = ['kimi-k3.1-pro']
  for (const id of ['k3.1-pro', 'kimi-k3.1-pro', 'moonshot/k3.1-pro', 'moonshot/kimi-k3.1-pro', 'moonshotai/kimi-k3.1-pro']) {
    const m = matchSharableModels('kimi-oauth', [{ id, api: 'openai-completions' }], kimCatalog)
    eq(m.length, 1, `kimi-oauth maps ${id}`)
    eq(m[0].catalogModelId, 'kimi-k3.1-pro', `${id} normalizes to kimi-k3.1-pro`)
    eq(m[0].upstreamModelId, id, `${id} keeps upstream id`)
    eq(m[0].nativeApi, 'openai-completions', `${id} keeps openai-completions`)
  }
  for (const id of ['k3.1-pro-highspeed', 'kimi-for-coding', 'k3', 'k3-256k']) {
    deep(matchSharableModels('kimi-oauth', [{ id, api: 'openai-completions' }], kimCatalog), [], `${id} must not collapse onto kimi-k3.1-pro`)
  }
  const mmCatalog = ['minimax-m4']
  for (const id of ['MiniMax-M4', 'minimax-m4', 'minimax/MiniMax-M4', 'minimax/minimax-m4']) {
    const m = matchSharableModels('minimax-oauth', [{ id, api: 'anthropic-messages' }], mmCatalog)
    eq(m.length, 1, `minimax-oauth maps ${id}`)
    eq(m[0].catalogModelId, 'minimax-m4', `${id} normalizes to minimax-m4`)
    eq(m[0].upstreamModelId, id, `${id} keeps upstream id`)
    eq(m[0].nativeApi, 'anthropic-messages', `${id} keeps anthropic-messages`)
  }
  for (const id of ['MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3']) {
    deep(matchSharableModels('minimax-oauth', [{ id, api: 'anthropic-messages' }], mmCatalog), [], `${id} must not collapse onto minimax-m4`)
  }
}

// #53: Antigravity effort-suffixed upstream ids map to canonical base catalog entries
{
  const catalog = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'claude-opus-5-5', 'claude-sonnet-5-5']
  const variants = [
    { id: 'gemini-4-neon-xhigh' },
    { id: 'gemini-4-neon-low' },
    { id: 'gemini-4-neon-high' },
    { id: 'gemini-4-neon-medium' },
  ]
  const m = matchSharableModels('google-antigravity-acp', variants, catalog)
  eq(m.length, 1)
  eq(m[0].catalogModelId, 'gemini-4-neon')
  eq(m[0].upstreamModelId, 'gemini-4-neon-medium')
  const reversed = matchSharableModels('google-antigravity-acp', [...variants].reverse(), catalog)
  eq(reversed[0].upstreamModelId, 'gemini-4-neon-medium', 'effort selection is input-order independent')
  // exact un-suffixed wins over all effort variants
  const exact = matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-medium' }, { id: 'gemini-4-neon' }], catalog)
  eq(exact[0].upstreamModelId, 'gemini-4-neon')
  // priority: medium > high > low > xhigh
  eq(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-low' }, { id: 'gemini-4-neon-high' }], catalog)[0].upstreamModelId, 'gemini-4-neon-high')
  eq(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-xhigh' }, { id: 'gemini-4-neon-low' }], catalog)[0].upstreamModelId, 'gemini-4-neon-low')
  // gemini-helium: minimal suffix matches base and ranks below all other efforts
  {
    const heliumCatalog = ['gemini-helium']
    const minimal = matchSharableModels('google-antigravity-acp', [{ id: 'gemini-helium-minimal' }], heliumCatalog)
    eq(minimal.length, 1, 'gemini-helium-minimal matches gemini-helium')
    eq(minimal[0].catalogModelId, 'gemini-helium')
    eq(minimal[0].upstreamModelId, 'gemini-helium-minimal')
    for (const effort of ['xhigh', 'low', 'high', 'medium']) {
      eq(
        matchSharableModels('google-antigravity-acp', [{ id: 'gemini-helium-minimal' }, { id: `gemini-helium-${effort}` }], heliumCatalog)[0].upstreamModelId,
        `gemini-helium-${effort}`,
        `gemini-helium-${effort} ranks above minimal`,
      )
    }
  }
  // Claude variants keep exact tier/version and chosen upstream id
  const claude = matchSharableModels('google-antigravity-acp', [{ id: 'claude-sonnet-5-5-high' }, { id: 'claude-opus-5-5-medium' }], catalog)
  eq(claude.find((x) => x.catalogModelId === 'claude-sonnet-5-5')?.upstreamModelId, 'claude-sonnet-5-5-high')
  eq(claude.find((x) => x.catalogModelId === 'claude-opus-5-5')?.upstreamModelId, 'claude-opus-5-5-medium')
  // never cross-map tiers/versions
  deep(matchSharableModels('google-antigravity-acp', [{ id: 'claude-sonnet-5-5-high' }], ['claude-opus-5-5']), [])
  deep(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-high' }], ['gemini-4-carbon']), [])
  // distinct variants / date-pinned ids never collapse onto the base model
  deep(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-preview' }], ['gemini-4-neon']), [])
  deep(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-free' }], ['gemini-4-neon']), [])
  deep(matchSharableModels('google-antigravity-acp', [{ id: 'gemini-4-neon-20260101' }], ['gemini-4-neon']), [])
  // effort stripping is Antigravity-only
  deep(matchSharableModels('chatgpt-api', [{ id: 'gpt-5.5-medium' }], ['gpt-5.5']), [])
  // live `agy models` style full list picks one deterministic variant per base model
  const full = matchSharableModels(
    'google-antigravity-acp',
    [
      ...['gemini-4-neon-low', 'gemini-4-neon-medium', 'gemini-4-neon-high', 'gemini-4-neon-xhigh'],
      ...['gemini-4-carbon-low', 'gemini-4-carbon-medium', 'gemini-4-carbon-high'],
      ...['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-xhigh'],
      ...['claude-opus-5-5-low', 'claude-opus-5-5-medium', 'claude-opus-5-5-high'],
      ...['claude-sonnet-5-5-low', 'claude-sonnet-5-5-medium', 'claude-sonnet-5-5-high'],
    ].map((id) => ({ id })),
    catalog,
  )
  eq(full.length, 5)
  eq(full.find((x) => x.catalogModelId === 'gemini-4-carbon')?.upstreamModelId, 'gemini-4-carbon-medium')
  eq(full.find((x) => x.catalogModelId === 'gemini-4-hydrogen')?.upstreamModelId, 'gemini-4-hydrogen-medium')
}

// exactly the 7 eligible providers may map; former providers are excluded
{
  const ids = ['chatgpt-api', 'google-antigravity-acp', 'deepseek-oauth', 'omp-pass', 'grok-oauth', 'kimi-oauth', 'minimax-oauth']
  for (const id of ids) {
    ok(isEligibleProviderId(id), id)
    ok(matchSharableModels(id, [{ id: 'm-1' }], ['m-1']).length === 1, id)
  }
  const excluded = ['claude-oauth', 'github-copilot', 'nous-portal', 'fatiaoai-oauth']
  for (const id of excluded) {
    ok(!ELIGIBLE_PROVIDER_IDS.includes(id), `not eligible: ${id}`)
    deep(matchSharableModels(id, [{ id: 'm-1' }], ['m-1']), [], `excluded mapping: ${id}`)
  }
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
eq(DEFAULT_MIN_GIFT_CARD_UNITS, 500_000_000n)
eq(DEFAULT_MIN_GIFT_CARD_USD, '5.00000000')
eq(unitsToUsd8('500000000'), '5.00000000')
eq(unitsToUsd8('1000000'), '0.01000000')
eq(unitsToUsd8('0'), '0.00000000')
eq(unitsToUsd8('123456789'), '1.23456789')
eq(unitsToUsd8('bad'), null)
eq(unitsToUsd8('-1'), null)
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
let settings = { enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY, providerLimits: {} }
let accessToken = 'fatiao-access'
let nowMs = Date.now()
let claudeGate = null
let passiveResponder = null
let probeCalls = 0
let probeResult = { downgraded: false, requestedModel: 'gpt-5.5' }
let protocolConfig = null
const force403 = new Set()
const SHARABLE = ['claude-sonnet-4.6', 'gpt-5.5', 'model-m1']
const PROVIDERS = [
  { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
  { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
  { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' },
  { providerId: 'fatiaoai-oauth', displayName: 'FatiaoAI', signedIn: true, defaultApi: 'openai-completions' },
]
const MODELS = {
  'deepseek-oauth': [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
  'chatgpt-api': [{ id: 'gpt-5.5', api: 'openai-responses' }, { id: 'MODEL-M1' }],
  'google-antigravity-acp': [{ id: 'MODEL-M1' }],
}

const received = []
let wsAuth = ''
let payoutBody = null, transferBody = null, syncBodies = []
let setPayoutAddressBody = null
let sendPayoutCodeBody = null
let payoutAddressState = '0xabc'
let payoutAddressUpdatedAtState = '2026-01-03T00:00:00.000Z'
let boundEmailState = 'owner@example.com'
let emailBoundState = true
let emailNewlyBoundState = false
let giftCardCreateBody = null
let giftCardCreateCalls = 0
let giftCardDeletePath = null
let giftCardListCalls = 0
let giftCardStatus = 'active'
let statusGiftCardLimits = { minGiftCardUnits: '500000000', minGiftCardUsd: '5.00000000' }
let listGiftCardLimits = { minAmountUnits: '500000000', minAmountUsd: '5.00000000', maxActive: 50 }
const giftCardId = '123e4567-e89b-12d3-a456-426614174000'
const giftCardCode = 'FTGC-AAAA-BBBB-CCCC-DDDD'
const giftCardItem = () => ({ id: giftCardId, code: giftCardStatus === 'active' ? giftCardCode : null, codePrefix: 'FTGC-AAAA', amountUnits: '1000000', amountUsd: '0.01000000', status: giftCardStatus, note: null, createdAt: '2026-01-01T00:00:00Z', redeemedAt: null, voidedAt: giftCardStatus === 'voided' ? '2026-01-02T00:00:00Z' : null })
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
      return json({ sharableModels: SHARABLE, shareBps: 8000, earnings: { availableUsd: '12.5', minPayoutUsd: '1', settledUsd: '20', committedUsd: '0', bscPayoutsEnabled: true, ...statusGiftCardLimits, maxActiveGiftCards: 50, activeGiftCardCount: giftCardStatus === 'active' ? 1 : 0 }, giftCards: [giftCardItem()], transfers: [] })
    }
    if (url.pathname === '/v2/provider/gift-cards' && req.method === 'GET') {
      giftCardListCalls++
      return json({ giftCards: [giftCardItem()], activeCount: giftCardStatus === 'active' ? 1 : 0, ...listGiftCardLimits })
    }
    if (url.pathname === '/v2/provider/gift-cards' && req.method === 'POST') {
      giftCardCreateCalls++
      giftCardCreateBody = JSON.parse(body)
      const amountUnits = String(giftCardCreateBody.amountUnits ?? giftCardItem().amountUnits)
      const amountUsd = unitsToUsd8(amountUnits) ?? giftCardItem().amountUsd
      return json({ giftCard: { ...giftCardItem(), amountUnits, amountUsd }, replayed: false, earnings: { settledUsd: '20', committedUsd: '0', availableUsd: '12.49', availableUnits: '1249000000' } }, 201)
    }
    if (url.pathname.startsWith('/v2/provider/gift-cards/') && req.method === 'DELETE') {
      giftCardDeletePath = url.pathname
      giftCardStatus = 'voided'
      return json({ giftCard: giftCardItem(), refundedUnits: '1000000', refundedUsd: '0.01000000', replayed: false, earnings: { settledUsd: '20', committedUsd: '0', availableUsd: '12.5', availableUnits: '1250000000' } })
    }
    if (url.pathname === '/v2/provider/desktop/sync') {
      const parsed = JSON.parse(body || '{}')
      syncBodies.push(parsed)
      return json({ nodePublicId: `fpn_desktop_${parsed.deviceId}`, secret: 'fatiao_node_SECRET123', nodeId: 'node1' })
    }
    if (url.pathname === '/api/bsc/payout-address/code' && req.method === 'POST') {
      sendPayoutCodeBody = JSON.parse(body)
      if (sendPayoutCodeBody.email === 'bad@example.com') {
        return json({ error: { code: 'E_INVALID_EMAIL', message: 'bad email address' } }, 400)
      }
      const email = sendPayoutCodeBody.email || boundEmailState || 'owner@example.com'
      return json({ ok: true, sent: true, email, willBindEmail: Boolean(sendPayoutCodeBody.email) || !emailBoundState, cooldownSeconds: 45 })
    }
    if (url.pathname === '/api/bsc/payout-address' && req.method === 'PUT') {
      setPayoutAddressBody = JSON.parse(body)
      if (setPayoutAddressBody.destination_address === '0xbad') {
        return json({ error: { code: 'E_INVALID_DESTINATION', message: 'bad destination address' } }, 400)
      }
      if (setPayoutAddressBody.code === '000000') {
        return json({ error: { code: 'E_INVALID_CODE', message: 'invalid verification code' } }, 400)
      }
      payoutAddressState = setPayoutAddressBody.destination_address
      payoutAddressUpdatedAtState = '2026-01-04T00:00:00.000Z'
      emailNewlyBoundState = false
      if (setPayoutAddressBody.email) {
        boundEmailState = setPayoutAddressBody.email
        emailBoundState = true
        emailNewlyBoundState = true
      }
      return json({
        payoutAddress: payoutAddressState,
        payoutAddressUpdatedAt: payoutAddressUpdatedAtState,
        boundEmail: boundEmailState,
        emailBound: emailBoundState,
        emailNewlyBound: emailNewlyBoundState,
      })
    }
    if (url.pathname === '/api/bsc/payouts' && req.method === 'GET') {
      payoutHistoryRequests += 1
      if (failPayouts) return json({ error: { code: 'E_DOWN', message: 'payout service down' } }, 503)
      return json({ availableUnits: '0', availableUsd: '0', committedUnits: '0', minimumGrossUnits: '0', payoutAddress: payoutAddressState, payoutAddressUpdatedAt: payoutAddressUpdatedAtState, boundEmail: boundEmailState, emailBound: emailBoundState, payouts: [{ id: 'po-hist-1', status: 'completed', asset: 'USDT', chain: 'BSC', destinationAddress: '0xabc', grossUsd: '5', netUsd: '4.9', createdAt: '2026-01-02T00:00:00Z' }] })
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
        sendRaw(socket, JSON.stringify({ type: 'platform.welcome', heartbeat_interval_ms: 60000, protocol_config: { codex_client_version: '1.2.3', claude_client_version: '2.3.4', omp_client_version: '3.4.5', grok_client_version: '4.5.6' } }))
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
  clientVersion: '1.2.3-test',
  clientPlatform: 'test-linux-x64',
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
  nowFn: () => nowMs,
  runChatgptProbe: async () => { probeCalls += 1; return probeResult },
  onProtocolConfig: (cfg) => { protocolConfig = cfg },
  onPassiveResponse: async (providerId, res) => {
    if (typeof passiveResponder === 'function') return await passiveResponder(providerId, res)
    return null
  },
  callAdapter: async (providerId, { path, body }) => {
    const b = JSON.parse(new TextDecoder().decode(body))
    eq(b.model, providerId === 'deepseek-oauth' ? 'claude-sonnet-4-6' : b.model)
    if (force403.has(providerId)) return new Response('{}', { status: 403, headers: { 'content-type': 'application/json' } })
    if (claudeGate && providerId === 'deepseek-oauth') {
      const gate = claudeGate
      if (!gate.started) { gate.started = true; await gate.promise }
    }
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
  eq(st0.state, 'paused'); eq(st0.providers.length, 7)
  ok(st0.giftCards?.[0]?.code === giftCardCode, 'active gift card code is preserved')
  eq(st0.earnings?.minGiftCardUnits, '500000000')
  eq(st0.earnings?.minGiftCardUsd, '5.00000000')
  eq(st0.earnings?.maxActiveGiftCards, 50)
  eq(st0.earnings?.activeGiftCardCount, 1)
  const listed = await mgr.listGiftCards()
  eq(listed.activeCount, 1)
  eq(listed.minAmountUnits, '500000000')
  eq(listed.minAmountUsd, '5.00000000')
  eq(listed.maxActive, 50)
  eq(listed.status.earnings?.minGiftCardUnits, '500000000')
  eq(listed.status.earnings?.minGiftCardUsd, '5.00000000')
  ok(giftCardListCalls >= 1)
  const postCallsBeforeCreate = giftCardCreateCalls
  const created = await mgr.createGiftCard({ amountUsd: '5.00', note: ' hello ', idempotencyKey: 'gift-idem' })
  deep(giftCardCreateBody, { amountUnits: '500000000', idempotencyKey: 'gift-idem', note: 'hello' })
  eq(giftCardCreateCalls, postCallsBeforeCreate + 1)
  eq(created.giftCard.id, giftCardId)
  eq(created.giftCard.amountUnits, '500000000')
  eq(created.giftCard.amountUsd, '5.00000000')
  const postCallsAfterCreate = giftCardCreateCalls
  await assert.rejects(() => mgr.createGiftCard({ amountUsd: '4.99' }), /Invalid gift card amount/)
  eq(giftCardCreateCalls, postCallsAfterCreate, 'below-minimum amount is rejected before any POST')

  // 1) Omitted status/gift-card limit fields fall back to the $5.00 defaults
  statusGiftCardLimits = {}
  listGiftCardLimits = {}
  const omittedTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-gift-default-'))
  try {
    const omittedMgr = new SharingManager({
      dataRoot: omittedTmp,
      credentialStore: {
        read: async () => undefined,
        modify: async (_id, fn) => { const next = await fn(undefined); return next },
        delete: async () => {},
      },
      origin,
      getAccessToken: async () => ({ accessToken, origin }),
      listProviders: async () => PROVIDERS,
      listAdapterModels: async (id) => MODELS[id] ?? [],
      getCredential: async () => ({ access: 'tok' }),
      getSettings: () => settings,
      setSettings: (p) => { settings = { ...settings, ...p }; return settings },
      backoffMs: [10, 20, 30],
    })
    const stOmitted = await omittedMgr.getStatus()
    eq(stOmitted.earnings?.minGiftCardUnits, undefined)
    eq(stOmitted.earnings?.minGiftCardUsd, undefined)
    const listOmitted = await omittedMgr.listGiftCards()
    eq(listOmitted.minAmountUnits, '500000000')
    eq(listOmitted.minAmountUsd, '5.00000000')
    eq(listOmitted.status.earnings?.minGiftCardUnits, '500000000')
    eq(listOmitted.status.earnings?.minGiftCardUsd, '5.00000000')
    const omittedPostCalls = giftCardCreateCalls
    await assert.rejects(() => omittedMgr.createGiftCard({ amountUsd: '4.99' }), /Invalid gift card amount/)
    eq(giftCardCreateCalls, omittedPostCalls, 'omitted-limit fallback still rejects $4.99 before POST')
  } finally {
    rmSync(omittedTmp, { recursive: true, force: true })
  }
  statusGiftCardLimits = { minGiftCardUnits: '500000000', minGiftCardUsd: '5.00000000' }
  listGiftCardLimits = { minAmountUnits: '500000000', minAmountUsd: '5.00000000', maxActive: 50 }

  // 2) Dynamic gift-card list limits propagate into cached earnings and create floor
  listGiftCardLimits = { minAmountUnits: '750000000', minAmountUsd: '7.50000000', maxActive: 25 }
  const listedDynamic = await mgr.listGiftCards()
  eq(listedDynamic.minAmountUnits, '750000000')
  eq(listedDynamic.minAmountUsd, '7.50000000')
  eq(listedDynamic.maxActive, 25)
  eq(listedDynamic.status.earnings?.minGiftCardUnits, '750000000')
  eq(listedDynamic.status.earnings?.minGiftCardUsd, '7.50000000')
  eq(listedDynamic.status.earnings?.maxActiveGiftCards, 25)
  const dynamicPostCalls = giftCardCreateCalls
  await assert.rejects(() => mgr.createGiftCard({ amountUsd: '7.49' }), /Invalid gift card amount/)
  eq(giftCardCreateCalls, dynamicPostCalls, 'dynamic floor rejects $7.49 before POST')
  const createdDynamic = await mgr.createGiftCard({ amountUsd: '7.50', idempotencyKey: 'gift-dyn' })
  eq(giftCardCreateBody.amountUnits, '750000000')
  eq(createdDynamic.giftCard.amountUnits, '750000000')
  eq(createdDynamic.giftCard.amountUsd, '7.50000000')
  listGiftCardLimits = { minAmountUnits: '500000000', minAmountUsd: '5.00000000', maxActive: 50 }
  statusGiftCardLimits = { minGiftCardUnits: '500000000', minGiftCardUsd: '5.00000000' }
  await mgr.listGiftCards()

  // 3) Pre-existing historical < $5.00 gift cards remain deletable/refundable
  giftCardStatus = 'active'
  eq(giftCardItem().amountUnits, '1000000')
  eq(giftCardItem().amountUsd, '0.01000000')
  const deleted = await mgr.deleteGiftCard({ id: giftCardId })
  eq(giftCardDeletePath, `/v2/provider/gift-cards/${giftCardId}`)
  eq(deleted.giftCard.status, 'voided')
  eq(deleted.refundedUnits, '1000000')
  eq(deleted.refundedUsd, '0.01000000')
  ok(deleted.status.giftCards?.[0]?.code == null, 'voided card does not expose plaintext code')
  giftCardStatus = 'active'
  ok(st0.providers.every((p) => p.state === 'on' || p.state === 'paused'))
  for (const providerId of ELIGIBLE_PROVIDER_IDS) {
    const limits = mgr.getProviderLimits(providerId)
    if (providerId === 'google-antigravity-acp') {
      eq(limits.maxConcurrency, 5, 'google-antigravity-acp default maxConcurrency is 5')
      eq(limits.maxRpm, 30, 'google-antigravity-acp default maxRpm is 30')
    } else if (providerId === 'deepseek-oauth') {
      eq(limits.maxConcurrency, DEEPSEEK_DEFAULT_MAX_CONCURRENCY, 'deepseek-oauth default maxConcurrency is 500')
      eq(limits.maxRpm, DEEPSEEK_DEFAULT_MAX_RPM, 'deepseek-oauth default maxRpm is 2000')
    } else {
      eq(limits.maxConcurrency, DEFAULT_PROVIDER_MAX_CONCURRENCY, `${providerId} default maxConcurrency is 3`)
      eq(limits.maxRpm, DEFAULT_PROVIDER_MAX_RPM, `${providerId} default maxRpm is 20`)
    }
  }
  deep(providerLimitBounds('deepseek-oauth'), {
    minConcurrency: 1,
    maxConcurrency: DEEPSEEK_MAX_PROVIDER_CONCURRENCY,
    minRpm: 1,
    maxRpm: DEEPSEEK_MAX_PROVIDER_RPM,
  }, 'deepseek-oauth bounds are 1..500 / 1..2000')
  deep(providerLimitBounds('chatgpt-api'), {
    minConcurrency: 1,
    maxConcurrency: MAX_PROVIDER_MAX_CONCURRENCY,
    minRpm: 1,
    maxRpm: MAX_PROVIDER_MAX_RPM,
  }, 'non-deepseek bounds stay 1..16 / 1..120')
  ok(st0.providers.every((p) => {
    if (p.providerId === 'google-antigravity-acp') {
      return p.maxConcurrency === 5 && p.maxRpm === 30 && p.maxConcurrencyLimit === 16 && p.maxRpmLimit === 120
    }
    if (p.providerId === 'deepseek-oauth') {
      return p.maxConcurrency === DEEPSEEK_DEFAULT_MAX_CONCURRENCY && p.maxRpm === DEEPSEEK_DEFAULT_MAX_RPM &&
        p.maxConcurrencyLimit === DEEPSEEK_MAX_PROVIDER_CONCURRENCY && p.maxRpmLimit === DEEPSEEK_MAX_PROVIDER_RPM
    }
    return p.maxConcurrency === DEFAULT_PROVIDER_MAX_CONCURRENCY && p.maxRpm === DEFAULT_PROVIDER_MAX_RPM &&
      p.maxConcurrencyLimit === MAX_PROVIDER_MAX_CONCURRENCY && p.maxRpmLimit === MAX_PROVIDER_MAX_RPM
  }), 'status exposes per-provider defaults and exact limit caps')
  eq(st0.providers.find((p) => p.providerId === 'fatiaoai-oauth'), undefined)

  const st1 = await mgr.setEnabled(true)
  eq(st1.state, 'on')
  eq(mgr.getMappings().length, 4)
  // sync payload: exact keys, object models, dedup + maxConcurrency
  const syncBody = syncBodies[syncBodies.length - 1]
  deep(Object.keys(syncBody).sort(), ['appliedConfigVersion', 'deviceId', 'enabled', 'inventory', 'localConfig', 'localConfigVersion', 'models', 'rotateCredential'])
  eq(syncBody.enabled, true)
  eq(syncBody.rotateCredential, false)
  eq(syncBody.appliedConfigVersion, settings.configVersion)
  eq(syncBody.localConfigVersion, settings.configVersion)
  eq(syncBody.localConfig.enabled, true)
  ok(syncBody.inventory && Array.isArray(syncBody.inventory.providers), 'sync includes sanitized inventory')
  eq(syncBody.models.length, 3)
  const sonnetModel = syncBody.models.find((m) => m.modelId === 'claude-sonnet-4.6')
  ok(sonnetModel, 'claude-sonnet model included')
  deep(Object.keys(sonnetModel).sort(), ['maxConcurrency', 'modelId', 'supportsStreaming', 'supportsTools', 'vendors'])
  deep(sonnetModel.vendors, ['openai', 'anthropic'])
  eq(sonnetModel.supportsStreaming, true); eq(sonnetModel.supportsTools, true)
  eq(sonnetModel.maxConcurrency, DEEPSEEK_DEFAULT_MAX_CONCURRENCY) // deepseek-oauth default maxConcurrency (500, not clamped to 32)
  const m1Model = syncBody.models.find((m) => m.modelId === 'model-m1')
  ok(m1Model, 'deduped model-m1 included')
  eq(m1Model.maxConcurrency, 8) // chatgpt-api default 3 + google-antigravity-acp default 5
  eq(mgr.getProviderLimits('deepseek-oauth').maxConcurrency, DEEPSEEK_DEFAULT_MAX_CONCURRENCY)
  eq(mgr.getProviderLimits('deepseek-oauth').maxRpm, DEEPSEEK_DEFAULT_MAX_RPM)
  const stLimits = await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 4, maxRpm: 10 })
  eq(stLimits.providers.find((p) => p.providerId === 'deepseek-oauth').maxConcurrency, 4)
  eq(stLimits.providers.find((p) => p.providerId === 'deepseek-oauth').maxRpm, 10)
  eq(stLimits.providers.find((p) => p.providerId === 'deepseek-oauth').maxConcurrencyLimit, DEEPSEEK_MAX_PROVIDER_CONCURRENCY)
  eq(stLimits.providers.find((p) => p.providerId === 'deepseek-oauth').maxRpmLimit, DEEPSEEK_MAX_PROVIDER_RPM)
  eq(settings.providerLimits['deepseek-oauth'].maxConcurrency, 4)
  eq(settings.providerLimits['deepseek-oauth'].maxRpm, 10)
  const limitsSync = syncBodies[syncBodies.length - 1]
  eq(limitsSync.models.find((m) => m.modelId === 'claude-sonnet-4.6').maxConcurrency, 4)
  for (const [mc, rpm] of [[0, 20], [501, 20], [3, 0], [3, 2001]]) {
    let rejected = false
    try { await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: mc, maxRpm: rpm }) } catch { rejected = true }
    ok(rejected, `deepseek limits rejected ${mc}/${rpm}`)
  }
  {
    let rejected = false
    try { await mgr.setProviderLimits('chatgpt-api', { maxConcurrency: 17, maxRpm: 20 }) } catch { rejected = true }
    ok(rejected, 'non-deepseek provider rejects maxConcurrency 17')
    rejected = false
    try { await mgr.setProviderLimits('chatgpt-api', { maxConcurrency: 16, maxRpm: 121 }) } catch { rejected = true }
    ok(rejected, 'non-deepseek provider rejects maxRpm 121')
  }
  const stDeepMax = await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 500, maxRpm: 2000 })
  eq(stDeepMax.providers.find((p) => p.providerId === 'deepseek-oauth').maxConcurrency, 500)
  eq(stDeepMax.providers.find((p) => p.providerId === 'deepseek-oauth').maxRpm, 2000)
  eq(stDeepMax.providers.find((p) => p.providerId === 'deepseek-oauth').maxConcurrencyLimit, 500)
  eq(stDeepMax.providers.find((p) => p.providerId === 'deepseek-oauth').maxRpmLimit, 2000)
  eq(settings.providerLimits['deepseek-oauth'].maxConcurrency, 500)
  eq(settings.providerLimits['deepseek-oauth'].maxRpm, 2000)
  const deepMaxSync = syncBodies[syncBodies.length - 1]
  eq(deepMaxSync.models.find((m) => m.modelId === 'claude-sonnet-4.6').maxConcurrency, 500, 'sync advertises DeepSeek 500 concurrency')
  {
    let rejected = false
    try { await mgr.setProviderLimits('fatiaoai-oauth', { maxConcurrency: 3, maxRpm: 20 }) } catch { rejected = true }
    ok(rejected, 'ineligible provider limits rejected')
  }
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 3, maxRpm: 20 })
  // explicit per-provider limit overrides the 5/30 Antigravity default cleanly
  const stAntiLimits = await mgr.setProviderLimits('google-antigravity-acp', { maxConcurrency: 7, maxRpm: 45 })
  eq(stAntiLimits.providers.find((p) => p.providerId === 'google-antigravity-acp').maxConcurrency, 7)
  eq(stAntiLimits.providers.find((p) => p.providerId === 'google-antigravity-acp').maxRpm, 45)
  eq(mgr.getProviderLimits('google-antigravity-acp').maxConcurrency, 7)
  eq(mgr.getProviderLimits('google-antigravity-acp').maxRpm, 45)
  eq(settings.providerLimits['google-antigravity-acp'].maxConcurrency, 7)
  eq(settings.providerLimits['google-antigravity-acp'].maxRpm, 45)
  await mgr.setProviderLimits('google-antigravity-acp', { maxConcurrency: 5, maxRpm: 30 })
  delete settings.providerLimits['google-antigravity-acp']
  eq(mgr.getProviderLimits('google-antigravity-acp').maxConcurrency, 5, 'Antigravity default restored')
  eq(mgr.getProviderLimits('google-antigravity-acp').maxRpm, 30, 'Antigravity default restored')
  // status top-level shareBps + payout history fetch
  eq(st1.earnings.shareBps, 8000)
  eq(st1.payouts.length, 1); eq(st1.payouts[0].id, 'po-hist-1')
  ok(payoutHistoryRequests >= 1, 'payout history endpoint called')
  eq(st1.payoutAddress, '0xabc', 'fetchServerStatus parses payoutAddress from /api/bsc/payouts')
  eq(st1.payoutAddressUpdatedAt, '2026-01-03T00:00:00.000Z', 'fetchServerStatus parses payoutAddressUpdatedAt from /api/bsc/payouts')
  eq(st1.boundEmail, 'owner@example.com', 'fetchServerStatus parses boundEmail from /api/bsc/payouts')
  eq(st1.emailBound, true, 'fetchServerStatus parses emailBound from /api/bsc/payouts')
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
  eq(hello.client_version, '1.2.3-test', 'provider.hello carries client_version')
  eq(hello.client_platform, 'test-linux-x64', 'provider.hello carries client_platform')
  ok(hello.client_version.length <= 64 && hello.client_platform.length <= 64, 'hello client metadata is bounded to 64 chars')
  eq(wsAuth, 'Bearer fatiao_node_SECRET123')
  await waitFor(() => received.some((m) => m.type === 'provider.heartbeat'))
  const hb = received.find((m) => m.type === 'provider.heartbeat')
  eq(hb.sequence, 1); eq(hb.accepting_sessions, true)
  await waitFor(() => protocolConfig !== null)
  deep(protocolConfig, { codexClientVersion: '1.2.3', ompClientVersion: '3.4.5', grokClientVersion: '4.5.6' })
  await waitFor(() => received.some((m) => m.type === 'provider.response'))
  const resp = received.find((m) => m.type === 'provider.response')
  eq(resp.usage.input_tokens, 3); eq(resp.body.choices[0].message.content, 'hello')
  eq(resp.adapter_id, 'deepseek-oauth')
  deep(Object.keys(resp).sort(), ['adapter_id', 'body', 'request_id', 'type', 'usage'])

  // top-level stream:true + body omitting stream => streaming chunk + done frames
  await waitFor(() => received.some((m) => m.type === 'provider.done' && m.request_id === 'req-stream'))
  ok(received.some((m) => m.type === 'provider.chunk' && m.request_id === 'req-stream' && typeof m.data === 'string'), 'stream chunk emitted')
  const streamDone = received.find((m) => m.type === 'provider.done' && m.request_id === 'req-stream')
  eq(streamDone.adapter_id, 'deepseek-oauth')
  deep(Object.keys(streamDone).sort(), ['adapter_id', 'request_id', 'type', 'usage'])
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

  // pause deepseek -> new dispatch refused immediately, state strictly paused
  const st2 = await mgr.setProviderPaused('deepseek-oauth', true)
  eq(st2.providers.find((p) => p.providerId === 'deepseek-oauth').state, 'paused')
  eq(statusUrls[statusUrls.length - 1], `/v2/provider/desktop/status?deviceId=${encodeURIComponent(settings.deviceId)}`)
  const pausedSync = syncBodies[syncBodies.length - 1]
  ok(!pausedSync.models.some((m) => m.modelId === 'claude-sonnet-4.6'), 'paused provider model excluded from sync')
  const before = received.filter((m) => m.type === 'provider.response').length
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-paused', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-paused'))
  const pausedErr = received.find((m) => m.type === 'provider.error' && m.request_id === 'req-paused')
  eq(pausedErr.code, 'provider_unavailable')
  eq(pausedErr.message, 'no matching provider mapping')
  eq(pausedErr.detail?.error_class, 'no_mapping')
  eq(pausedErr.detail?.retryable, true)
  eq(received.filter((m) => m.type === 'provider.response').length, before)

  // unpausing one provider while master off turns master on, others paused
  await mgr.setEnabled(false)
  const st3 = await mgr.setProviderPaused('chatgpt-api', false)
  eq(st3.enabled, true)
  eq(st3.providers.find((p) => p.providerId === 'chatgpt-api').state, 'on')
  eq(st3.providers.find((p) => p.providerId === 'deepseek-oauth').state, 'paused')

  // fatiaoai-oauth pause rejected
  let threw = false
  try { await mgr.setProviderPaused('fatiaoai-oauth', true) } catch { threw = true }
  ok(threw)

  // payout + transfer exact wire bodies and math
  const po = await mgr.requestPayout({ amountUsd: '1.005', destinationAddress: '0xabc', idempotencyKey: 'idem-1' })
  deep(Object.keys(payoutBody).sort(), ['destination_address', 'gross_units', 'idempotency_key'])
  eq(payoutBody.gross_units, '100500000'); eq(payoutBody.destination_address, '0xabc'); eq(payoutBody.idempotency_key, 'idem-1')
  eq(po.payout.id, 'po1'); eq(po.status.state, 'on')

  // fetchServerStatus exposes unbound email state from /api/bsc/payouts
  boundEmailState = null
  emailBoundState = false
  const cachedUnboundEmail = await mgr.fetchServerStatus(true)
  eq(cachedUnboundEmail.boundEmail, null, 'fetchServerStatus preserves explicit null boundEmail')
  eq(cachedUnboundEmail.emailBound, false, 'fetchServerStatus parses emailBound false')
  const stUnboundEmail = await mgr.getStatus()
  eq(stUnboundEmail.boundEmail, null, 'getStatus exposes unbound boundEmail')
  eq(stUnboundEmail.emailBound, false, 'getStatus exposes unbound emailBound false')
  boundEmailState = 'owner@example.com'
  emailBoundState = true
  await mgr.fetchServerStatus(true)

  // sendPayoutAddressCode posts optional email + destination_address and returns cooldown metadata
  sendPayoutCodeBody = null
  const codeSentUnbound = await mgr.sendPayoutAddressCode({
    email: '  newuser@example.com  ',
    destinationAddress: '  0xboundaddress000000000000000000000000000001  ',
  })
  deep(sendPayoutCodeBody, {
    email: 'newuser@example.com',
    destination_address: '0xboundaddress000000000000000000000000000001',
  })
  eq(codeSentUnbound.email, 'newuser@example.com')
  eq(codeSentUnbound.willBindEmail, true)
  eq(codeSentUnbound.cooldownSeconds, 45)
  sendPayoutCodeBody = null
  await mgr.sendPayoutAddressCode({})
  deep(sendPayoutCodeBody, {})
  await assert.rejects(
    () => mgr.sendPayoutAddressCode({ email: 'bad@example.com' }),
    (e) => String(e?.message ?? e).includes('E_INVALID_EMAIL') && String(e?.message ?? e).includes('bad email address'),
  )

  // setPayoutAddress binds an address via PUT and updates snapshot (bound email, no OTP email field)
  const bound = await mgr.setPayoutAddress({ destinationAddress: '  0xboundaddress000000000000000000000000000001  ', code: ' 123456 ' })
  deep(setPayoutAddressBody, { destination_address: '0xboundaddress000000000000000000000000000001', code: '123456' })
  eq(bound.payoutAddress, '0xboundaddress000000000000000000000000000001')
  eq(bound.payoutAddressUpdatedAt, '2026-01-04T00:00:00.000Z')
  eq(bound.boundEmail, 'owner@example.com')
  eq(bound.emailBound, true)
  eq(bound.emailNewlyBound, false)
  eq(bound.status.payoutAddress, '0xboundaddress000000000000000000000000000001')
  eq(bound.status.payoutAddressUpdatedAt, '2026-01-04T00:00:00.000Z')
  eq(bound.status.boundEmail, 'owner@example.com')
  eq(bound.status.emailBound, true)
  await assert.rejects(() => mgr.setPayoutAddress({ destinationAddress: '   ', code: '123456' }), /destinationAddress is required/)
  await assert.rejects(() => mgr.setPayoutAddress({ destinationAddress: '0xabc', code: '   ' }), /code is required/)
  let setAddrErr = ''
  try { await mgr.setPayoutAddress({ destinationAddress: '0xbad', code: '123456' }) } catch (e) { setAddrErr = String(e?.message ?? e) }
  ok(setAddrErr.includes('E_INVALID_DESTINATION') && setAddrErr.includes('bad destination address'), 'setPayoutAddress surfaces API error: ' + setAddrErr)

  // unbound setPayoutAddress with email + code binds both and refreshes Fatiao quota
  boundEmailState = null
  emailBoundState = false
  await mgr.fetchServerStatus(true)
  setPayoutAddressBody = null
  const quotaBeforeEmailBind = quotaRefreshed
  const boundWithEmail = await mgr.setPayoutAddress({
    destinationAddress: '  0xboundaddress000000000000000000000000000002  ',
    code: '654321',
    email: '  newuser@example.com  ',
  })
  deep(setPayoutAddressBody, {
    destination_address: '0xboundaddress000000000000000000000000000002',
    code: '654321',
    email: 'newuser@example.com',
  })
  eq(boundWithEmail.boundEmail, 'newuser@example.com')
  eq(boundWithEmail.emailBound, true)
  eq(boundWithEmail.emailNewlyBound, true)
  eq(boundWithEmail.status.boundEmail, 'newuser@example.com')
  eq(boundWithEmail.status.emailBound, true)
  eq(quotaRefreshed, quotaBeforeEmailBind + 1, 'setPayoutAddress refreshes Fatiao quota when emailNewlyBound')
  // restore bound address for subsequent payout fallback checks
  boundEmailState = 'owner@example.com'
  emailBoundState = true
  payoutAddressState = '0xboundaddress000000000000000000000000000001'
  payoutAddressUpdatedAtState = '2026-01-04T00:00:00.000Z'
  setPayoutAddressBody = null
  await mgr.setPayoutAddress({ destinationAddress: '0xboundaddress000000000000000000000000000001', code: '123456' })

  // requestPayout omitting destinationAddress falls back to bound cached address
  payoutBody = null
  const poBound = await mgr.requestPayout({ amountUsd: '1.005', idempotencyKey: 'idem-bound' })
  deep(Object.keys(payoutBody).sort(), ['destination_address', 'gross_units', 'idempotency_key'])
  eq(payoutBody.destination_address, '0xboundaddress000000000000000000000000000001')
  eq(payoutBody.gross_units, '100500000'); eq(payoutBody.idempotency_key, 'idem-bound')
  eq(poBound.payout.id, 'po1')

  // requestPayout when unbound omits destination_address (explicit null from GET is preserved)
  payoutAddressState = null
  const stUnbound = await mgr.getStatus({ refresh: true })
  eq(stUnbound.payoutAddress, null, 'explicit null payoutAddress is preserved')
  eq(stUnbound.payoutAddressUpdatedAt, '2026-01-04T00:00:00.000Z')
  payoutBody = null
  await mgr.requestPayout({ amountUsd: '1.005', idempotencyKey: 'idem-unbound' })
  deep(Object.keys(payoutBody).sort(), ['gross_units', 'idempotency_key'])
  eq(payoutBody.gross_units, '100500000'); eq(payoutBody.idempotency_key, 'idem-unbound')
  payoutAddressState = '0xabc'
  payoutAddressUpdatedAtState = '2026-01-03T00:00:00.000Z'
  await mgr.fetchServerStatus(true)
  const tr = await mgr.transferToBalance({ amountUsd: '2.5', idempotencyKey: 'idem-2' })
  deep(Object.keys(transferBody).sort(), ['amountUnits', 'idempotencyKey'])
  eq(transferBody.amountUnits, '250000000'); eq(transferBody.idempotencyKey, 'idem-2')
  eq(tr.transfer.amountUnits, '250000000'); eq(tr.buyerAvailableUsd, '99.00'); eq(quotaRefreshed, 2)

  // backend error code/message preserved and sanitized
  let payoutErr = ''
  try { await mgr.requestPayout({ amountUsd: '1', destinationAddress: '0xbad', idempotencyKey: 'idem-bad' }) } catch (e) { payoutErr = String(e?.message ?? e) }
  ok(payoutErr.includes('E_INVALID_DESTINATION') && payoutErr.includes('bad destination address'), 'payout backend error surfaced: ' + payoutErr)
  let transferErr = ''
  try { await mgr.transferToBalance({ amountUsd: '1', idempotencyKey: 'idem-bad' }) } catch (e) { transferErr = String(e?.message ?? e) }
  ok(transferErr.includes('E_INSUFFICIENT_EARNINGS') && transferErr.includes('not enough available earnings'), 'transfer backend error surfaced: ' + transferErr)

  // ── per-provider concurrency + sliding RPM caps ──
  await mgr.setProviderPaused('deepseek-oauth', false)
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 1, maxRpm: 120 })
  nowMs += 61_000
  let releaseGate = null
  const gatePromise = new Promise((resolve) => { releaseGate = resolve })
  claudeGate = { started: false, promise: gatePromise }
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-conc-1', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => claudeGate?.started === true)
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-conc-2', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-conc-2'))
  const concErr = received.find((m) => m.type === 'provider.error' && m.request_id === 'req-conc-2')
  eq(concErr.code, 'busy')
  eq(concErr.message, 'provider concurrency limit reached')
  eq(concErr.detail?.error_class, 'provider_concurrency')
  eq(concErr.detail?.adapter_id, 'deepseek-oauth')
  eq(concErr.detail?.retryable, true)
  releaseGate()
  claudeGate = null
  await waitFor(() => received.some((m) => m.type === 'provider.response' && m.request_id === 'req-conc-1'))

  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 16, maxRpm: 1 })
  nowMs += 61_000
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-rpm-1', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.response' && m.request_id === 'req-rpm-1'))
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-rpm-2', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-rpm-2'))
  const rpmErr = received.find((m) => m.type === 'provider.error' && m.request_id === 'req-rpm-2')
  eq(rpmErr.code, 'busy')
  eq(rpmErr.message, 'provider rpm limit reached')
  eq(rpmErr.detail?.error_class, 'provider_rpm')
  eq(rpmErr.detail?.adapter_id, 'deepseek-oauth')
  eq(rpmErr.detail?.retryable, true)

  // ── passive quota >= 95% backs off provider until reset ──
  await mgr.setProviderLimits('deepseek-oauth', { maxConcurrency: 3, maxRpm: 20 })
  nowMs += 61_000
  const quotaResetAt = new Date(nowMs + 60 * 60 * 1000).toISOString()
  passiveResponder = (providerId) => providerId === 'deepseek-oauth'
    ? { providerId: 'deepseek-oauth', status: 'ok', windows: [{ id: 'primary', name: '5h', used: 96, status: 'rejected', resetsAt: quotaResetAt }], source: 'passive', readAt: new Date(nowMs).toISOString() }
    : null
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-quota-1', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.response' && m.request_id === 'req-quota-1'))
  const stQuota = await mgr.getStatus()
  const claudeQuota = stQuota.providers.find((p) => p.providerId === 'deepseek-oauth')
  eq(claudeQuota.autoPauseReason, 'quota_threshold')
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-quota-2', vendor: 'openai', model_id: 'claude-sonnet-4.6', body: { model: 'claude-sonnet-4.6', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-quota-2'))
  const quotaErr = received.find((m) => m.type === 'provider.error' && m.request_id === 'req-quota-2')
  eq(quotaErr.code, 'busy')
  eq(quotaErr.detail?.error_class, 'quota_exhausted')
  eq(quotaErr.detail?.adapter_id, 'deepseek-oauth')
  eq(quotaErr.detail?.retryable, true)
  passiveResponder = null

  // ── ChatGPT downgrade (#109): standby ON, toggle allowed, passive/manual recovery ──
  await mgr.handleChatgptObservation({
    kind: 'downgraded',
    requestedModel: 'gpt-5.5',
    actualModel: 'gpt-4o-mini',
    reason: 'model_downgraded',
    source: 'passive',
    observedAt: new Date(nowMs).toISOString(),
  })
  eq(settings.pausedProviders['chatgpt-api'] !== true, true, 'downgrade keeps chatgpt-api switch ON')
  eq(settings.chatgptDowngrade?.downgraded, true)
  eq(settings.chatgptDowngrade?.requestedModel, 'gpt-5.5')
  eq(settings.chatgptDowngrade?.actualModel, 'gpt-4o-mini')
  eq(settings.chatgptDowngrade?.source, 'passive')
  ok(!syncBodies[syncBodies.length - 1].models.some((m) => m.modelId === 'gpt-5.5'), 'downgraded chatgpt model not synced')
  const stDowngrade = await mgr.getStatus()
  const chatgptDowngraded = stDowngrade.providers.find((p) => p.providerId === 'chatgpt-api')
  eq(chatgptDowngraded.paused, false)
  eq(chatgptDowngraded.state, 'downgraded')
  eq(chatgptDowngraded.autoResumeAt, undefined)
  eq(chatgptDowngraded.downgrade?.downgraded, true)
  eq(stDowngrade.chatgptDowngrade?.downgraded, true)
  // Toggling OFF/ON is allowed while downgraded (no lockout throw).
  const stOffWhileDowngraded = await mgr.setProviderPaused('chatgpt-api', true)
  eq(stOffWhileDowngraded.providers.find((p) => p.providerId === 'chatgpt-api').state, 'paused')
  eq(settings.pausedProviders['chatgpt-api'], true)
  const stOnWhileDowngraded = await mgr.setProviderPaused('chatgpt-api', false)
  eq(stOnWhileDowngraded.providers.find((p) => p.providerId === 'chatgpt-api').paused, false)
  eq(stOnWhileDowngraded.providers.find((p) => p.providerId === 'chatgpt-api').state, 'downgraded')
  eq(settings.pausedProviders['chatgpt-api'], false)
  {
    const allPaused = { ...(settings.pausedProviders ?? {}) }
    for (const p of PROVIDERS) if (p.signedIn && ELIGIBLE_PROVIDER_IDS.includes(p.providerId)) allPaused[p.providerId] = true
    settings = { ...settings, pausedProviders: allPaused }
  }
  const stEnableWhileDowngraded = await mgr.setEnabled(true)
  eq(stEnableWhileDowngraded.providers.find((p) => p.providerId === 'chatgpt-api').paused, false)
  eq(stEnableWhileDowngraded.providers.find((p) => p.providerId === 'chatgpt-api').state, 'downgraded')
  eq(settings.pausedProviders['chatgpt-api'], false)
  eq(settings.pausedProviders['deepseek-oauth'], false)

  await mgr.handleChatgptObservation({
    kind: 'healthy',
    requestedModel: 'gpt-5.5',
    actualModel: 'gpt-5.5',
    source: 'passive',
    observedAt: new Date(nowMs).toISOString(),
  })
  eq(settings.chatgptDowngrade?.downgraded, false)
  eq(settings.pausedProviders['chatgpt-api'], false, 'passive recovery keeps unpaused chatgpt ON')
  const stHealthy = await mgr.getStatus()
  eq(stHealthy.providers.find((p) => p.providerId === 'chatgpt-api').paused, false)
  eq(stHealthy.providers.find((p) => p.providerId === 'chatgpt-api').state, 'on')
  eq(stHealthy.providers.find((p) => p.providerId === 'chatgpt-api').downgrade?.downgraded, false)

  probeResult = { downgraded: true, requestedModel: 'gpt-5.5', actualModel: 'gpt-4.1', reason: 'probe_downgraded' }
  probeCalls = 0
  const recheck1 = await mgr.recheckChatgptDowngrade()
  eq(probeCalls, 1)
  eq(recheck1.downgraded, true)
  eq(recheck1.requestedModel, 'gpt-5.5')
  eq(recheck1.actualModel, 'gpt-4.1')
  eq(recheck1.reason, 'probe_downgraded')
  eq(settings.chatgptDowngrade?.downgraded, true)
  eq(settings.chatgptDowngrade?.source, 'probe')
  eq(settings.pausedProviders['chatgpt-api'] !== true, true, 'probe downgrade keeps chatgpt switch ON')
  ok(typeof settings.chatgptDowngrade?.lastProbeAt === 'string')
  ok(typeof settings.chatgptDowngrade?.probeCooldownUntil === 'string')
  eq(recheck1.status.providers.find((p) => p.providerId === 'chatgpt-api').state, 'downgraded')
  eq(recheck1.status.providers.find((p) => p.providerId === 'chatgpt-api').downgrade?.downgraded, true)
  let cooldownErr = ''
  try { await mgr.recheckChatgptDowngrade() } catch (e) { cooldownErr = String(e?.message ?? e) }
  ok(/cooldown/i.test(cooldownErr) && /\d+\s*s/.test(cooldownErr), 'probe cooldown error: ' + cooldownErr)
  eq(probeCalls, 1)
  nowMs += CHATGPT_PROBE_COOLDOWN_MS + 1000
  probeResult = { downgraded: false, requestedModel: 'gpt-5.5', actualModel: 'gpt-5.5' }
  const recheck2 = await mgr.recheckChatgptDowngrade()
  eq(probeCalls, 2)
  eq(recheck2.downgraded, false)
  eq(settings.chatgptDowngrade?.downgraded, false)
  eq(settings.pausedProviders['chatgpt-api'], false, 'probe recovery keeps unpaused chatgpt ON')
  eq(recheck2.status.providers.find((p) => p.providerId === 'chatgpt-api').state, 'on')

  // ── first 403 immediately auto-pauses provider ──
  await mgr.setProviderPaused('chatgpt-api', true)
  await mgr.setProviderPaused('google-antigravity-acp', false)
  force403.add('google-antigravity-acp')
  const syncBefore403 = syncBodies.length
  await mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: 'req-403-1', vendor: 'openai', model_id: 'model-m1', body: { model: 'model-m1', messages: [], stream: false } }))
  await waitFor(() => received.some((m) => m.type === 'provider.error' && m.request_id === 'req-403-1'))
  const err403 = received.find((m) => m.type === 'provider.error' && m.request_id === 'req-403-1')
  eq(err403.detail?.adapter_id, 'google-antigravity-acp', '403 detail carries adapter_id')
  eq(err403.detail?.native_api, 'openai-completions', '403 detail carries native_api')
  eq(err403.detail?.upstream_status, 403, '403 detail carries upstream_status')
  eq(err403.detail?.error_class, 'oauth_forbidden', '403 detail carries error_class')
  eq(err403.detail?.retryable, false, '403 detail carries retryable')
  await waitFor(() => settings.pausedProviders['google-antigravity-acp'] === true)
  await waitFor(() => received.some((m) => m.type === 'provider.event' && m.event_type === 'provider_auto_paused'))
  const autoPausedEvent = received.find((m) => m.type === 'provider.event' && m.event_type === 'provider_auto_paused')
  eq(autoPausedEvent.severity, 'warn', 'auto-pause event severity warn')
  eq(autoPausedEvent.reason, 'plan_expired', 'first 403 auto-pause event reason plan_expired')
  eq(autoPausedEvent.meta?.adapter_id, 'google-antigravity-acp', 'auto-pause event meta adapter_id')
  const st403 = await mgr.getStatus()
  const anti403 = st403.providers.find((p) => p.providerId === 'google-antigravity-acp')
  eq(anti403.paused, true)
  eq(anti403.autoPauseReason, 'plan_expired')
  ok(syncBodies.length > syncBefore403, '403 auto-pause triggers re-sync')
  ok(!syncBodies[syncBodies.length - 1].models.some((m) => m.modelId === 'model-m1'), '403 auto-pause sync removes provider model')
  force403.delete('google-antigravity-acp')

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
  const { setSettingsDataRoot, getSharingSettings, setSharingSettings, getMainSettings } = await import('../../../settings/store.ts')
  setSettingsDataRoot(tmp)
  setSharingSettings({
    enabled: true,
    pausedProviders: { 'deepseek-oauth': true },
    providerLimits: { 'deepseek-oauth': { maxConcurrency: 5, maxRpm: 42 } },
    chatgptDowngrade: {
      downgraded: true,
      requestedModel: 'gpt-5.5',
      source: 'probe',
      lastProbeAt: '2026-01-01T00:00:00.000Z',
      probeCooldownUntil: '2026-01-01T00:10:00.000Z',
    },
  })
  const raw = readFileSync(join(tmp, 'settings.json'), 'utf8')
  ok(!raw.includes('fatiao_node_'))
  const storedSharing = getSharingSettings()
  eq(storedSharing.pausedProviders['deepseek-oauth'], true)
  eq(storedSharing.providerLimits['deepseek-oauth'].maxConcurrency, 5)
  eq(storedSharing.providerLimits['deepseek-oauth'].maxRpm, 42)
  eq(storedSharing.chatgptDowngrade?.downgraded, true)
  eq(storedSharing.chatgptDowngrade?.source, 'probe')
  ok(existsSync(join(tmp, 'settings.json')))
  // malformed sharing block must sanitize field-by-field and never reset the profile
  {
    const tmpBad = mkdtempSync(join(tmpdir(), 'fatiao-sharing-bad-'))
    try {
      writeFileSync(join(tmpBad, 'settings.json'), JSON.stringify({
        version: 2,
        agentSandbox: false,
        customModels: [{ id: 'cm1', name: 'CM1', baseUrl: 'https://example.test', modelId: 'm1' }],
        sharing: {
          enabled: 'not-a-bool',
          pausedProviders: 'bad',
          maxConcurrencyPerProvider: 999,
          providerLimits: {
            'deepseek-oauth': { maxConcurrency: 999, maxRpm: 9999 },
            'chatgpt-api': { maxConcurrency: 999, maxRpm: 999 },
            'google-antigravity-acp': { maxConcurrency: -5, maxRpm: -5 },
            broken: 7,
          },
          chatgptDowngrade: { downgraded: 'nope' },
        },
      }))
      setSettingsDataRoot(tmpBad)
      const main = getMainSettings()
      eq(main.agentSandbox, false)
      eq(main.customModels.length, 1)
      const sanitized = getSharingSettings()
      eq(sanitized.enabled, false)
      deep(sanitized.pausedProviders, {})
      eq(sanitized.maxConcurrencyPerProvider, 16)
      eq(sanitized.providerLimits['deepseek-oauth'].maxConcurrency, 500)
      eq(sanitized.providerLimits['deepseek-oauth'].maxRpm, 2000)
      eq(sanitized.providerLimits['chatgpt-api'].maxConcurrency, 16)
      eq(sanitized.providerLimits['chatgpt-api'].maxRpm, 120)
      eq(sanitized.providerLimits['google-antigravity-acp'].maxConcurrency, 1)
      eq(sanitized.providerLimits['google-antigravity-acp'].maxRpm, 1)
      eq(sanitized.providerLimits.broken, undefined)
      eq(sanitized.chatgptDowngrade, undefined)
    } finally {
      rmSync(tmpBad, { recursive: true, force: true })
    }
  }

  // providerAutoPause.nextCheckAt (#109): valid ISO preserved, malformed fields dropped defensively
  {
    const tmpAutoPause = mkdtempSync(join(tmpdir(), 'fatiao-sharing-autopause-'))
    try {
      writeFileSync(join(tmpAutoPause, 'settings.json'), JSON.stringify({
        version: 2,
        agentSandbox: false,
        sharing: {
          enabled: true,
          pausedProviders: { 'kimi-oauth': false },
          maxConcurrencyPerProvider: 3,
          providerLimits: {},
          providerAutoPause: {
            'kimi-oauth': {
              reason: 'quota_exhausted',
              pausedAt: '2026-01-01T00:00:00.000Z',
              autoResumeAt: 'not-a-date',
              nextCheckAt: '2026-01-01T00:30:00.000Z',
              autoResumeEligible: true,
            },
            'deepseek-oauth': {
              reason: 'quota_exhausted',
              pausedAt: '2026-01-01T00:00:00.000Z',
              autoResumeAt: '2026-01-01T02:00:00.000Z',
              nextCheckAt: 'garbage',
              autoResumeEligible: true,
            },
            'broken-entry': 'not-an-object',
            'bad-reason': { reason: 'nope', pausedAt: '2026-01-01T00:00:00.000Z' },
            'bad-paused-at': { reason: 'quota_exhausted', pausedAt: 'bad', nextCheckAt: '2026-01-01T00:30:00.000Z' },
            'minimax-oauth': {
              reason: 'quota_unavailable',
              pausedAt: '2026-01-01T00:00:00.000Z',
              autoResumeAt: '2026-01-01T03:00:00.000Z',
              nextCheckAt: '2026-01-01T00:05:00.000Z',
              autoResumeEligible: true,
            },
          },
        },
      }))
      setSettingsDataRoot(tmpAutoPause)
      const sanitizedAutoPause = getSharingSettings().providerAutoPause
      const kimi = sanitizedAutoPause?.['kimi-oauth']
      eq(kimi?.reason, 'quota_exhausted')
      eq(kimi?.pausedAt, '2026-01-01T00:00:00.000Z')
      eq(kimi?.autoResumeAt, undefined, 'malformed autoResumeAt dropped')
      eq(kimi?.nextCheckAt, '2026-01-01T00:30:00.000Z', 'valid nextCheckAt preserved')
      eq(kimi?.autoResumeEligible, true, 'eligibility preserved with nextCheckAt-only standby')
      const deepseek = sanitizedAutoPause?.['deepseek-oauth']
      eq(deepseek?.autoResumeAt, '2026-01-01T02:00:00.000Z', 'valid autoResumeAt preserved')
      eq(deepseek?.nextCheckAt, undefined, 'malformed nextCheckAt dropped')
      eq(deepseek?.autoResumeEligible, true)
      eq(sanitizedAutoPause?.['broken-entry'], undefined)
      eq(sanitizedAutoPause?.['bad-reason'], undefined)
      eq(sanitizedAutoPause?.['bad-paused-at'], undefined)
      const minimax = sanitizedAutoPause?.['minimax-oauth']
      eq(minimax?.reason, 'quota_unavailable')
      eq(minimax?.nextCheckAt, '2026-01-01T00:05:00.000Z', 'quota_unavailable keeps valid nextCheckAt')
      eq(minimax?.autoResumeEligible, true, 'quota_unavailable keeps autoResumeEligible')
      eq(minimax?.autoResumeAt, undefined, 'quota_unavailable never carries autoResumeAt')
    } finally {
      rmSync(tmpAutoPause, { recursive: true, force: true })
      setSettingsDataRoot(tmp)
    }
  }

  // ── lastAutoProbeAt round-trip persistence and sanitization ──
  {
    const { setSettingsDataRoot, getSharingSettings, setSharingSettings } = await import('../../../settings/store.ts')
    setSettingsDataRoot(tmp)
    setSharingSettings({
      chatgptDowngrade: { downgraded: false, lastAutoProbeAt: '2026-01-02T03:04:05.000Z' },
    })
    eq(getSharingSettings().chatgptDowngrade?.lastAutoProbeAt, '2026-01-02T03:04:05.000Z', 'lastAutoProbeAt round-trips through settings store')
    const tmpProbeSettings = mkdtempSync(join(tmpdir(), 'fatiao-sharing-probe-settings-'))
    try {
      writeFileSync(join(tmpProbeSettings, 'settings.json'), JSON.stringify({
        version: 2,
        agentSandbox: false,
        sharing: {
          enabled: true,
          pausedProviders: {},
          maxConcurrencyPerProvider: 3,
          providerLimits: {},
          chatgptDowngrade: { downgraded: true, lastProbeAt: '2026-01-01T00:00:00.000Z', lastAutoProbeAt: '  2026-02-03T04:05:06.000Z  ' },
        },
      }))
      setSettingsDataRoot(tmpProbeSettings)
      const trimmed = getSharingSettings()
      eq(trimmed.chatgptDowngrade?.lastAutoProbeAt, '2026-02-03T04:05:06.000Z', 'lastAutoProbeAt trimmed on load')
      eq(trimmed.chatgptDowngrade?.lastProbeAt, '2026-01-01T00:00:00.000Z', 'lastProbeAt preserved alongside lastAutoProbeAt')
      writeFileSync(join(tmpProbeSettings, 'settings.json'), JSON.stringify({
        version: 2,
        sharing: {
          enabled: false,
          pausedProviders: {},
          maxConcurrencyPerProvider: 3,
          providerLimits: {},
          chatgptDowngrade: { downgraded: false, lastAutoProbeAt: 'a'.repeat(100) },
        },
      }))
      setSettingsDataRoot(tmpProbeSettings)
      eq(getSharingSettings().chatgptDowngrade?.lastAutoProbeAt, 'a'.repeat(64), 'lastAutoProbeAt bounded to 64 chars')
    } finally {
      rmSync(tmpProbeSettings, { recursive: true, force: true })
      setSettingsDataRoot(tmp)
    }
  }

  // ── #55 pool/model-scoped quota backoff keeps healthy pools routable ──
  {
    const poolFrames = []
    const syncPayloads = []
    const dispatchBodies = []
    const poolSettings = {
      enabled: true,
      pausedProviders: {},
      maxConcurrencyPerProvider: 3,
      providerLimits: { 'google-antigravity-acp': { maxConcurrency: 3, maxRpm: 100 } },
    }
    const poolNow = Date.now()
    const resetAt = new Date(poolNow + 60 * 60 * 1000).toISOString()
    let poolSnapshot = {
      providerId: 'google-antigravity-acp',
      status: 'ok',
      source: 'active',
      windows: [
        { id: 'claude-pool', name: 'Claude and GPT models', used: 100, status: 'rejected', resetsAt: resetAt, pool: 'Claude and GPT models' },
        { id: 'gemini-pool', name: 'Gemini Models', used: 0, status: 'ok', pool: 'Gemini Models' },
      ],
    }
    const poolCatalog = ['gemini-4-neon', 'claude-opus-5-5', 'claude-sonnet-5-5']
    const poolAdapterModels = [
      { id: 'gemini-4-neon-low', api: 'openai-completions' },
      { id: 'gemini-4-neon-medium', api: 'openai-completions' },
      { id: 'gemini-4-neon-high', api: 'openai-completions' },
      { id: 'gemini-4-neon-xhigh', api: 'openai-completions' },
      { id: 'claude-opus-5-5-low', api: 'openai-completions' },
      { id: 'claude-opus-5-5-medium', api: 'openai-completions' },
      { id: 'claude-opus-5-5-high', api: 'openai-completions' },
      { id: 'claude-sonnet-5-5-medium', api: 'openai-completions' },
    ]
    const poolMgr = new SharingManager({
      dataRoot: tmp,
      credentialStore: {
        read: async () => undefined,
        modify: async (_id, fn) => fn(undefined),
        delete: async () => {},
      },
      origin,
      getAccessToken: async () => ({ accessToken: 'tok', origin }),
      listProviders: async () => [{ providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' }],
      listAdapterModels: async () => poolAdapterModels,
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async (_providerId, { body }) => {
        const parsed = JSON.parse(new TextDecoder().decode(body))
        dispatchBodies.push(parsed)
        return new Response(JSON.stringify({
          id: 'chatcmpl-pool',
          object: 'chat.completion',
          created: 1,
          model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      fetchFn: async (url, init) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          return new Response(JSON.stringify({ sharableModels: poolCatalog }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        if (u.includes('/v2/provider/desktop/sync')) {
          syncPayloads.push(JSON.parse(String(init?.body ?? '{}')))
          return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
      },
      getQuotaSnapshot: (providerId) => providerId === 'google-antigravity-acp' ? poolSnapshot : undefined,
      getSettings: () => poolSettings,
      setSettings: (partial) => {
        Object.assign(poolSettings, partial)
        if (partial.pausedProviders) poolSettings.pausedProviders = { ...poolSettings.pausedProviders, ...partial.pausedProviders }
        return poolSettings
      },
      nowFn: () => poolNow,
    })
    poolMgr.ws = { readyState: 1, send: (s) => poolFrames.push(JSON.parse(s)) }
    await poolMgr.fetchServerStatus(true)
    const mappings = poolMgr.getMappings()
    eq(mappings.find((m) => m.catalogModelId === 'gemini-4-neon')?.upstreamModelId, 'gemini-4-neon-medium')
    eq(mappings.find((m) => m.catalogModelId === 'claude-opus-5-5')?.upstreamModelId, 'claude-opus-5-5-medium')
    // sync excludes exhausted Claude/GPT pool but still advertises healthy Gemini pool
    await poolMgr.sync()
    const poolSync = syncPayloads[syncPayloads.length - 1]
    ok(poolSync.models.some((m) => m.modelId === 'gemini-4-neon'), 'healthy Gemini pool still synced')
    ok(!poolSync.models.some((m) => m.modelId === 'claude-opus-5-5' || m.modelId === 'claude-sonnet-5-5'), 'exhausted Claude/GPT pool models excluded from sync')
    // healthy pool dispatch succeeds and forwards the chosen effort variant
    await poolMgr.handlePlatformRequest({ request_id: 'pool-gemini', vendor: 'openai', model_id: 'gemini-4-neon', body: { model: 'gemini-4-neon', messages: [], stream: false } })
    ok(poolFrames.some((f) => f.type === 'provider.response' && f.request_id === 'pool-gemini'), 'Gemini pool dispatch succeeded')
    ok(dispatchBodies.some((b) => b.model === 'gemini-4-neon-medium'), 'upstream effort variant forwarded')
    // exhausted pool dispatch is busy while provider itself is not globally cooled
    await poolMgr.handlePlatformRequest({ request_id: 'pool-claude', vendor: 'openai', model_id: 'claude-opus-5-5', body: { model: 'claude-opus-5-5', messages: [], stream: false } })
    const claudeErr = poolFrames.find((f) => f.type === 'provider.error' && f.request_id === 'pool-claude')
    eq(claudeErr?.code, 'busy')
    eq(claudeErr?.message, 'provider temporarily cooling down')
    const poolStatus = await poolMgr.getStatus()
    const anti = poolStatus.providers.find((p) => p.providerId === 'google-antigravity-acp')
    eq(anti.state, 'on')
    eq(anti.autoPauseReason, undefined)
    ok(anti.matchedModels.includes('gemini-4-neon'), 'healthy pool model remains listed')
    ok(!anti.matchedModels.includes('claude-opus-5-5'), 'cooled pool model omitted from status')
    // when every pool is exhausted the whole provider cools down
    poolSnapshot = {
      ...poolSnapshot,
      windows: [
        poolSnapshot.windows[0],
        { id: 'gemini-pool', name: 'Gemini Models', used: 97, status: 'rejected', resetsAt: resetAt, pool: 'Gemini Models' },
      ],
    }
    const allPoolsStatus = await poolMgr.getStatus()
    const antiAll = allPoolsStatus.providers.find((p) => p.providerId === 'google-antigravity-acp')
    eq(antiAll.autoPauseReason, 'quota_threshold')
    deep(antiAll.matchedModels, [])
    await poolMgr.handlePlatformRequest({ request_id: 'pool-all-busy', vendor: 'openai', model_id: 'gemini-4-neon', body: { model: 'gemini-4-neon', messages: [], stream: false } })
    const allBusy = poolFrames.find((f) => f.type === 'provider.error' && f.request_id === 'pool-all-busy')
    eq(allBusy?.code, 'busy')
    eq(allBusy?.message, 'provider temporarily cooling down')
  }

  // ── sharing: prefer direct HTTP adapters over the local ACP subprocess ──
  // Regression gate: when `omp-pass` (direct HTTP) and `google-antigravity-acp`
  // (local ACP subprocess) both map a catalog model, the ACP adapter must sort
  // last so direct HTTP wins; the ACP adapter remains the fallback for
  // Antigravity-exclusive models and for overflow when direct HTTP is saturated.
  {
    const prefFrames = []
    const dispatch = []
    const localInFlight = {}
    const prefSettings = {
      enabled: true,
      pausedProviders: {},
      maxConcurrencyPerProvider: 3,
      providerLimits: {},
    }
    const prefCatalog = ['gemini-4-neon', 'claude-sonnet-5-5', 'gemini-helium']
    const prefMgr = new SharingManager({
      dataRoot: tmp,
      credentialStore: {
        read: async () => undefined,
        modify: async (_id, fn) => fn(undefined),
        delete: async () => {},
      },
      origin,
      getAccessToken: async () => ({ accessToken: 'tok', origin }),
      listProviders: async () => [
        { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' },
        { providerId: 'omp-pass', displayName: 'OMP', signedIn: true, defaultApi: 'openai-completions' },
      ],
      listAdapterModels: async (id) => id === 'google-antigravity-acp'
        ? [
            { id: 'gemini-4-neon-medium', api: 'openai-completions' },
            { id: 'claude-sonnet-5-5-medium', api: 'openai-completions' },
            { id: 'gemini-helium-minimal', api: 'openai-completions' },
          ]
        : [
            { id: 'gemini-4-neon', api: 'openai-completions' },
            { id: 'claude-sonnet-5-5', api: 'anthropic-messages' },
          ],
      getCredential: async () => ({ access: 'tok' }),
      getLocalInFlightCount: (id) => localInFlight[id] ?? 0,
      callAdapter: async (providerId, { path, body }) => {
        const parsed = JSON.parse(new TextDecoder().decode(body))
        dispatch.push({ providerId, path, model: parsed.model })
        if (path === '/v1/messages') {
          return new Response(JSON.stringify({
            id: 'msg_pref', type: 'message', role: 'assistant',
            content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(JSON.stringify({
          id: 'chatcmpl-pref', object: 'chat.completion', created: 1, model: parsed.model,
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      fetchFn: async (url) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          return new Response(JSON.stringify({ sharableModels: prefCatalog }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
      },
      getSettings: () => prefSettings,
      setSettings: (partial) => {
        Object.assign(prefSettings, partial)
        if (partial.pausedProviders) prefSettings.pausedProviders = { ...prefSettings.pausedProviders, ...partial.pausedProviders }
        return prefSettings
      },
    })
    prefMgr.ws = { readyState: 1, send: (s) => prefFrames.push(JSON.parse(s)) }
    await prefMgr.fetchServerStatus(true)
    const prefMappings = prefMgr.getMappings()
    ok(prefMappings.some((m) => m.catalogModelId === 'gemini-4-neon' && m.adapterId === 'google-antigravity-acp'), 'ACP maps gemini-4-neon')
    ok(prefMappings.some((m) => m.catalogModelId === 'gemini-4-neon' && m.adapterId === 'omp-pass'), 'omp-pass maps gemini-4-neon')
    ok(prefMappings.some((m) => m.catalogModelId === 'claude-sonnet-5-5' && m.adapterId === 'omp-pass' && m.nativeApi === 'anthropic-messages'), 'omp-pass maps claude-sonnet-5-5 via anthropic-messages')

    // 1) both direct (omp-pass) and ACP map gemini-4-neon via openai-completions:
    //    OpenAI-vendor relay must route to omp-pass first, NOT the ACP adapter.
    await prefMgr.handlePlatformRequest({ request_id: 'pref-1', vendor: 'openai', model_id: 'gemini-4-neon', body: { model: 'gemini-4-neon', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'omp-pass', 'openai relay prefers direct omp-pass over ACP for gemini-4-neon')
    eq(dispatch[dispatch.length - 1].model, 'gemini-4-neon')

    // 2) claude-sonnet-5-5 mapped by both: BOTH vendors must prefer omp-pass
    //    (even though the ACP mapping's nativeApi ranks better for openai).
    await prefMgr.handlePlatformRequest({ request_id: 'pref-2-openai', vendor: 'openai', model_id: 'claude-sonnet-5-5', body: { model: 'claude-sonnet-5-5', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'omp-pass', 'openai vendor prefers direct omp-pass for claude-sonnet-5-5')
    await prefMgr.handlePlatformRequest({ request_id: 'pref-2-anthropic', vendor: 'anthropic', model_id: 'claude-sonnet-5-5', body: { model: 'claude-sonnet-5-5', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'omp-pass', 'anthropic vendor prefers direct omp-pass for claude-sonnet-5-5')

    // 3a) omp-pass saturated at maxConcurrency (in-flight local request): overflow to ACP.
    prefSettings.providerLimits['omp-pass'] = { maxConcurrency: 1, maxRpm: 100 }
    localInFlight['omp-pass'] = 1
    await prefMgr.handlePlatformRequest({ request_id: 'pref-3-conc', vendor: 'openai', model_id: 'gemini-4-neon', body: { model: 'gemini-4-neon', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'google-antigravity-acp', 'saturated omp-pass overflows to ACP')
    eq(dispatch[dispatch.length - 1].model, 'gemini-4-neon-medium', 'ACP overflow forwards its effort variant')
    localInFlight['omp-pass'] = 0

    // 3b) omp-pass paused: overflow to ACP.
    prefSettings.pausedProviders['omp-pass'] = true
    await prefMgr.handlePlatformRequest({ request_id: 'pref-3-paused', vendor: 'openai', model_id: 'claude-sonnet-5-5', body: { model: 'claude-sonnet-5-5', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'google-antigravity-acp', 'paused omp-pass overflows to ACP')
    prefSettings.pausedProviders['omp-pass'] = false

    // 4) Antigravity-exclusive model still routes directly to the ACP adapter.
    await prefMgr.handlePlatformRequest({ request_id: 'pref-4', vendor: 'openai', model_id: 'gemini-helium', body: { model: 'gemini-helium', messages: [], stream: false } })
    eq(dispatch[dispatch.length - 1].providerId, 'google-antigravity-acp', 'gemini-helium routes to ACP')
    eq(dispatch[dispatch.length - 1].model, 'gemini-helium-minimal', 'gemini-helium uses the ACP upstream variant')
  }

  // #55: provider-wide window (no pool/models) still cools the entire provider
  {
    const wideFrames = []
    let wideDispatchCount = 0
    const wideNow = Date.now()
    const wideSettings = {
      enabled: true,
      pausedProviders: {},
      maxConcurrencyPerProvider: 3,
      providerLimits: { 'chatgpt-api': { maxConcurrency: 3, maxRpm: 100 } },
    }
    const wideSnapshot = {
      providerId: 'chatgpt-api',
      status: 'ok',
      source: 'passive',
      windows: [{ id: '5h', name: '5h', used: 96, status: 'rejected', resetsAt: new Date(wideNow + 60 * 60 * 1000).toISOString() }],
    }
    const wideMgr = new SharingManager({
      dataRoot: tmp,
      credentialStore: {
        read: async () => undefined,
        modify: async (_id, fn) => fn(undefined),
        delete: async () => {},
      },
      origin,
      getAccessToken: async () => ({ accessToken: 'tok', origin }),
      listProviders: async () => [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' }],
      listAdapterModels: async () => [{ id: 'gpt-5.5', api: 'openai-responses' }],
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => { wideDispatchCount += 1; return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }) },
      fetchFn: async (url) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          return new Response(JSON.stringify({ sharableModels: ['gpt-5.5'] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
      },
      getQuotaSnapshot: (providerId) => providerId === 'chatgpt-api' ? wideSnapshot : undefined,
      getSettings: () => wideSettings,
      setSettings: (partial) => Object.assign(wideSettings, partial),
      nowFn: () => wideNow,
    })
    wideMgr.ws = { readyState: 1, send: (s) => wideFrames.push(JSON.parse(s)) }
    await wideMgr.fetchServerStatus(true)
    await wideMgr.handlePlatformRequest({ request_id: 'wide-1', vendor: 'openai', model_id: 'gpt-5.5', body: { model: 'gpt-5.5', messages: [], stream: false } })
    const wideErr = wideFrames.find((f) => f.type === 'provider.error' && f.request_id === 'wide-1')
    eq(wideErr?.code, 'busy')
    eq(wideErr?.message, 'provider temporarily cooling down')
    eq(wideDispatchCount, 0)
    const wideStatus = await wideMgr.getStatus()
    eq(wideStatus.providers.find((p) => p.providerId === 'chatgpt-api').autoPauseReason, 'quota_threshold')
  }

  // ── #60 local-first combined concurrency limit ──
  {
    const concFrames = []
    let localInFlight = 1
    let activeCalls = 0
    const gateResolvers = []
    const concSettings = {
      enabled: true,
      pausedProviders: {},
      maxConcurrencyPerProvider: 3,
      providerLimits: { 'chatgpt-api': { maxConcurrency: 3, maxRpm: 100 } },
    }
    const concMgr = new SharingManager({
      dataRoot: tmp,
      credentialStore: {
        read: async () => undefined,
        modify: async (_id, fn) => fn(undefined),
        delete: async () => {},
      },
      origin,
      getAccessToken: async () => ({ accessToken: 'tok', origin }),
      listProviders: async () => [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-completions' }],
      listAdapterModels: async () => [{ id: 'gpt-5.5', api: 'openai-completions' }],
      getCredential: async () => ({ access: 'tok' }),
      getLocalInFlightCount: () => localInFlight,
      callAdapter: async () => {
        activeCalls += 1
        await new Promise((resolve) => gateResolvers.push(resolve))
        return new Response(JSON.stringify({
          id: 'chatcmpl-conc',
          object: 'chat.completion',
          created: 1,
          model: 'gpt-5.5',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      },
      fetchFn: async (url) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          return new Response(JSON.stringify({ sharableModels: ['gpt-5.5'] }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
      },
      getSettings: () => concSettings,
      setSettings: (partial) => Object.assign(concSettings, partial),
    })
    concMgr.ws = { readyState: 1, send: (s) => concFrames.push(JSON.parse(s)) }
    await concMgr.fetchServerStatus(true)
    const req = (request_id) => ({ request_id, vendor: 'openai', model_id: 'gpt-5.5', body: { model: 'gpt-5.5', messages: [], stream: false } })
    const p1 = concMgr.handlePlatformRequest(req('conc-1'))
    const p2 = concMgr.handlePlatformRequest(req('conc-2'))
    await waitFor(() => activeCalls === 2)
    await concMgr.handlePlatformRequest(req('conc-3'))
    const concErr = concFrames.find((f) => f.type === 'provider.error' && f.request_id === 'conc-3')
    eq(concErr?.code, 'busy')
    eq(concErr?.message, 'provider concurrency limit reached')
    eq(activeCalls, 2, 'local 1 + sharing 2 reaches maxConcurrency 3')
    localInFlight = 3
    await concMgr.handlePlatformRequest(req('conc-4'))
    const concErr4 = concFrames.find((f) => f.type === 'provider.error' && f.request_id === 'conc-4')
    eq(concErr4?.code, 'busy')
    eq(concErr4?.message, 'provider concurrency limit reached')
    eq(activeCalls, 2, 'P2P yields immediately when local in-flight fills concurrency')
    for (const resolve of gateResolvers.splice(0)) resolve()
    await Promise.all([p1, p2])
    ok(concFrames.some((f) => f.type === 'provider.response' && f.request_id === 'conc-1'), 'first P2P dispatch completes')
    ok(concFrames.some((f) => f.type === 'provider.response' && f.request_id === 'conc-2'), 'second P2P dispatch completes')
  }

  // IPC + preload wiring (source pins)
  const ipcSrc = readFileSync(new URL('../ipc.ts', import.meta.url), 'utf8')
  for (const ch of ['modelAuth:sharingGetStatus', 'modelAuth:sharingSetEnabled', 'modelAuth:sharingSetProviderPaused', 'modelAuth:sharingSendPayoutAddressCode', 'modelAuth:sharingSetPayoutAddress', 'modelAuth:sharingRequestPayout', 'modelAuth:sharingTransferToBalance', 'modelAuth:sharingSetProviderLimits', 'modelAuth:sharingSetProviderExcludedModels', 'modelAuth:sharingRecheckChatgptDowngrade']) ok(ipcSrc.includes(`'${ch}'`), ch)
  const preloadSrc = readFileSync(new URL('../../../../preload/index.ts', import.meta.url), 'utf8')
  for (const m of ['modelAuthSharingGetStatus', 'modelAuthSharingSetEnabled', 'modelAuthSharingSetProviderPaused', 'modelAuthSharingSendPayoutAddressCode', 'modelAuthSharingSetPayoutAddress', 'modelAuthSharingRequestPayout', 'modelAuthSharingTransferToBalance', 'modelAuthSharingSetProviderLimits', 'modelAuthSharingSetProviderExcludedModels', 'modelAuthSharingRecheckChatgptDowngrade']) ok(preloadSrc.includes(m), m)
  ok(preloadSrc.includes("'modelAuth:sharingGetStatus'"))
} finally {
  await mgr.stopAndDrain(200).catch(() => {})
  for (const s of sockets) { try { s.destroy() } catch {} }
  await new Promise((r) => server.close(r))
  rmSync(tmp, { recursive: true, force: true })
}

// ── #65 grok-oauth sharing flow: sync + WS dispatch through real adapter ──
{
  const grokTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-grok-'))
  const grokStore = new Map()
  const grokFrames = []
  const capturedResponses = []
  const syncBodiesGrok = []
  const passiveSnapshots = []
  let grokResponsesCalls = 0
  let nextGrokStatus = 200
  let grokNow = Date.now()
  let grokProtocolConfig = null
  let grokSettings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
  }
  const grokCredential = {
    type: 'oauth',
    access: 'grok-access-token',
    refresh: 'grok-refresh-token',
    expires: Date.now() + 3600_000,
    plan: 'xAI (Grok)',
  }
  const grokAdapter = createGrokOAuthAdapter()
  const originalGrokVersion = getGrokClientVersion()
  const realFetch = globalThis.fetch
  const grokSse = [
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"hello grok"}',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"r-grok","status":"completed","usage":{"input_tokens":20,"output_tokens":5}}}',
  ].join('\n\n') + '\n\n'
  const jsonResponse = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
  globalThis.fetch = async (input, init) => {
    const url = String(input)
    if (url.includes('/v2/provider/desktop/status')) {
      return jsonResponse({ sharableModels: ['grok-4.7'], shareBps: 8000, earnings: null, transfers: [] })
    }
    if (url.includes('/v2/provider/desktop/sync')) {
      syncBodiesGrok.push(JSON.parse(String(init?.body ?? '{}')))
      return jsonResponse({ nodePublicId: 'fpn_desktop_grok', secret: 'fatiao_node_GROK', nodeId: 'grok-node' })
    }
    if (url.includes('/api/bsc/payouts')) return jsonResponse({ payouts: [] })
    if (url === 'https://cli-chat-proxy.grok.com/v1/responses') {
      grokResponsesCalls += 1
      const raw = init?.body ? Buffer.from(init.body).toString('utf8') : '{}'
      capturedResponses.push({ url, init, body: JSON.parse(raw) })
      if (nextGrokStatus === 429) {
        nextGrokStatus = 200
        return new Response('{}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '30' } })
      }
      return new Response(grokSse, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    throw new Error(`unexpected grok fetch: ${url}`)
  }
  const grokMgr = new SharingManager({
    dataRoot: grokTmp,
    credentialStore: {
      read: async (id) => grokStore.get(id),
      modify: async (id, fn) => { const next = await fn(grokStore.get(id)); if (next) grokStore.set(id, next); return next },
      delete: async (id) => { grokStore.delete(id) },
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'fatiao-access', origin: 'https://fatiaoai.example' }),
    listProviders: async () => [{ providerId: 'grok-oauth', displayName: 'Grok', signedIn: true, defaultApi: 'openai-responses' }],
    listAdapterModels: async (id) => id === 'grok-oauth' ? [{ id: 'grok-4.7', api: 'openai-responses' }] : [],
    getCredential: async () => grokCredential,
    callAdapter: async (_providerId, args) => grokAdapter.forwardRequest(
      {
        dataRoot: grokTmp,
        signal: args.signal,
        getCredential: async () => args.credential,
        forceRefresh: async () => args.credential,
        onResponse: async () => {},
      },
      { method: 'POST', path: args.path, search: '', headers: { 'content-type': 'application/json' }, body: args.body },
    ),
    onPassiveResponse: async (providerId, res) => {
      const snap = await grokAdapter.onPassiveResponse({ dataRoot: grokTmp, signal: AbortSignal.timeout(5000) }, res)
      if (snap) passiveSnapshots.push(snap)
      return snap
    },
    onProtocolConfig: (cfg) => {
      grokProtocolConfig = cfg
      if (cfg.grokClientVersion) setGrokClientVersion(cfg.grokClientVersion)
    },
    getSettings: () => grokSettings,
    setSettings: (partial) => {
      grokSettings = {
        ...grokSettings,
        ...partial,
        pausedProviders: { ...grokSettings.pausedProviders, ...(partial.pausedProviders ?? {}) },
      }
      return grokSettings
    },
    nowFn: () => grokNow,
  })
  grokMgr.ws = { readyState: 1, send: (raw) => grokFrames.push(JSON.parse(raw)) }
  grokMgr.wsOpened = true
  try {
    await grokMgr.fetchServerStatus(true)
    await grokMgr.sync()
    const syncBody = syncBodiesGrok[syncBodiesGrok.length - 1]
    ok(syncBody.models.some((m) => m.modelId === 'grok-4.7'), 'grok-oauth sync advertises grok-4.7')

    await grokMgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.welcome',
      heartbeat_interval_ms: 60000,
      protocol_config: { grok_client_version: '1.9.8' },
    }))
    eq(grokProtocolConfig?.grokClientVersion, '1.9.8', 'platform.welcome propagates protocol_config.grok_client_version')
    eq(getGrokClientVersion(), '1.9.8', 'grok runtime version updated from protocol_config')

    const request = async (id, vendor, stream) => {
      const body = vendor === 'openai'
        ? { model: 'grok-4.7', messages: [{ role: 'user', content: 'hi' }], stream }
        : { model: 'grok-4.7', system: 's', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64, stream }
      await grokMgr.handlePlatformMessage(JSON.stringify({ type: 'platform.request', request_id: id, vendor, model_id: 'grok-4.7', body }))
      await waitFor(() => grokFrames.some((f) => f.request_id === id && (f.type === 'provider.done' || f.type === 'provider.response' || f.type === 'provider.error')))
      return grokFrames.find((f) => f.request_id === id && (f.type === 'provider.done' || f.type === 'provider.response' || f.type === 'provider.error'))
    }

    // OpenAI client, non-streaming
    await request('grok-oai-json', 'openai', false)
    const oaiJson = grokFrames.find((f) => f.type === 'provider.response' && f.request_id === 'grok-oai-json')
    ok(oaiJson, 'grok openai non-stream response emitted')
    eq(oaiJson.body.choices[0].message.content, 'hello grok')
    eq(oaiJson.body.choices[0].finish_reason, 'stop')
    deep(oaiJson.usage, { input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, 'grok openai non-stream real usage')

    // OpenAI client, streaming
    await request('grok-oai-stream', 'openai', true)
    ok(grokFrames.some((f) => f.type === 'provider.chunk' && f.request_id === 'grok-oai-stream' && String(f.data).includes('hello grok')), 'grok openai stream emits text chunk')
    const oaiDone = grokFrames.find((f) => f.type === 'provider.done' && f.request_id === 'grok-oai-stream')
    deep(oaiDone.usage, { input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, 'grok openai stream real usage')

    // Anthropic client, non-streaming
    await request('grok-anth-json', 'anthropic', false)
    const anthJson = grokFrames.find((f) => f.type === 'provider.response' && f.request_id === 'grok-anth-json')
    ok(anthJson, 'grok anthropic non-stream response emitted')
    eq(anthJson.body.stop_reason, 'end_turn')
    eq(anthJson.body.content.find((b) => b.type === 'text')?.text, 'hello grok')
    deep(anthJson.usage, { input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, 'grok anthropic non-stream real usage')

    // Anthropic client, streaming
    await request('grok-anth-stream', 'anthropic', true)
    ok(grokFrames.some((f) => f.type === 'provider.chunk' && f.request_id === 'grok-anth-stream' && String(f.data).includes('text_delta')), 'grok anthropic stream emits text_delta')
    ok(grokFrames.some((f) => f.type === 'provider.chunk' && f.request_id === 'grok-anth-stream' && String(f.data).includes('message_stop')), 'grok anthropic stream emits message_stop')
    const anthDone = grokFrames.find((f) => f.type === 'provider.done' && f.request_id === 'grok-anth-stream')
    deep(anthDone.usage, { input_tokens: 20, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 }, 'grok anthropic stream real usage')

    eq(capturedResponses.length, 4, 'all four relays called the Grok CLI proxy')
    for (const captured of capturedResponses) {
      eq(captured.url, 'https://cli-chat-proxy.grok.com/v1/responses', 'grok relay targets CLI proxy /v1/responses')
      eq(captured.body.store, false, 'grok relay request sets store:false')
      eq(captured.body.model, 'grok-4.7', 'grok relay sends upstream model id')
      const headers = new Headers(captured.init.headers)
      eq(headers.get('authorization'), 'Bearer grok-access-token', 'grok relay uses OAuth bearer')
      eq(headers.get('user-agent'), 'grok-cli/1.9.8', 'grok relay sends runtime CLI User-Agent')
      eq(headers.get('x-grok-client-version'), '1.9.8', 'grok relay sends runtime client version')
      eq(headers.get('x-xai-token-auth'), 'xai-grok-cli', 'grok relay sends CLI token auth identity')
      eq(headers.get('x-grok-client-identifier'), 'grok-shell', 'grok relay sends CLI identifier')
      eq(headers.get('x-grok-client-surface'), 'cli', 'grok relay sends CLI surface')
    }

    // 429 passive quota snapshot + cooldown
    nextGrokStatus = 429
    const rateErr = await request('grok-429', 'openai', false)
    eq(rateErr?.type, 'provider.error')
    eq(rateErr.code, 'busy')
    ok(grokFrames.some((f) => f.type === 'provider.event' && f.event_type === 'provider_cooldown' && f.severity === 'warn' && f.reason === 'rate_limited' && f.meta?.adapter_id === 'grok-oauth' && f.meta?.cooldown_sec === 30), '429 cooldown emits provider.event frame')
    ok(passiveSnapshots.some((snap) => snap.providerId === 'grok-oauth' && snap.source === 'passive' && snap.windows.some((w) => w.status === 'rejected')), 'grok 429 triggers onPassiveResponse rate-limit snapshot')
    const callsBeforeCooldown = grokResponsesCalls
    const cooldownErr = await request('grok-cooldown', 'openai', false)
    eq(cooldownErr?.code, 'busy', 'grok cooldown blocks next request')
    eq(grokResponsesCalls, callsBeforeCooldown, 'cooldown refuses without upstream fetch')
    const cooldownStatus = await grokMgr.getStatus()
    eq(cooldownStatus.providers.find((p) => p.providerId === 'grok-oauth')?.autoPauseReason, 'rate_limited', 'grok cooldown reason visible in status')

    // per-provider limits + pause/resume
    const limited = await grokMgr.setProviderLimits('grok-oauth', { maxConcurrency: 2, maxRpm: 10 })
    eq(limited.providers.find((p) => p.providerId === 'grok-oauth')?.maxConcurrency, 2, 'grok setProviderLimits maxConcurrency persisted')
    eq(limited.providers.find((p) => p.providerId === 'grok-oauth')?.maxRpm, 10, 'grok setProviderLimits maxRpm persisted')
    const pausedStatus = await grokMgr.setProviderPaused('grok-oauth', true)
    eq(pausedStatus.providers.find((p) => p.providerId === 'grok-oauth')?.state, 'paused', 'grok provider pause reflected')
    const pausedErr = await request('grok-paused', 'openai', false)
    eq(pausedErr?.code, 'provider_unavailable', 'paused grok provider refuses dispatch')
    const resumedStatus = await grokMgr.setProviderPaused('grok-oauth', false)
    eq(resumedStatus.providers.find((p) => p.providerId === 'grok-oauth')?.state, 'on', 'grok provider resume reflected')
    const resumed = await request('grok-resumed', 'openai', false)
    eq(resumed?.type, 'provider.response', 'resumed grok provider dispatches again')
    eq(grokResponsesCalls, callsBeforeCooldown + 1, 'resume clears cooldown and hits upstream once')
  } finally {
    setGrokClientVersion(originalGrokVersion)
    globalThis.fetch = realFetch
    await grokMgr.stopAndDrain(100, { syncDisabled: false }).catch(() => {})
    rmSync(grokTmp, { recursive: true, force: true })
  }
}

// ── #69 Kimi & MiniMax quota backoff normalization ──
{
  const quotaTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-quota69-'))
  const quotaNow = Date.now()
  const resetAt = new Date(quotaNow + 60 * 60 * 1000).toISOString()
  const quotaFrames = []
  const quotaSyncBodies = []
  const quotaCatalog = ['kimi-k3.1-pro', 'minimax-m4']
  const quotaSettings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
  }
  let quotaSnapshots = {}
  let lastQuotaDispatch = null
  const quotaMgr = new SharingManager({
    dataRoot: quotaTmp,
    credentialStore: {
      read: async () => undefined,
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => [
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, defaultApi: 'openai-completions' },
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, defaultApi: 'anthropic-messages' },
    ],
    listAdapterModels: async (id) => id === 'kimi-oauth'
      ? [{ id: 'k3.1-pro', api: 'openai-completions' }]
      : id === 'minimax-oauth'
        ? [{ id: 'MiniMax-M4', api: 'anthropic-messages' }]
        : [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async (providerId, { body }) => {
      const parsed = JSON.parse(new TextDecoder().decode(body))
      lastQuotaDispatch = { providerId, body: parsed }
      return new Response(JSON.stringify({
        id: 'chatcmpl-quota',
        object: 'chat.completion',
        created: 1,
        model: parsed.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    fetchFn: async (url, init) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return new Response(JSON.stringify({ sharableModels: quotaCatalog }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        quotaSyncBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getQuotaSnapshot: (providerId) => quotaSnapshots[providerId],
    getSettings: () => quotaSettings,
    setSettings: (partial) => Object.assign(quotaSettings, partial),
    nowFn: () => quotaNow,
  })
  quotaMgr.ws = { readyState: 1, send: (raw) => quotaFrames.push(JSON.parse(raw)) }
  try {
    await quotaMgr.fetchServerStatus(true)
    const kimiMapping = quotaMgr.getMappings().find((m) => m.adapterId === 'kimi-oauth')
    const mmMapping = quotaMgr.getMappings().find((m) => m.adapterId === 'minimax-oauth')
    ok(kimiMapping && kimiMapping.catalogModelId === 'kimi-k3.1-pro' && kimiMapping.upstreamModelId === 'k3.1-pro', 'Kimi mapping uses prefixed catalog id')
    ok(mmMapping && mmMapping.catalogModelId === 'minimax-m4' && mmMapping.upstreamModelId === 'MiniMax-M4', 'MiniMax mapping canonicalizes upstream id')

    const healthyKimi = {
      providerId: 'kimi-oauth',
      status: 'ok',
      source: 'active',
      windows: [{ id: 'kimi-HOUR-5', name: '5h', used: 100, limit: 500, status: 'ok', resetsAt: resetAt }],
    }
    const healthyMiniMax = {
      providerId: 'minimax-oauth',
      status: 'ok',
      source: 'active',
      windows: [{ id: 'minimax-interval', name: 'Interval', used: 40, limit: 100, status: 'ok', models: ['MiniMax-M4'], resetsAt: resetAt }],
    }
    eq(quotaMgr.evaluateQuotaBackoff('kimi-oauth', healthyKimi), false, 'Kimi 100/500 is 20% used, not >=95%')
    ok(!quotaMgr.isMappingInQuotaCooldown(kimiMapping, quotaNow), 'healthy Kimi mapping stays routable')
    eq(quotaMgr.evaluateQuotaBackoff('minimax-oauth', healthyMiniMax), false, 'MiniMax 40/100 stays routable')
    quotaSnapshots = { 'kimi-oauth': healthyKimi, 'minimax-oauth': healthyMiniMax }
    await quotaMgr.sync()
    ok(quotaSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'healthy Kimi model synced')
    ok(quotaSyncBodies.at(-1).models.some((m) => m.modelId === 'minimax-m4'), 'healthy MiniMax model synced')
    await quotaMgr.handlePlatformRequest({
      request_id: 'quota-kimi-healthy',
      vendor: 'openai',
      model_id: 'kimi-k3.1-pro',
      body: { model: 'kimi-k3.1-pro', messages: [], stream: false },
    })
    ok(quotaFrames.some((f) => f.type === 'provider.response' && f.request_id === 'quota-kimi-healthy'), 'healthy Kimi 100/500 remains dispatchable')
    eq(lastQuotaDispatch?.body?.model, 'k3.1-pro', 'healthy Kimi dispatch forwards upstream k3.1-pro')

    const exhaustedMiniMax = {
      providerId: 'minimax-oauth',
      status: 'ok',
      source: 'active',
      windows: [{ id: 'minimax-interval', name: 'Interval', used: 96, limit: 100, status: 'warn', models: ['MiniMax-M4'], resetsAt: resetAt }],
    }
    eq(quotaMgr.evaluateQuotaBackoff('minimax-oauth', exhaustedMiniMax), true, 'MiniMax minimax-interval >=95% cools down')
    ok(quotaMgr.isMappingInQuotaCooldown(mmMapping, quotaNow), 'exhausted MiniMax mapping is in quota cooldown')
    quotaSnapshots = { 'kimi-oauth': healthyKimi, 'minimax-oauth': exhaustedMiniMax }
    await quotaMgr.sync()
    ok(!quotaSyncBodies.at(-1).models.some((m) => m.modelId === 'minimax-m4'), 'exhausted MiniMax model excluded from sync')
    ok(quotaSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'healthy Kimi remains synced while MiniMax cooled')

    const exhaustedKimi = {
      providerId: 'kimi-oauth',
      status: 'ok',
      source: 'active',
      windows: [{ id: 'kimi-HOUR-5', name: '5h', used: 480, limit: 500, status: 'ok', resetsAt: resetAt }],
    }
    eq(quotaMgr.evaluateQuotaBackoff('kimi-oauth', exhaustedKimi), true, 'Kimi 480/500 (96%) cools down')
    ok(quotaMgr.isMappingInQuotaCooldown(kimiMapping, quotaNow), 'exhausted Kimi mapping is in quota cooldown')
    quotaSnapshots = { 'kimi-oauth': exhaustedKimi, 'minimax-oauth': exhaustedMiniMax }
    await quotaMgr.sync()
    ok(!quotaSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'exhausted Kimi model excluded from sync')
    await quotaMgr.handlePlatformRequest({
      request_id: 'quota-kimi-exhausted',
      vendor: 'openai',
      model_id: 'kimi-k3.1-pro',
      body: { model: 'kimi-k3.1-pro', messages: [], stream: false },
    })
    const kimiBusy = quotaFrames.find((f) => f.type === 'provider.error' && f.request_id === 'quota-kimi-exhausted')
    eq(kimiBusy?.code, 'busy', 'exhausted Kimi refuses dispatch as busy')
    eq(kimiBusy?.message, 'provider temporarily cooling down', 'exhausted Kimi busy reason is quota cooldown')
  } finally {
    rmSync(quotaTmp, { recursive: true, force: true })
  }
}

// ── #69 Kimi & MiniMax end-to-end sync + WS dispatch (OpenAI & Anthropic, stream & non-stream) ──
{
  const e2eTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-kimi-minimax-'))
  const e2eFrames = []
  const e2eDispatched = []
  const e2eSyncBodies = []
  const e2eSettings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
  }
  const e2eJson = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } })
  const e2eSse = (frames) => new Response(frames.join('\n\n') + '\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } })
  const kimiStreamFrames = [
    'data: ' + JSON.stringify({ id: 'chatcmpl-k', object: 'chat.completion.chunk', model: 'k3.1-pro', choices: [{ index: 0, delta: { role: 'assistant', content: 'kimi stream' } }] }),
    'data: ' + JSON.stringify({ id: 'chatcmpl-k', object: 'chat.completion.chunk', model: 'k3.1-pro', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    'data: ' + JSON.stringify({ id: 'chatcmpl-k', object: 'chat.completion.chunk', model: 'k3.1-pro', choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } } }),
  ]
  const miniMaxStreamFrames = [
    'event: message_start\ndata: ' + JSON.stringify({ type: 'message_start', message: { id: 'msg_m', type: 'message', role: 'assistant', model: 'MiniMax-M4', content: [], usage: { input_tokens: 30, output_tokens: 0, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } } }),
    'event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'mm thought' } }),
    'event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 0 }),
    'event: content_block_start\ndata: ' + JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    'event: content_block_delta\ndata: ' + JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'minimax stream' } }),
    'event: content_block_stop\ndata: ' + JSON.stringify({ type: 'content_block_stop', index: 1 }),
    'event: message_delta\ndata: ' + JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
    'event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }),
  ]
  const e2eMgr = new SharingManager({
    dataRoot: e2eTmp,
    credentialStore: {
      read: async () => undefined,
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => [
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, defaultApi: 'openai-completions' },
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, defaultApi: 'anthropic-messages' },
    ],
    listAdapterModels: async (id) => id === 'kimi-oauth'
      ? [{ id: 'k3.1-pro', api: 'openai-completions' }]
      : id === 'minimax-oauth'
        ? [{ id: 'MiniMax-M4', api: 'anthropic-messages' }]
        : [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async (providerId, { path, body }) => {
      const parsed = JSON.parse(new TextDecoder().decode(body))
      e2eDispatched.push({ providerId, path, body: parsed })
      if (providerId === 'kimi-oauth') {
        if (path !== '/v1/chat/completions') throw new Error(`unexpected Kimi path ${path}`)
        if (parsed.stream) return e2eSse(kimiStreamFrames)
        return e2eJson({
          id: 'chatcmpl-k',
          object: 'chat.completion',
          created: 1,
          model: 'k3.1-pro',
          choices: [{ index: 0, message: { role: 'assistant', content: 'kimi ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 100, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 40 } },
        })
      }
      if (providerId === 'minimax-oauth') {
        if (path !== '/v1/messages') throw new Error(`unexpected MiniMax path ${path}`)
        if (parsed.stream) return e2eSse(miniMaxStreamFrames)
        return e2eJson({
          id: 'msg_m',
          type: 'message',
          role: 'assistant',
          model: 'MiniMax-M4',
          content: [
            { type: 'thinking', thinking: 'mm thought', signature: 'sig-mm' },
            { type: 'text', text: 'minimax ok' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 30, output_tokens: 7, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
        })
      }
      throw new Error(`unexpected provider ${providerId}`)
    },
    fetchFn: async (url, init) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return e2eJson({ sharableModels: ['kimi-k3.1-pro', 'minimax-m4'] })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        e2eSyncBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return e2eJson({})
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getSettings: () => e2eSettings,
    setSettings: (partial) => Object.assign(e2eSettings, partial),
  })
  e2eMgr.ws = { readyState: 1, send: (raw) => e2eFrames.push(JSON.parse(raw)) }
  try {
    await e2eMgr.fetchServerStatus(true)
    const e2eMappings = e2eMgr.getMappings()
    eq(e2eMappings.find((m) => m.catalogModelId === 'kimi-k3.1-pro')?.upstreamModelId, 'k3.1-pro', 'Kimi sync mapping routes kimi-k3.1-pro -> k3.1-pro')
    eq(e2eMappings.find((m) => m.catalogModelId === 'minimax-m4')?.upstreamModelId, 'MiniMax-M4', 'MiniMax sync mapping routes minimax-m4 -> MiniMax-M4')
    await e2eMgr.sync()
    const e2eSync = e2eSyncBodies.at(-1)
    ok(e2eSync.models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'sync advertises kimi-k3.1-pro')
    ok(e2eSync.models.some((m) => m.modelId === 'minimax-m4'), 'sync advertises minimax-m4')

    const dispatch = async (id, vendor, modelId, stream) => {
      const body = vendor === 'openai'
        ? { model: modelId, messages: [{ role: 'user', content: 'hi' }], stream }
        : { model: modelId, system: 's', messages: [{ role: 'user', content: 'hi' }], max_tokens: 64, stream }
      await e2eMgr.handlePlatformRequest({ request_id: id, vendor, model_id: modelId, body })
      const terminal = e2eFrames.find((f) => f.request_id === id && (f.type === 'provider.done' || f.type === 'provider.response' || f.type === 'provider.error'))
      const chunks = e2eFrames.filter((f) => f.request_id === id && f.type === 'provider.chunk')
      return {
        terminal,
        chunks,
        chunksText: chunks.map((c) => String(c.data)).join('\n'),
        dispatched: e2eDispatched.at(-1),
      }
    }

    // Kimi: OpenAI client, non-stream
    {
      const r = await dispatch('kimi-oai-json', 'openai', 'kimi-k3.1-pro', false)
      eq(r.dispatched.providerId, 'kimi-oauth')
      eq(r.dispatched.path, '/v1/chat/completions')
      eq(r.dispatched.body.model, 'k3.1-pro', 'Kimi OpenAI non-stream forwards upstream model')
      eq(r.terminal?.type, 'provider.response')
      eq(r.terminal.body.choices[0].message.content, 'kimi ok')
      eq(r.terminal.body.model, 'kimi-k3.1-pro', 'Kimi OpenAI non-stream exposes catalog model')
      deep(r.terminal.usage, { input_tokens: 60, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 0 }, 'Kimi OpenAI non-stream usage carved')
    }
    // Kimi: OpenAI client, stream
    {
      const r = await dispatch('kimi-oai-stream', 'openai', 'kimi-k3.1-pro', true)
      eq(r.dispatched.body.model, 'k3.1-pro', 'Kimi OpenAI stream forwards upstream model')
      eq(r.terminal?.type, 'provider.done')
      deep(r.terminal.usage, { input_tokens: 60, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 0 }, 'Kimi OpenAI stream usage carved')
      ok(r.chunksText.includes('kimi stream'), 'Kimi OpenAI stream emits content')
      ok(r.chunksText.includes('"model":"kimi-k3.1-pro"') && !r.chunksText.includes('"model":"k3.1-pro"'), 'Kimi OpenAI stream rewrites chunk model to catalog')
    }
    // Kimi: Anthropic client, non-stream
    {
      const r = await dispatch('kimi-anth-json', 'anthropic', 'kimi-k3.1-pro', false)
      eq(r.dispatched.path, '/v1/chat/completions')
      eq(r.dispatched.body.model, 'k3.1-pro', 'Kimi Anthropic non-stream forwards upstream model')
      eq(r.terminal?.type, 'provider.response')
      eq(r.terminal.body.model, 'kimi-k3.1-pro')
      eq(r.terminal.body.content.find((b) => b.type === 'text')?.text, 'kimi ok')
      deep(r.terminal.usage, { input_tokens: 60, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 0 }, 'Kimi Anthropic non-stream usage carved')
    }
    // Kimi: Anthropic client, stream
    {
      const r = await dispatch('kimi-anth-stream', 'anthropic', 'kimi-k3.1-pro', true)
      eq(r.dispatched.body.model, 'k3.1-pro', 'Kimi Anthropic stream forwards upstream model')
      eq(r.terminal?.type, 'provider.done')
      deep(r.terminal.usage, { input_tokens: 60, output_tokens: 5, cache_read_tokens: 40, cache_write_tokens: 0 }, 'Kimi Anthropic stream usage carved')
      ok(r.chunksText.includes('event: message_stop'), 'Kimi Anthropic stream emits message_stop')
      ok(r.chunksText.includes('text_delta') && r.chunksText.includes('kimi stream'), 'Kimi Anthropic stream emits text_delta')
      ok(r.chunksText.includes('"input_tokens":60') && r.chunksText.includes('"cache_read_input_tokens":40'), 'Kimi Anthropic message_delta carries carved cache usage')
    }

    // MiniMax: OpenAI client, non-stream
    {
      const r = await dispatch('mm-oai-json', 'openai', 'minimax-m4', false)
      eq(r.dispatched.providerId, 'minimax-oauth')
      eq(r.dispatched.path, '/v1/messages')
      eq(r.dispatched.body.model, 'MiniMax-M4', 'MiniMax OpenAI non-stream forwards upstream model')
      eq(r.terminal?.type, 'provider.response')
      eq(r.terminal.body.model, 'minimax-m4', 'MiniMax OpenAI non-stream exposes catalog model')
      eq(r.terminal.body.choices[0].message.content, 'minimax ok')
      eq(r.terminal.body.choices[0].message.reasoning_content, 'mm thought')
      eq(r.terminal.body.usage.prompt_tokens, 37, 'MiniMax OpenAI usage includes cache tokens')
      eq(r.terminal.body.usage.prompt_tokens_details.cached_tokens, 5)
      deep(r.terminal.usage, { input_tokens: 30, output_tokens: 7, cache_read_tokens: 5, cache_write_tokens: 2 }, 'MiniMax OpenAI non-stream usage extracted')
    }
    // MiniMax: OpenAI client, stream
    {
      const r = await dispatch('mm-oai-stream', 'openai', 'minimax-m4', true)
      eq(r.dispatched.path, '/v1/messages')
      eq(r.dispatched.body.model, 'MiniMax-M4', 'MiniMax OpenAI stream forwards upstream model')
      eq(r.terminal?.type, 'provider.done')
      deep(r.terminal.usage, { input_tokens: 30, output_tokens: 7, cache_read_tokens: 5, cache_write_tokens: 2 }, 'MiniMax OpenAI stream usage extracted')
      ok(r.chunksText.includes('"reasoning_content":"mm thought"'), 'MiniMax OpenAI stream emits reasoning_content')
      ok(r.chunksText.includes('"content":"minimax stream"'), 'MiniMax OpenAI stream emits text')
      ok(r.chunksText.includes('"finish_reason":"stop"') && r.chunksText.includes('"completion_tokens":7'), 'MiniMax OpenAI stream emits finish and usage chunks')
    }
    // MiniMax: Anthropic client, non-stream
    {
      const r = await dispatch('mm-anth-json', 'anthropic', 'minimax-m4', false)
      eq(r.dispatched.path, '/v1/messages')
      eq(r.dispatched.body.model, 'MiniMax-M4', 'MiniMax Anthropic non-stream forwards upstream model')
      eq(r.terminal?.type, 'provider.response')
      eq(r.terminal.body.model, 'minimax-m4')
      eq(r.terminal.body.content.find((b) => b.type === 'thinking')?.thinking, 'mm thought')
      eq(r.terminal.body.content.find((b) => b.type === 'text')?.text, 'minimax ok')
      deep(r.terminal.usage, { input_tokens: 30, output_tokens: 7, cache_read_tokens: 5, cache_write_tokens: 2 }, 'MiniMax Anthropic non-stream usage extracted')
    }
    // MiniMax: Anthropic client, stream
    {
      const r = await dispatch('mm-anth-stream', 'anthropic', 'minimax-m4', true)
      eq(r.dispatched.path, '/v1/messages')
      eq(r.dispatched.body.model, 'MiniMax-M4', 'MiniMax Anthropic stream forwards upstream model')
      eq(r.terminal?.type, 'provider.done')
      deep(r.terminal.usage, { input_tokens: 30, output_tokens: 7, cache_read_tokens: 5, cache_write_tokens: 2 }, 'MiniMax Anthropic stream usage extracted')
      ok(r.chunksText.includes('event: message_stop'), 'MiniMax Anthropic stream passthrough keeps message_stop')
      ok(r.chunksText.includes('thinking_delta') && r.chunksText.includes('mm thought'), 'MiniMax Anthropic stream passthrough keeps thinking_delta')
      ok(r.chunksText.includes('text_delta') && r.chunksText.includes('minimax stream'), 'MiniMax Anthropic stream passthrough keeps text_delta')
    }

    eq(e2eDispatched.length, 8, 'all eight relay combinations hit upstream')
    ok(e2eDispatched.every((d) => d.providerId === 'kimi-oauth' ? d.body.model === 'k3.1-pro' : d.body.model === 'MiniMax-M4'), 'every upstream request forwards the provider-native model id')
  } finally {
    rmSync(e2eTmp, { recursive: true, force: true })
  }
}

// ── #69 stale sharing cooldown clear on auth change / healthy quota recovery ──
{
  const recoveryTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-recovery69-'))
  const recoveryNow = Date.now()
  const recoveryResetAt = new Date(recoveryNow + 60 * 60 * 1000).toISOString()
  const recoverySyncBodies = []
  const recoveryFrames = []
  const recoverySettings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
  }
  let recoveryProviders = [
    { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, defaultApi: 'anthropic-messages' },
  ]
  let recoverySnapshot
  let nextAdapterStatus = 200
  const recoveryMgr = new SharingManager({
    dataRoot: recoveryTmp,
    credentialStore: {
      read: async () => undefined,
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => recoveryProviders,
    listAdapterModels: async (id) => id === 'minimax-oauth'
      ? [{ id: 'MiniMax-M4', api: 'anthropic-messages' }]
      : [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async (_providerId, { body }) => {
      const parsed = JSON.parse(new TextDecoder().decode(body))
      if (nextAdapterStatus === 429) {
        return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
          status: 429,
          headers: { 'content-type': 'application/json', 'retry-after': '30' },
        })
      }
      return new Response(JSON.stringify({
        id: 'chatcmpl-recovery',
        object: 'chat.completion',
        created: 1,
        model: parsed.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
    fetchFn: async (url, init) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return new Response(JSON.stringify({ sharableModels: ['minimax-m4'] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        recoverySyncBodies.push(JSON.parse(String(init?.body ?? '{}')))
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getQuotaSnapshot: (providerId) => providerId === 'minimax-oauth' ? recoverySnapshot : undefined,
    getSettings: () => recoverySettings,
    setSettings: (partial) => Object.assign(recoverySettings, partial),
    nowFn: () => recoveryNow,
  })
  recoveryMgr.ws = { readyState: 1, send: (raw) => recoveryFrames.push(JSON.parse(raw)) }
  try {
    await recoveryMgr.fetchServerStatus(true)
    const mmMapping = recoveryMgr.getMappings().find((m) => m.adapterId === 'minimax-oauth')
    ok(mmMapping, 'recovery test has minimax mapping')

    const exhaustedActive = {
      providerId: 'minimax-oauth',
      status: 'ok',
      source: 'active',
      windows: [
        { id: 'minimax-weekly', name: 'Weekly', used: 100, limit: 100, status: 'rejected', resetsAt: recoveryResetAt },
      ],
    }
    recoverySnapshot = exhaustedActive
    eq(recoveryMgr.evaluateQuotaBackoff('minimax-oauth', exhaustedActive), true, 'exhausted active weekly snapshot triggers quota_threshold cooldown')
    const exhaustedStatus = await recoveryMgr.getStatus()
    const exhaustedItem = exhaustedStatus.providers.find((p) => p.providerId === 'minimax-oauth')
    eq(exhaustedItem?.autoPauseReason, 'quota_threshold', 'minimax-oauth shows quota_threshold while exhausted')
    deep(exhaustedItem?.matchedModels, [], 'minimax-m4 hidden while exhausted')

    const healthyActive = {
      providerId: 'minimax-oauth',
      status: 'ok',
      source: 'active',
      windows: [
        { id: 'minimax-hour', name: '5h', used: 0, limit: 100, status: 'ok', resetsAt: recoveryResetAt },
        { id: 'minimax-weekly', name: 'Weekly', used: 0, limit: 100, status: 'ok', resetsAt: recoveryResetAt },
      ],
    }
    recoverySnapshot = healthyActive
    eq(recoveryMgr.evaluateQuotaBackoff('minimax-oauth', healthyActive), false, 'healthy active snapshot clears quota_threshold cooldown')
    ok(!recoveryMgr.isMappingInQuotaCooldown(mmMapping, recoveryNow), 'healthy active snapshot makes minimax mapping routable')
    await recoveryMgr.sync()
    ok(recoverySyncBodies.at(-1).models.some((m) => m.modelId === 'minimax-m4'), 'healthy active snapshot restores minimax-m4 in sync')
    const recoveredStatus = await recoveryMgr.getStatus()
    const recoveredItem = recoveredStatus.providers.find((p) => p.providerId === 'minimax-oauth')
    eq(recoveredItem?.autoPauseReason, undefined, 'quota_threshold autoPauseReason cleared after healthy snapshot')
    ok(recoveredItem?.matchedModels.includes('minimax-m4'), 'healthy active snapshot restores minimax-m4 in status')

    nextAdapterStatus = 429
    await recoveryMgr.handlePlatformRequest({
      request_id: 'recovery-429',
      vendor: 'openai',
      model_id: 'minimax-m4',
      body: { model: 'minimax-m4', messages: [], stream: false },
    })
    nextAdapterStatus = 200
    eq(recoveryMgr.evaluateQuotaBackoff('minimax-oauth', healthyActive), true, 'healthy active snapshot does not clear rate_limited 429 cooldown')
    ok(recoveryMgr.isMappingInQuotaCooldown(mmMapping, recoveryNow), 'rate_limited cooldown still blocks minimax mapping')
    const rateLimitedStatus = await recoveryMgr.getStatus()
    eq(rateLimitedStatus.providers.find((p) => p.providerId === 'minimax-oauth')?.autoPauseReason, 'rate_limited', 'rate_limited reason preserved after healthy snapshot')

    recoverySnapshot = exhaustedActive
    eq(recoveryMgr.evaluateQuotaBackoff('minimax-oauth', exhaustedActive), true, 're-enters quota_threshold before clearProviderRuntimeState check')
    recoveryMgr.clearProviderRuntimeState('minimax-oauth')
    recoverySnapshot = undefined
    const clearedStatus = await recoveryMgr.getStatus()
    const clearedItem = clearedStatus.providers.find((p) => p.providerId === 'minimax-oauth')
    eq(clearedItem?.autoPauseReason, undefined, 'clearProviderRuntimeState clears quota_threshold cooldown/autoPauseReason')
    ok(clearedItem?.matchedModels.includes('minimax-m4'), 'clearProviderRuntimeState restores minimax-m4 routability')

    recoverySnapshot = exhaustedActive
    eq(recoveryMgr.evaluateQuotaBackoff('minimax-oauth', exhaustedActive), true, 're-enters quota_threshold before signed-out rebuild check')
    recoveryProviders = [
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: false, defaultApi: 'anthropic-messages' },
    ]
    recoverySnapshot = undefined
    await recoveryMgr.fetchServerStatus(true)
    const signedOutStatus = await recoveryMgr.getStatus()
    eq(signedOutStatus.providers.find((p) => p.providerId === 'minimax-oauth')?.autoPauseReason, undefined, 'signed-out rebuildMappings clears stale quota_threshold autoPauseReason')
    recoveryProviders = [
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, defaultApi: 'anthropic-messages' },
    ]
    await recoveryMgr.fetchServerStatus(true)
    const resignedStatus = await recoveryMgr.getStatus()
    const resignedItem = resignedStatus.providers.find((p) => p.providerId === 'minimax-oauth')
    eq(resignedItem?.autoPauseReason, undefined, 're-signed provider does not inherit stale cooldown')
    ok(resignedItem?.matchedModels.includes('minimax-m4'), 're-signed provider exposes minimax-m4 again')
  } finally {
    rmSync(recoveryTmp, { recursive: true, force: true })
  }
}

// ── D1: pre-dispatch errors, secret redaction, and quota_exhausted lifecycle event ──
{
  const diagTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-diag-'))
  const diagFrames = []
  const diagSettings = {
    enabled: true,
    pausedProviders: {},
    maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
    providerLimits: {},
  }
  const diagMgr = new SharingManager({
    dataRoot: diagTmp,
    clientVersion: '9.9.9',
    clientPlatform: 'test-platform',
    credentialStore: {
      read: async () => undefined,
      modify: async (_id, fn) => fn(undefined),
      delete: async () => {},
    },
    origin: 'https://fatiaoai.example',
    getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
    listProviders: async () => [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-completions' }],
    listAdapterModels: async () => [{ id: 'gpt-5.5', api: 'openai-completions' }],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async () => {
      throw new Error('upstream failed\nAuthorization: Bearer sk-secret fatiao_node_SECRET123 fatiaoai_SecretKey123456')
    },
    fetchFn: async (url) => {
      const u = String(url)
      if (u.includes('/v2/provider/desktop/status')) {
        return new Response(JSON.stringify({ sharableModels: ['gpt-5.5'] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (u.includes('/v2/provider/desktop/sync')) {
        return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
    },
    getSettings: () => diagSettings,
    setSettings: (partial) => { Object.assign(diagSettings, partial); return diagSettings },
    nowFn: () => Date.now(),
  })
  diagMgr.ws = { readyState: 1, send: (raw) => diagFrames.push(JSON.parse(raw)) }
  diagMgr.wsOpened = true
  try {
    await diagMgr.fetchServerStatus(true)
    diagSettings.enabled = false
    await diagMgr.handlePlatformRequest({ request_id: 'diag-disabled', vendor: 'openai', model_id: 'gpt-5.5', body: { model: 'gpt-5.5', messages: [], stream: false } })
    const disabledErr = diagFrames.find((f) => f.type === 'provider.error' && f.request_id === 'diag-disabled')
    eq(disabledErr?.code, 'provider_unavailable')
    eq(disabledErr?.message, 'sharing disabled')
    eq(disabledErr?.detail?.error_class, 'disabled')
    eq(disabledErr?.detail?.retryable, true)

    diagSettings.enabled = true
    diagMgr.draining = true
    await diagMgr.handlePlatformRequest({ request_id: 'diag-draining', vendor: 'openai', model_id: 'gpt-5.5', body: { model: 'gpt-5.5', messages: [], stream: false } })
    const drainingErr = diagFrames.find((f) => f.type === 'provider.error' && f.request_id === 'diag-draining')
    eq(drainingErr?.code, 'provider_unavailable')
    eq(drainingErr?.message, 'node draining')
    eq(drainingErr?.detail?.error_class, 'draining')
    eq(drainingErr?.detail?.retryable, true)
    diagMgr.draining = false

    await diagMgr.handlePlatformRequest({ request_id: 'diag-secret', vendor: 'openai', model_id: 'gpt-5.5', body: { model: 'gpt-5.5', messages: [], stream: false } })
    await waitFor(() => diagFrames.some((f) => f.type === 'provider.error' && f.request_id === 'diag-secret'))
    const secretErr = diagFrames.find((f) => f.type === 'provider.error' && f.request_id === 'diag-secret')
    eq(secretErr?.code, 'upstream_error')
    ok(typeof secretErr.message === 'string' && secretErr.message.length > 0 && secretErr.message.length <= 200, 'sanitized provider.error message bounded to 200 chars')
    ok(!/[\r\n]/.test(secretErr.message), 'provider.error message is single-line')
    const serializedErr = JSON.stringify(secretErr)
    ok(!serializedErr.includes('sk-secret') && !serializedErr.includes('fatiao_node_') && !serializedErr.includes('fatiaoai_'), 'provider.error strips sensitive strings')
    eq(secretErr.detail?.adapter_id, 'chatgpt-api', 'dispatch error detail adapter_id')
    eq(secretErr.detail?.native_api, 'openai-completions', 'dispatch error detail native_api')
    eq(secretErr.detail?.error_class, 'network_error', 'dispatch error detail error_class')
    eq(secretErr.detail?.retryable, true, 'dispatch error detail retryable')

    const resetAt = new Date(Date.now() + 3600_000).toISOString()
    const quotaSnap = {
      providerId: 'chatgpt-api',
      status: 'ok',
      source: 'active',
      windows: [{ id: 'w', name: '5h', used: 96, status: 'rejected', resetsAt: resetAt, pool: 'GPT pool' }],
    }
    diagMgr.evaluateQuotaBackoff('chatgpt-api', quotaSnap)
    diagMgr.evaluateQuotaBackoff('chatgpt-api', quotaSnap)
    const quotaEvents = diagFrames.filter((f) => f.type === 'provider.event' && f.event_type === 'quota_exhausted')
    eq(quotaEvents.length, 1, 'quota_exhausted emitted once on first backoff entry')
    eq(quotaEvents[0].severity, 'warn', 'quota_exhausted severity warn')
    eq(quotaEvents[0].reason, 'quota_threshold', 'quota_exhausted reason quota_threshold')
    eq(quotaEvents[0].meta?.adapter_id, 'chatgpt-api', 'quota_exhausted meta adapter_id')
    eq(quotaEvents[0].meta?.pool, 'GPT pool', 'quota_exhausted meta pool')
  } finally {
    rmSync(diagTmp, { recursive: true, force: true })
  }
}

// ── sharing stability: cancellation hygiene, orphaned in-flight abort, heartbeat write guard ──
{
  const stabilityTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-stability-'))
  try {
    // 1. platform.cancel with a non-Abort upstream failure after abort reports cancelled
    {
      const frames = []
      const activeSettings = { enabled: true, pausedProviders: {}, maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY, providerLimits: {} }
      let callStarted = false
      let callSignal = null
      const cancelMgr = new SharingManager({
        dataRoot: stabilityTmp,
        credentialStore: {
          read: async () => undefined,
          modify: async (_id, fn) => fn(undefined),
          delete: async () => {},
        },
        origin: 'https://fatiaoai.example',
        getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
        listProviders: async () => [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' }],
        listAdapterModels: async () => [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
        getCredential: async () => ({ access: 'tok' }),
        callAdapter: async (_providerId, { signal }) => {
          callSignal = signal
          callStarted = true
          await new Promise((resolve) => {
            if (signal.aborted) resolve(undefined)
            else signal.addEventListener('abort', () => resolve(undefined), { once: true })
          })
          // Upstream adapter surfaces a non-Abort 502 failure after cancellation.
          return new Response('{}', { status: 502, headers: { 'content-type': 'application/json' } })
        },
        fetchFn: async (url) => {
          const u = String(url)
          if (u.includes('/v2/provider/desktop/status')) {
            return new Response(JSON.stringify({ sharableModels: ['claude-sonnet-4.6'] }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (u.includes('/v2/provider/desktop/sync')) {
            return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
        },
        getSettings: () => activeSettings,
        setSettings: (partial) => { Object.assign(activeSettings, partial); return activeSettings },
        nowFn: () => Date.now(),
      })
      cancelMgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) }
      cancelMgr.wsOpened = true
      await cancelMgr.fetchServerStatus(true)

      const warnings = []
      const originalWarn = console.warn
      console.warn = (...args) => { warnings.push(args.map((v) => String(v)).join(' ')) }
      try {
        const dispatch = cancelMgr.handlePlatformRequest({
          request_id: 'req-cancel-stability',
          vendor: 'openai',
          model_id: 'claude-sonnet-4.6',
          body: { model: 'claude-sonnet-4.6', messages: [], stream: false },
        })
        await waitFor(() => callStarted === true)
        eq(cancelMgr.getInFlightCount(), 1, 'dispatch registered in flight before cancel')
        eq((cancelMgr.inFlightByProvider.get('deepseek-oauth') ?? 0), 1, 'in-flight provider slot occupied before cancel')
        await cancelMgr.handlePlatformMessage(JSON.stringify({ type: 'platform.cancel', request_id: 'req-cancel-stability' }))
        eq(callSignal?.aborted, true, 'platform.cancel aborts active dispatch signal')
        await dispatch
      } finally {
        console.warn = originalWarn
      }
      const cancelErr = frames.find((f) => f.type === 'provider.error' && f.request_id === 'req-cancel-stability')
      eq(cancelErr?.code, 'cancelled', 'cancelled dispatch reports code cancelled, not upstream_error')
      ok(cancelErr?.code !== 'upstream_error', 'cancelled dispatch never misreported as upstream_error')
      eq(cancelErr?.detail?.adapter_id, 'deepseek-oauth')
      eq(cancelErr?.detail?.native_api, 'anthropic-messages')
      eq(cancelErr?.detail?.error_class, 'cancelled')
      eq(cancelErr?.detail?.retryable, false)
      eq(warnings.some((w) => w.includes('relay dispatch failed')), false, 'cancelled dispatch does not log relay dispatch failed warning')
      eq(cancelMgr.getInFlightCount(), 0, 'cancelled dispatch removed from inFlight')
      eq((cancelMgr.inFlightByProvider.get('deepseek-oauth') ?? 0), 0, 'cancelled dispatch releases inFlightByProvider slot')
    }

    class StabilityFakeWs {
      static instances = []
      constructor(url, opts) {
        this.url = url
        this.opts = opts
        this.readyState = 0
        this.sent = []
        this.listeners = new Map()
        this.closed = false
        StabilityFakeWs.instances.push(this)
      }
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      }
      emit(type, ev) {
        for (const fn of this.listeners.get(type) ?? []) fn(ev)
      }
      send(raw) { this.sent.push(JSON.parse(raw)) }
      close() { this.closed = true; this.readyState = 3 }
      open() { this.readyState = 1; this.emit('open', {}) }
      serverClose() { this.readyState = 3; this.emit('close', { code: 1006 }) }
    }

    const makeFakeWsManager = (callAdapter, syncBodies = []) => {
      StabilityFakeWs.instances = []
      const fakeSettings = { enabled: true, pausedProviders: {}, maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY, providerLimits: {} }
      return new SharingManager({
        dataRoot: stabilityTmp,
        credentialStore: {
          read: async () => ({ type: 'api_key', key: 'node-secret' }),
          modify: async (_id, fn) => fn(undefined),
          delete: async () => {},
        },
        origin: 'https://fatiaoai.example',
        getAccessToken: async () => ({ accessToken: 'tok', origin: 'https://fatiaoai.example' }),
        WebSocketCtor: StabilityFakeWs,
        backoffMs: [60000],
        listProviders: async () => [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' }],
        listAdapterModels: async () => [{ id: 'claude-sonnet-4-6', api: 'anthropic-messages' }],
        getCredential: async () => ({ access: 'tok' }),
        callAdapter,
        fetchFn: async (url, init) => {
          const u = String(url)
          if (u.includes('/v2/provider/desktop/status')) {
            return new Response(JSON.stringify({ sharableModels: ['claude-sonnet-4.6'] }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          if (u.includes('/v2/provider/desktop/sync')) {
            syncBodies.push(JSON.parse(init?.body ?? '{}'))
            return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } })
        },
        getSettings: () => fakeSettings,
        setSettings: (partial) => { Object.assign(fakeSettings, partial); return fakeSettings },
        nowFn: () => Date.now(),
      })
    }

    // 2. unexpected WebSocket close aborts orphaned in-flight dispatches immediately
    {
      let started = false
      let dispatchSignal = null
      const fakeMgr = makeFakeWsManager(async (_providerId, { signal }) => {
        dispatchSignal = signal
        started = true
        await new Promise((resolve) => {
          if (signal.aborted) resolve(undefined)
          else signal.addEventListener('abort', () => resolve(undefined), { once: true })
        })
        throw new Error('aborted adapter failure')
      })
      await fakeMgr.fetchServerStatus(true)
      await fakeMgr.connect()
      const fakeWs = StabilityFakeWs.instances[0]
      ok(fakeWs, 'fake websocket constructed for close test')
      fakeWs.open()
      eq(fakeMgr.isConnected(), true, 'fake websocket open marks manager connected')
      const dispatch = fakeMgr.handlePlatformRequest({
        request_id: 'req-close-abort',
        vendor: 'openai',
        model_id: 'claude-sonnet-4.6',
        body: { model: 'claude-sonnet-4.6', messages: [], stream: false },
      })
      await waitFor(() => started === true)
      eq(fakeMgr.getInFlightCount(), 1, 'dispatch in flight before unexpected close')
      eq((fakeMgr.inFlightByProvider.get('deepseek-oauth') ?? 0), 1, 'provider slot occupied before unexpected close')
      fakeWs.serverClose()
      eq(dispatchSignal?.aborted, true, 'unexpected WS close immediately aborts in-flight dispatch signal')
      eq(fakeMgr.isConnected(), false, 'unexpected WS close marks manager disconnected')
      await dispatch
      eq(fakeMgr.getInFlightCount(), 0, 'orphaned dispatch removed from inFlight after close')
      eq((fakeMgr.inFlightByProvider.get('deepseek-oauth') ?? 0), 0, 'unexpected WS close releases inFlightByProvider slot')
      eq(fakeWs.sent.some((f) => f.type === 'provider.error' && f.request_id === 'req-close-abort'), false, 'no provider.error sent on closed socket after orphaned abort')
      if (fakeMgr.reconnectTimer) { clearTimeout(fakeMgr.reconnectTimer); fakeMgr.reconnectTimer = null }
    }

    // 3. failed ws.send during sendHeartbeat closes stale socket and schedules reconnect
    {
      const fakeMgr = makeFakeWsManager(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }))
      await fakeMgr.fetchServerStatus(true)
      await fakeMgr.connect()
      const fakeWs = StabilityFakeWs.instances[0]
      ok(fakeWs, 'fake websocket constructed for heartbeat test')
      fakeWs.open()
      eq(fakeMgr.isConnected(), true, 'connected before heartbeat write failure')
      const orphan = new AbortController()
      fakeMgr.inFlight.set('req-hb-orphan', orphan)
      fakeMgr.inFlightByProvider.set('deepseek-oauth', 1)
      fakeMgr.heartbeatTimer = setInterval(() => {}, 60_000)
      fakeMgr.heartbeatTimer.unref?.()
      fakeWs.send = () => { throw new Error('socket write failed') }
      fakeMgr.sendHeartbeat(true)
      eq(fakeWs.closed, true, 'failed heartbeat write closes stale socket')
      eq(fakeMgr.ws, null, 'failed heartbeat write clears stale ws reference')
      eq(fakeMgr.isConnected(), false, 'failed heartbeat write marks manager disconnected')
      eq(fakeMgr.heartbeatTimer, null, 'failed heartbeat write stops heartbeat timer')
      eq(orphan.signal.aborted, true, 'failed heartbeat write aborts orphaned in-flight controllers')
      ok(fakeMgr.reconnectTimer !== null, 'failed heartbeat write schedules reconnect')
      if (fakeMgr.reconnectTimer) { clearTimeout(fakeMgr.reconnectTimer); fakeMgr.reconnectTimer = null }
    }

    // 4. stale close after failed heartbeat does not rotate credentials or clear a newer ws
    {
      const syncBodies = []
      const fakeMgr = makeFakeWsManager(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }), syncBodies)
      await fakeMgr.fetchServerStatus(true)
      await fakeMgr.connect()
      const staleWs = StabilityFakeWs.instances[0]
      ok(staleWs, 'fake websocket constructed for stale close test')
      staleWs.open()
      eq(fakeMgr.isConnected(), true, 'stale socket connected before heartbeat failure')
      staleWs.send = () => { throw new Error('socket write failed') }
      fakeMgr.sendHeartbeat(true)
      eq(fakeMgr.ws, null, 'failed heartbeat write clears stale ws before reconnect')
      if (fakeMgr.reconnectTimer) { clearTimeout(fakeMgr.reconnectTimer); fakeMgr.reconnectTimer = null }
      await fakeMgr.connect()
      const newWs = StabilityFakeWs.instances[1]
      ok(newWs && newWs !== staleWs, 'new websocket constructed after heartbeat failure')
      eq(fakeMgr.ws, newWs, 'new websocket assigned before stale close fires')
      const syncCountBefore = syncBodies.length
      staleWs.serverClose()
      await new Promise((resolve) => setTimeout(resolve, 20))
      eq(fakeMgr.ws, newWs, 'stale socket close does not clear newer ws')
      eq(syncBodies.length, syncCountBefore, 'stale socket close does not trigger any sync/credential rotation')
      eq(syncBodies.some((b) => b.rotateCredential === true), false, 'stale socket close does not rotate credential')
      if (fakeMgr.reconnectTimer) { clearTimeout(fakeMgr.reconnectTimer); fakeMgr.reconnectTimer = null }
    }
  } finally {
    rmSync(stabilityTmp, { recursive: true, force: true })
  }
}

// ── per-provider limits + 72h automatic ChatGPT downgrade probe scheduler ──
{
  function makeProbeFixture(opts = {}) {
    let settings = opts.initialSettings ?? {
      enabled: opts.enabled === true,
      pausedProviders: { ...(opts.pausedProviders ?? {}) },
      maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
      providerLimits: {},
      ...(opts.chatgptDowngrade ? { chatgptDowngrade: { ...opts.chatgptDowngrade } } : {}),
    }
    let nowMs = opts.nowMs ?? Date.parse('2026-03-01T00:00:00.000Z')
    let providers = opts.providers ?? [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' }]
    let probeCalls = 0
    let probeResult = { downgraded: false, requestedModel: 'gpt-5.5', actualModel: 'gpt-5.5', ...(opts.probeResult ?? {}) }
    let probeError = null
    const notifications = []
    const creds = new Map()
    let fetchCalls = 0
    const mgr = new SharingManager({
      dataRoot: tmpdir(),
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
        delete: async (id) => { creds.delete(id) },
      },
      origin: 'https://fatiaoai.example',
      getAccessToken: async () => ({ accessToken: '', origin: 'https://fatiaoai.example' }),
      listProviders: async () => providers,
      listAdapterModels: async () => [],
      getCredential: async () => ({}),
      callAdapter: async () => new Response('{}', { status: 404 }),
      fetchFn: async () => {
        fetchCalls += 1
        return new Response(JSON.stringify({ error: { code: 'E_TEST', message: 'network disabled' } }), { status: 503, headers: { 'content-type': 'application/json' } })
      },
      getSettings: () => settings,
      setSettings: (p) => { settings = { ...settings, ...p, pausedProviders: { ...settings.pausedProviders, ...(p.pausedProviders ?? {}) } }; return settings },
      nowFn: () => nowMs,
      runChatgptProbe: async () => {
        probeCalls += 1
        if (probeError) throw probeError
        return { ...probeResult }
      },
      autoProbeIntervalMs: opts.autoProbeIntervalMs,
      autoProbeInitialDelayMs: opts.autoProbeInitialDelayMs,
      autoProbeRetryDelayMs: opts.autoProbeRetryDelayMs,
      onChatgptDowngradeChanged: (d) => { notifications.push(d) },
    })
    return {
      mgr,
      get settings() { return settings },
      get now() { return nowMs },
      setNow: (v) => { nowMs = v },
      advanceNow: (d) => { nowMs += d },
      get probeCalls() { return probeCalls },
      setProbeResult: (v) => { probeResult = v },
      setProbeError: (e) => { probeError = e },
      setProviders: (p) => { providers = p },
      notifications,
      get fetchCalls() { return fetchCalls },
    }
  }

  // 2) Automatic probe runs with sharing disabled (headless) and does not touch manual cooldown
  {
    const fx = makeProbeFixture({
      enabled: false,
      nowMs: Date.parse('2026-03-01T00:00:00.000Z'),
      autoProbeIntervalMs: 60_000,
      autoProbeInitialDelayMs: 5,
    })
    try {
      fx.mgr.startChatgptAutoProbeScheduler()
      await waitFor(() => fx.probeCalls === 1 && typeof fx.settings.chatgptDowngrade?.lastAutoProbeAt === 'string')
      eq(fx.probeCalls, 1, 'automatic probe ran once')
      eq(fx.settings.enabled, false, 'automatic probe keeps sharing disabled')
      eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, new Date(fx.now).toISOString(), 'automatic probe persists lastAutoProbeAt')
      eq(fx.settings.chatgptDowngrade?.probeCooldownUntil, undefined, 'automatic probe does not set manual cooldown')
      eq(fx.settings.chatgptDowngrade?.lastProbeAt, undefined, 'automatic probe does not stamp lastProbeAt')
      eq(fx.fetchCalls, 0, 'automatic probe with disabled sharing makes no relay network calls')
      ok(fx.mgr.autoProbeTimer !== null, 'scheduler re-arms after automatic probe')
      const manual = await fx.mgr.recheckChatgptDowngrade()
      eq(fx.probeCalls, 2, 'manual recheck is not blocked by automatic probe')
      eq(manual.downgraded, false)
    } finally {
      await fx.mgr.dispose()
    }
  }

  // 3) Automatic probe skips cleanly when chatgpt-api is signed out
  {
    const fx = makeProbeFixture({
      providers: [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: false, defaultApi: 'openai-responses' }],
      autoProbeIntervalMs: 60_000,
      autoProbeInitialDelayMs: 5,
    })
    try {
      const res = await fx.mgr.runScheduledChatgptProbeIfDue()
      eq(res.ran, false, 'signed-out automatic probe does not run')
      eq(res.skippedReason, 'signed_out')
      eq(fx.probeCalls, 0, 'signed-out automatic probe does not call probe')
      eq(fx.settings.chatgptDowngrade, undefined, 'signed-out automatic probe does not stamp downgrade state')
    } finally {
      await fx.mgr.dispose()
    }
  }

  // 4) Restart persistence: <72h elapsed does not re-probe; >=72h runs once
  {
    const base = Date.parse('2026-04-01T00:00:00.000Z')
    const fx1 = makeProbeFixture({ nowMs: base, autoProbeInitialDelayMs: 5 })
    let fx2 = null
    try {
      fx1.mgr.startChatgptAutoProbeScheduler()
      await waitFor(() => fx1.probeCalls === 1 && typeof fx1.settings.chatgptDowngrade?.lastAutoProbeAt === 'string')
      const firstAuto = new Date(base).toISOString()
      eq(fx1.settings.chatgptDowngrade?.lastAutoProbeAt, firstAuto, 'first automatic probe stamps base time')
      fx2 = makeProbeFixture({
        initialSettings: fx1.settings,
        nowMs: base + 71 * 60 * 60 * 1000,
      })
      const early = await fx2.mgr.runScheduledChatgptProbeIfDue()
      eq(early.ran, false, 'restart before 72h does not probe')
      eq(early.skippedReason, 'not_due')
      eq(fx2.probeCalls, 0, 'restart before 72h does not call probe')
      fx2.setNow(base + CHATGPT_AUTO_PROBE_INTERVAL_MS)
      const due = await fx2.mgr.runScheduledChatgptProbeIfDue()
      eq(due.ran, true, 'restart at 72h probes once')
      eq(fx2.probeCalls, 1)
      eq(fx2.settings.chatgptDowngrade?.lastAutoProbeAt, new Date(fx2.now).toISOString(), 'due probe updates lastAutoProbeAt')
    } finally {
      if (fx2) await fx2.mgr.dispose()
      await fx1.mgr.dispose()
    }
  }

  // 5) Recovery while downgraded: clears downgraded, notifies false, keeps paused provider
  {
    const oldAuto = '2026-01-01T00:00:00.000Z'
    const base = Date.parse(oldAuto) + CHATGPT_AUTO_PROBE_INTERVAL_MS
    const fx = makeProbeFixture({
      enabled: false,
      nowMs: base,
      pausedProviders: { 'chatgpt-api': true },
      chatgptDowngrade: {
        downgraded: true,
        requestedModel: 'gpt-5.5',
        actualModel: 'gpt-4.1',
        reason: 'probe_downgraded',
        source: 'probe',
        lastAutoProbeAt: oldAuto,
      },
      probeResult: { downgraded: false, requestedModel: 'gpt-5.5', actualModel: 'gpt-5.5' },
    })
    try {
      const res = await fx.mgr.runScheduledChatgptProbeIfDue()
      eq(res.ran, true)
      eq(fx.probeCalls, 1)
      eq(fx.settings.chatgptDowngrade?.downgraded, false, 'automatic recovery clears downgraded flag')
      eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, new Date(base).toISOString(), 'automatic recovery stamps new lastAutoProbeAt')
      deep(fx.notifications, [false], 'automatic recovery notifies downgrade changed false')
      eq(fx.settings.pausedProviders['chatgpt-api'], true, 'automatic recovery does not auto-unpause chatgpt-api')
    } finally {
      await fx.mgr.dispose()
    }
  }

  // 6) Failed automatic probe leaves lastAutoProbeAt and downgraded unchanged, retries later
  {
    const oldAuto = '2026-01-01T00:00:00.000Z'
    const base = Date.parse(oldAuto) + CHATGPT_AUTO_PROBE_INTERVAL_MS
    const fx = makeProbeFixture({
      enabled: false,
      nowMs: base,
      pausedProviders: { 'chatgpt-api': true },
      chatgptDowngrade: {
        downgraded: true,
        lastAutoProbeAt: oldAuto,
        lastProbeAt: oldAuto,
        probeCooldownUntil: '2026-01-01T00:10:00.000Z',
      },
      autoProbeIntervalMs: 60_000,
      autoProbeInitialDelayMs: 60_000,
      autoProbeRetryDelayMs: 10,
    })
    fx.setProbeError(new Error('probe exploded'))
    try {
      fx.mgr.startChatgptAutoProbeScheduler()
      const beforeTimer = fx.mgr.autoProbeTimer
      ok(beforeTimer !== null, 'scheduler timer armed before failed probe')
      const res = await fx.mgr.runScheduledChatgptProbeIfDue()
      eq(res.ran, false, 'failed automatic probe does not report ran')
      eq(res.skippedReason, 'probe_error')
      eq(fx.probeCalls, 1)
      eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, oldAuto, 'failed probe keeps lastAutoProbeAt')
      eq(fx.settings.chatgptDowngrade?.downgraded, true, 'failed probe keeps downgraded state')
      eq(fx.settings.chatgptDowngrade?.lastProbeAt, oldAuto, 'failed probe keeps lastProbeAt')
      eq(fx.settings.chatgptDowngrade?.probeCooldownUntil, '2026-01-01T00:10:00.000Z', 'failed probe keeps probeCooldownUntil')
      deep(fx.notifications, [], 'failed probe emits no downgrade notification')
      ok(fx.mgr.autoProbeTimer !== null && fx.mgr.autoProbeTimer !== beforeTimer, 'failed probe schedules retry timer')
      await waitFor(() => fx.probeCalls >= 2)
      eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, oldAuto, 'failed retry still keeps lastAutoProbeAt')
      eq(fx.settings.chatgptDowngrade?.downgraded, true, 'failed retry still keeps downgraded state')
    } finally {
      await fx.mgr.dispose()
    }
  }

  // 7) Manual recheck enforces 10-minute cooldown and preserves lastAutoProbeAt
  {
    const oldAuto = '2026-01-02T03:04:05.000Z'
    const base = Date.parse('2026-03-01T00:00:00.000Z')
    const fx = makeProbeFixture({
      nowMs: base,
      chatgptDowngrade: { downgraded: false, lastAutoProbeAt: oldAuto },
    })
    try {
      const r1 = await fx.mgr.recheckChatgptDowngrade()
      eq(fx.probeCalls, 1)
      eq(r1.downgraded, false)
      eq(fx.settings.chatgptDowngrade?.lastAutoProbeAt, oldAuto, 'manual recheck preserves lastAutoProbeAt')
      eq(fx.settings.chatgptDowngrade?.lastProbeAt, new Date(base).toISOString(), 'manual recheck stamps lastProbeAt')
      eq(fx.settings.chatgptDowngrade?.probeCooldownUntil, new Date(base + CHATGPT_PROBE_COOLDOWN_MS).toISOString(), 'manual recheck stamps cooldown')
      let cooldownErr = ''
      try { await fx.mgr.recheckChatgptDowngrade() } catch (e) { cooldownErr = String(e?.message ?? e) }
      ok(/cooldown/i.test(cooldownErr), 'manual recheck still enforces 10-minute cooldown: ' + cooldownErr)
      eq(fx.probeCalls, 1, 'manual cooldown does not call probe')
    } finally {
      await fx.mgr.dispose()
    }
  }

  // 8) dispose() cancels the scheduled timer and prevents late probe execution
  {
    const fx = makeProbeFixture({
      nowMs: Date.parse('2026-05-01T00:00:00.000Z'),
      autoProbeInitialDelayMs: 25,
      autoProbeIntervalMs: 60_000,
    })
    fx.mgr.startChatgptAutoProbeScheduler()
    ok(fx.mgr.autoProbeTimer !== null, 'timer armed before dispose')
    eq(fx.mgr.autoProbeSchedulerActive, true)
    await fx.mgr.dispose()
    eq(fx.mgr.autoProbeTimer, null, 'dispose clears auto-probe timer')
    eq(fx.mgr.autoProbeSchedulerActive, false, 'dispose deactivates auto-probe scheduler')
    await new Promise((r) => setTimeout(r, 60))
    eq(fx.probeCalls, 0, 'disposed manager does not fire cancelled timer')
  }
}

// ── explicit refresh auto-syncs desktop capabilities when mapped models change ──
{
  const autoTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-auto-sync-'))
  let autoSettings = { enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY, providerLimits: {} }
  const autoCreds = new Map()
  let autoSharable = ['model-a']
  let autoAdapterModels = ['model-a']
  let autoSyncAttempts = []
  let autoFailNextSync = false
  let autoGiftCardFetches = 0
  const autoWsMessages = []
  const autoSockets = new Set()

  const autoServer = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      const json = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/v2/provider/desktop/status') {
        return json({
          sharableModels: autoSharable,
          shareBps: 8000,
          earnings: { availableUsd: '12.5', minPayoutUsd: '1', settledUsd: '20', committedUsd: '0', bscPayoutsEnabled: true },
          payouts: [{ id: 'po-auto-1', status: 'completed', asset: 'USDT', chain: 'BSC', destinationAddress: '0xabc', grossUsd: '5', netUsd: '4.9', createdAt: '2026-01-02T00:00:00Z' }],
          transfers: [{ id: 'tr-auto-1', amountUnits: '250000000', amountUsd: '2.5', createdAt: '2026-01-01T00:00:00Z' }],
          giftCards: [giftCardItem()],
        })
      }
      if (url.pathname === '/api/bsc/payouts' && req.method === 'GET') {
        return json({ payouts: [{ id: 'po-auto-1', status: 'completed', asset: 'USDT', chain: 'BSC', destinationAddress: '0xabc', grossUsd: '5', netUsd: '4.9', createdAt: '2026-01-02T00:00:00Z' }] })
      }
      if (url.pathname === '/v2/provider/gift-cards' && req.method === 'GET') {
        autoGiftCardFetches += 1
        return json({ giftCards: [giftCardItem()] })
      }
      if (url.pathname === '/v2/provider/desktop/sync') {
        const parsed = JSON.parse(body || '{}')
        autoSyncAttempts.push(parsed)
        if (autoFailNextSync) {
          autoFailNextSync = false
          return json({ error: { code: 'E_SYNC_DOWN', message: 'transient sync failure' } }, 500)
        }
        // Omit earnings/payouts/transfers/giftCards like the real lean sync response.
        return json({ sharableModels: autoSharable, nodePublicId: `fpn_desktop_${parsed.deviceId}`, secret: 'fatiao_node_AUTOSYNC', nodeId: 'node-auto' })
      }
      res.writeHead(404); res.end('{}')
    })
  })
  autoServer.on('upgrade', (req, socket) => {
    autoSockets.add(socket)
    const accept = wsAccept(req.headers['sec-websocket-key'])
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const state = { buf: Buffer.alloc(0) }
    socket.on('data', (chunk) => {
      for (const f of decodeFrames(state, chunk)) {
        if (f.op === 8) { socket.end(); return }
        if (f.op !== 1) continue
        const msg = JSON.parse(f.payload.toString())
        autoWsMessages.push(msg)
        if (msg.type === 'provider.hello') {
          sendRaw(socket, JSON.stringify({ type: 'platform.welcome', heartbeat_interval_ms: 60000 }))
        }
      }
    })
    socket.on('close', () => autoSockets.delete(socket))
  })
  await new Promise((r) => autoServer.listen(0, '127.0.0.1', r))
  const autoOrigin = `http://127.0.0.1:${autoServer.address().port}`
  const autoMgr = new SharingManager({
    dataRoot: autoTmp,
    credentialStore: {
      read: async (id) => autoCreds.get(id),
      modify: async (id, fn) => { const next = await fn(autoCreds.get(id)); if (next) autoCreds.set(id, next); return next },
      delete: async (id) => { autoCreds.delete(id) },
    },
    origin: autoOrigin,
    getAccessToken: async () => ({ accessToken: 'auto-access', origin: autoOrigin }),
    listProviders: async () => [{ providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' }],
    listAdapterModels: async (id) => id === 'deepseek-oauth' ? autoAdapterModels.map((m) => ({ id: m, api: 'anthropic-messages' })) : [],
    getCredential: async () => ({ access: 'tok' }),
    callAdapter: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    getSettings: () => autoSettings,
    setSettings: (partial) => { autoSettings = { ...autoSettings, ...partial, pausedProviders: { ...autoSettings.pausedProviders, ...(partial.pausedProviders ?? {}) } }; return autoSettings },
    backoffMs: [10, 20, 30],
  })
  try {
    // Establish enabled sharing, initial sync, and an open WS session.
    await autoMgr.setEnabled(true)
    await waitFor(() => autoWsMessages.some((m) => m.type === 'provider.hello'))
    await waitFor(() => autoWsMessages.some((m) => m.type === 'provider.heartbeat'))
    const autoHelloCount = autoWsMessages.filter((m) => m.type === 'provider.hello').length
    eq(autoHelloCount, 1, 'initial websocket sends exactly one provider.hello')

    // 1) New sharable model -> refresh auto-syncs, heartbeats, never a second hello, preserves financial state.
    autoAdapterModels = ['model-a', 'model-b']
    autoSharable = ['model-a', 'model-b']
    const hbBeforeAuto = autoWsMessages.filter((m) => m.type === 'provider.heartbeat').length
    const attemptsBeforeAuto = autoSyncAttempts.length
    const stAuto = await autoMgr.getStatus({ refresh: true })
    eq(autoSyncAttempts.length, attemptsBeforeAuto + 1, 'refresh auto-syncs once when mapped models change')
    const autoSyncBody = autoSyncAttempts[autoSyncAttempts.length - 1]
    ok(autoSyncBody.models.some((m) => m.modelId === 'model-b'), 'auto-sync payload contains newly matched model')
    await waitFor(() => autoWsMessages.filter((m) => m.type === 'provider.heartbeat').length > hbBeforeAuto)
    eq(autoWsMessages.filter((m) => m.type === 'provider.hello').length, autoHelloCount, 'auto-sync never sends a second provider.hello')
    ok(stAuto.giftCards?.[0]?.id === giftCardId, 'auto-sync preserves giftCards snapshot')
    ok(stAuto.payouts?.[0]?.id === 'po-auto-1', 'auto-sync preserves payouts snapshot')
    ok(stAuto.transfers?.[0]?.id === 'tr-auto-1', 'auto-sync preserves transfers snapshot')
    eq(stAuto.earnings?.settledUsd, '20', 'auto-sync preserves earnings snapshot')

    // 2) Same models -> refresh does not redundantly sync.
    const attemptsBeforeIdem = autoSyncAttempts.length
    await autoMgr.getStatus({ refresh: true })
    eq(autoSyncAttempts.length, attemptsBeforeIdem, 'second refresh with unchanged models does not resync')

    // 3) Plain getStatus (without refresh) never auto-syncs even if upstream changed.
    autoAdapterModels = ['model-a', 'model-b', 'model-c']
    autoSharable = ['model-a', 'model-b', 'model-c']
    const attemptsBeforePlain = autoSyncAttempts.length
    await autoMgr.getStatus()
    eq(autoSyncAttempts.length, attemptsBeforePlain, 'getStatus without refresh does not auto-sync')

    // 4) Sharing disabled -> refresh with new models does not auto-sync.
    await autoMgr.setEnabled(false)
    const attemptsBeforeDisabled = autoSyncAttempts.length
    autoAdapterModels = ['model-a', 'model-b', 'model-c', 'model-d']
    autoSharable = ['model-a', 'model-b', 'model-c', 'model-d']
    const stDisabled = await autoMgr.getStatus({ refresh: true })
    eq(stDisabled.enabled, false)
    eq(autoSyncAttempts.length, attemptsBeforeDisabled, 'refresh while sharing disabled does not auto-sync')

    // 5) Transient auto-sync failure: no throw, surfaced error, retried on next refresh.
    await autoMgr.setEnabled(true)
    await waitFor(() => autoMsgsOpen(autoWsMessages))
    autoAdapterModels = ['model-a', 'model-b', 'model-c', 'model-d', 'model-e']
    autoSharable = ['model-a', 'model-b', 'model-c', 'model-d', 'model-e']
    autoFailNextSync = true
    const attemptsBeforeFail = autoSyncAttempts.length
    const stFailed = await autoMgr.getStatus({ refresh: true })
    eq(autoSyncAttempts.length, attemptsBeforeFail + 1, 'failed auto-sync attempted once')
    ok(typeof stFailed.error === 'string' && stFailed.error.includes('E_SYNC_DOWN'), 'failed auto-sync sets status.error')
    const attemptsAfterFail = autoSyncAttempts.length
    const stRetry = await autoMgr.getStatus({ refresh: true })
    eq(autoSyncAttempts.length, attemptsAfterFail + 1, 'subsequent refresh retries auto-sync after failure')
    ok(autoSyncAttempts[autoSyncAttempts.length - 1].models.some((m) => m.modelId === 'model-e'), 'retry sync contains new model')
    eq(stRetry.error, undefined, 'successful retry clears error')

    // 6) Removing a model from server sharableModels resyncs reduced list.
    const attemptsBeforeRemove = autoSyncAttempts.length
    autoSharable = ['model-a', 'model-b', 'model-c', 'model-d']
    await autoMgr.getStatus({ refresh: true })
    eq(autoSyncAttempts.length, attemptsBeforeRemove + 1, 'model removal triggers auto-sync')
    const reducedSync = autoSyncAttempts[autoSyncAttempts.length - 1]
    ok(!reducedSync.models.some((m) => m.modelId === 'model-e'), 'removal sync omits removed model')
    ok(reducedSync.models.some((m) => m.modelId === 'model-a'), 'removal sync retains remaining models')
  } finally {
    await autoMgr.dispose().catch(() => {})
    for (const s of autoSockets) { try { s.destroy() } catch {} }
    await new Promise((r) => autoServer.close(r))
    rmSync(autoTmp, { recursive: true, force: true })
  }
}

// ── #105 quota-aware pre-enable gating, first-rejection auto-pause, and scheduled auto-resume ──
{
  const qTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-105-'))
  const Q_NOW = Date.parse('2026-06-01T12:00:00.000Z')
  const Q_RESET = new Date(Q_NOW + 2 * 60 * 60 * 1000).toISOString()
  const qCatalog = ['deepseek-v4', 'kimi-k3.1-pro', 'gemini-4-neon', 'claude-sonnet-5-5', 'gpt-5.6-luna', 'grok-4.7']
  const qProviderModels = {
    'deepseek-oauth': [{ id: 'deepseek-v4', api: 'anthropic-messages' }],
    'kimi-oauth': [{ id: 'kimi-k3.1-pro', api: 'openai-completions' }],
    'google-antigravity-acp': [
      { id: 'gemini-4-neon', api: 'openai-completions' },
      { id: 'claude-sonnet-5-5', api: 'anthropic-messages' },
    ],
    'chatgpt-api': [{ id: 'gpt-5.6-luna', api: 'openai-responses' }],
    'grok-oauth': [{ id: 'grok-4.7', api: 'openai-responses' }],
  }
  const qDefaultApi = {
    'deepseek-oauth': 'anthropic-messages',
    'kimi-oauth': 'openai-completions',
    'google-antigravity-acp': 'openai-completions',
    'chatgpt-api': 'openai-responses',
    'grok-oauth': 'openai-responses',
  }
  const qSharable = [...qCatalog]
  const qSyncBodies = []
  const qWsMessages = []
  const statusEmits = []
  const qSockets = new Set()
  let qStatusFetches = 0
  const qServer = createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString()
      const json = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      if (url.pathname === '/v2/provider/desktop/status') {
        qStatusFetches += 1
        return json({
          sharableModels: qSharable,
          shareBps: 8000,
          earnings: { availableUsd: '1', minPayoutUsd: '1', settledUsd: '0', committedUsd: '0', bscPayoutsEnabled: false },
          payouts: [],
          transfers: [],
          giftCards: [],
        })
      }
      if (url.pathname === '/v2/provider/desktop/sync') {
        const parsed = JSON.parse(body || '{}')
        qSyncBodies.push(parsed)
        return json({ sharableModels: qSharable, nodePublicId: `fpn_desktop_${parsed.deviceId}`, secret: 'fatiao_node_105', nodeId: 'node105' })
      }
      if (url.pathname === '/api/bsc/payouts' && req.method === 'GET') return json({ payouts: [] })
      if (url.pathname === '/v2/provider/gift-cards' && req.method === 'GET') return json({ giftCards: [] })
      res.writeHead(404); res.end('{}')
    })
  })
  qServer.on('upgrade', (req, socket) => {
    qSockets.add(socket)
    const accept = wsAccept(req.headers['sec-websocket-key'])
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
    const state = { buf: Buffer.alloc(0) }
    socket.on('data', (chunk) => {
      for (const f of decodeFrames(state, chunk)) {
        if (f.op === 8) { socket.end(); return }
        if (f.op !== 1) continue
        const msg = JSON.parse(f.payload.toString())
        qWsMessages.push(msg)
        if (msg.type === 'provider.hello') {
          sendRaw(socket, JSON.stringify({ type: 'platform.welcome', heartbeat_interval_ms: 60000 }))
        }
      }
    })
    socket.on('close', () => qSockets.delete(socket))
  })
  await new Promise((resolve) => qServer.listen(0, '127.0.0.1', resolve))
  const qOrigin = `http://127.0.0.1:${qServer.address().port}`

  const qSnap = (providerId, windows, extra = {}) => ({ providerId, status: 'ok', source: 'active', windows, ...extra })
  const qBalance = (providerId, amount) => qSnap(providerId, [{ id: 'balance', name: 'Balance', amount }])
  const qUsed = (providerId, used, limit = 100, winExtra = {}, snapExtra = {}) =>
    qSnap(providerId, [{ id: 'w', name: 'Window', used, limit, ...winExtra }], snapExtra)
  const qPools = (providerId, claudeUsed, geminiUsed) => qSnap(providerId, [
    { id: 'claude', name: 'Claude', used: claudeUsed, limit: 100, status: claudeUsed >= 95 ? 'rejected' : 'ok', pool: 'Claude and GPT', ...(claudeUsed >= 95 ? { resetsAt: Q_RESET } : {}) },
    { id: 'gemini', name: 'Gemini', used: geminiUsed, limit: 100, status: geminiUsed >= 95 ? 'rejected' : 'ok', pool: 'Gemini', ...(geminiUsed >= 95 ? { resetsAt: Q_RESET } : {}) },
  ])
  const jsonBody = (obj, status = 200, headers = {}) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...headers } })
  const qSettings = (extra = {}) => ({ enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: 3, providerLimits: {}, providerAutoPause: {}, ...extra })

  function makeQManager(cfg = {}) {
    const providers = cfg.providers ?? ['deepseek-oauth']
    const settingsBox = cfg.settingsBox ?? { current: qSettings(cfg.settings) }
    const creds = cfg.creds ?? new Map()
    const nowBox = cfg.nowBox ?? { nowMs: cfg.nowMs ?? Q_NOW }
    const quotaMap = cfg.quota ?? new Map()
    const quotaRefreshCalls = []
    const adapterCalls = []
    const setSettings = (partial) => {
      const current = settingsBox.current
      const next = {
        ...current,
        ...partial,
        pausedProviders: { ...(current.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) },
      }
      if (Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')) {
        next.providerAutoPause = { ...(partial.providerAutoPause ?? {}) }
      }
      settingsBox.current = next
      return next
    }
    const getQuotaSnapshot = cfg.noQuotaRefresh ? undefined : ((id) => {
      const v = quotaMap.get(id)
      return typeof v === 'function' ? undefined : v
    })
    const refreshProviderQuota = cfg.noQuotaRefresh ? undefined : (cfg.refreshProviderQuota ?? (async (id) => {
      quotaRefreshCalls.push(id)
      const v = quotaMap.get(id)
      if (typeof v === 'function') return await v(id, nowBox)
      return v
    }))
    const mgr = new SharingManager({
      dataRoot: qTmp,
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
        delete: async (id) => { creds.delete(id) },
      },
      origin: qOrigin,
      getAccessToken: async () => ({ accessToken: 'access-105', origin: qOrigin }),
      listProviders: async () => providers.map((id) => ({ providerId: id, displayName: id, signedIn: true, defaultApi: qDefaultApi[id] })),
      listAdapterModels: async (id) => qProviderModels[id] ?? [],
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async (providerId, args) => {
        adapterCalls.push({ providerId, path: args.path, credential: args.credential })
        if (cfg.callAdapter) return await cfg.callAdapter(providerId, args, { quotaMap, nowBox, settingsBox, adapterCalls })
        return jsonBody({ id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      },
      refreshCredentialOnce: cfg.refreshCredentialOnce,
      getSettings: () => settingsBox.current,
      setSettings,
      getQuotaSnapshot,
      refreshProviderQuota,
      noResetQuotaRetryMs: cfg.noResetQuotaRetryMs,
      autoResumeRetryDelayMs: cfg.autoResumeRetryDelayMs,
      nowFn: () => nowBox.nowMs,
      backoffMs: [10, 20, 30],
      emitEvent: cfg.emitEvent ?? (() => {}),
    })
    return { mgr, settingsBox, creds, nowBox, quotaMap, quotaRefreshCalls, adapterCalls }
  }

  async function withQManager(cfg, fn) {
    const h = makeQManager(cfg)
    try { return await fn(h) } finally { await h.mgr.dispose().catch(() => {}) }
  }

  const reqBody = (modelId) => ({ request_id: `req-${modelId}`, vendor: 'openai', model_id: modelId, body: { model: modelId, messages: [{ role: 'user', content: 'hi' }], stream: false } })

  try {
    // ── Pre-enable gate: setProviderPaused(id, false) ──
    await withQManager({
      providers: ['deepseek-oauth'],
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 0)]]),
    }, async ({ mgr, settingsBox }) => {
      let err
      try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
      ok(err && /E_SHARING_INSUFFICIENT_BALANCE/.test(String(err?.message ?? err)), 'zero balance rejects manual enable with E_SHARING_INSUFFICIENT_BALANCE')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'zero-balance provider stays paused')
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'insufficient_balance')
      eq(rec?.autoResumeEligible, false, 'insufficient_balance is never auto-resumable')
    })

    await withQManager({
      providers: ['kimi-oauth'],
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 99, 100, { resetsAt: Q_RESET })]]),
    }, async ({ mgr, settingsBox }) => {
      const st = await mgr.setProviderPaused('kimi-oauth', false)
      eq(st.enabled, true, 'quota_exhausted manual enable turns master on in standby')
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'quota_exhausted manual enable stays switch ON')
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      eq(rec?.reason, 'quota_exhausted')
      eq(rec?.autoResumeEligible, true, 'quota_exhausted manual enable arms auto-resume')
      eq(rec?.autoResumeAt, Q_RESET, 'quota_exhausted manual enable persists upstream reset')
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_exhausted')
      eq(p?.autoResumeAt, Q_RESET)
      const synced = qSyncBodies[qSyncBodies.length - 1]
      ok(!synced.models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'standby provider models excluded from sync')
    })

    for (const [label, snapshot, expectedCode, expectedReason] of [
      ['error snapshot', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' }), 'E_SHARING_QUOTA_UNAVAILABLE', 'quota_unavailable'],
      ['unavailable snapshot', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'unavailable' }), 'E_SHARING_QUOTA_UNAVAILABLE', 'quota_unavailable'],
      ['unavailable window', qSnap('deepseek-oauth', [{ id: 'u', name: 'U', status: 'unavailable' }]), 'E_SHARING_QUOTA_UNAVAILABLE', 'quota_unavailable'],
      ['expired plan', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'expired' }), 'E_SHARING_PLAN_EXPIRED', 'plan_expired'],
    ]) {
      await withQManager({
        providers: ['deepseek-oauth'],
        quota: new Map([['deepseek-oauth', snapshot]]),
      }, async ({ mgr, settingsBox }) => {
        let err
        try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
        ok(String(err?.message ?? err).includes(expectedCode), `${label} rejects manual enable with ${expectedCode}`)
        eq(settingsBox.current.pausedProviders['deepseek-oauth'], true)
        eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.reason, expectedReason)
        eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.autoResumeEligible, false)
      })
    }

    // Multi-pool: one exhausted + one healthy allows enable and excludes only the exhausted pool.
    await withQManager({
      providers: ['google-antigravity-acp'],
      quota: new Map([['google-antigravity-acp', qPools('google-antigravity-acp', 100, 0)]]),
    }, async ({ mgr, settingsBox }) => {
      const syncIdx = qSyncBodies.length
      const st = await mgr.setProviderPaused('google-antigravity-acp', false)
      eq(st.providers.find((p) => p.providerId === 'google-antigravity-acp')?.paused, false, 'multi-pool provider enables with one healthy pool')
      eq(settingsBox.current.pausedProviders['google-antigravity-acp'], false)
      const synced = qSyncBodies[qSyncBodies.length - 1]
      ok(qSyncBodies.length > syncIdx, 'multi-pool enable syncs')
      ok(synced.models.some((m) => m.modelId === 'gemini-4-neon'), 'healthy pool model is synced')
      ok(!synced.models.some((m) => m.modelId === 'claude-sonnet-5-5'), 'exhausted pool model is excluded from sync')
    })

    // Multi-pool: all pools exhausted enters cooling_down standby (switch ON).
    await withQManager({
      providers: ['google-antigravity-acp'],
      quota: new Map([['google-antigravity-acp', qPools('google-antigravity-acp', 100, 100)]]),
    }, async ({ mgr, settingsBox }) => {
      const st = await mgr.setProviderPaused('google-antigravity-acp', false)
      eq(settingsBox.current.pausedProviders['google-antigravity-acp'], false, 'all pools exhausted keeps switch ON')
      const rec = settingsBox.current.providerAutoPause?.['google-antigravity-acp']
      eq(rec?.reason, 'quota_exhausted')
      eq(rec?.autoResumeEligible, true, 'all pools exhausted standby arms auto-resume')
      eq(rec?.autoResumeAt, Q_RESET)
      const p = st.providers.find((x) => x.providerId === 'google-antigravity-acp')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_exhausted')
      const synced = qSyncBodies[qSyncBodies.length - 1]
      ok(!synced.models.some((m) => m.modelId === 'claude-sonnet-5-5' || m.modelId === 'gemini-4-neon'), 'all-exhausted standby excludes all pools from sync')
    })

    // ── Pre-enable gate: master setEnabled(true) ──
    await withQManager({
      providers: ['kimi-oauth', 'deepseek-oauth', 'chatgpt-api'],
      quota: new Map([
        ['kimi-oauth', qUsed('kimi-oauth', 10, 100)],
        ['deepseek-oauth', qBalance('deepseek-oauth', 0)],
        ['chatgpt-api', qUsed('chatgpt-api', 99, 100, { resetsAt: Q_RESET })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      const st = await mgr.setEnabled(true)
      eq(st.enabled, true, 'master enable succeeds with one healthy provider')
      eq(settingsBox.current.enabled, true)
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'healthy provider is enabled')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'zero-balance provider is hard-paused')
      eq(settingsBox.current.pausedProviders['chatgpt-api'], false, 'quota_exhausted provider stays ON in standby')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.reason, 'insufficient_balance')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.autoResumeEligible, false)
      eq(settingsBox.current.providerAutoPause?.['chatgpt-api']?.reason, 'quota_exhausted')
      eq(settingsBox.current.providerAutoPause?.['chatgpt-api']?.autoResumeEligible, true)
      eq(settingsBox.current.providerAutoPause?.['chatgpt-api']?.autoResumeAt, Q_RESET)
      eq(st.providers.find((p) => p.providerId === 'chatgpt-api')?.state, 'cooling_down')
      eq(st.providers.find((p) => p.providerId === 'chatgpt-api')?.paused, false)
      const synced = qSyncBodies[qSyncBodies.length - 1]
      ok(synced.models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'only healthy provider model synced')
      ok(!synced.models.some((m) => m.modelId === 'deepseek-v4' || m.modelId === 'gpt-5.6-luna'), 'skipped provider models are not synced')
    })

    // All hard-terminal candidates (no standby-eligible quota_exhausted) reject enable.
    await withQManager({
      providers: ['deepseek-oauth', 'kimi-oauth'],
      quota: new Map([
        ['deepseek-oauth', qBalance('deepseek-oauth', 0)],
        ['kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'expired' })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      let err
      try { await mgr.setEnabled(true) } catch (e) { err = e }
      ok(String(err?.message ?? err).includes('E_SHARING_NO_ELIGIBLE_QUOTA'), 'all hard-terminal candidates keep enabled false with E_SHARING_NO_ELIGIBLE_QUOTA')
      eq(settingsBox.current.enabled, false)
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true)
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true)
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.reason, 'plan_expired')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.autoResumeEligible, false)
      const st = await mgr.getStatus()
      eq(st.enabled, false)
    })

    // Master enable succeeds when the only recoverable provider is quota_exhausted standby.
    await withQManager({
      providers: ['deepseek-oauth', 'chatgpt-api'],
      quota: new Map([
        ['deepseek-oauth', qBalance('deepseek-oauth', 0)],
        ['chatgpt-api', qUsed('chatgpt-api', 99, 100, { resetsAt: Q_RESET })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      const st = await mgr.setEnabled(true)
      eq(st.enabled, true, 'quota_exhausted standby counts as eligible for master enable')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true)
      eq(settingsBox.current.pausedProviders['chatgpt-api'], false)
      eq(st.providers.find((p) => p.providerId === 'chatgpt-api')?.state, 'cooling_down')
      eq(qSyncBodies[qSyncBodies.length - 1].models.length, 0, 'hard-paused + standby providers advertise no models')
    })

    // ── First-rejection immediate auto-pause ──
    // 402 -> immediate insufficient_balance and sync strips models.
    await withQManager({
      providers: ['deepseek-oauth'],
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
      callAdapter: async () => jsonBody({ error: { message: 'payment required' } }, 402),
    }, async ({ mgr, settingsBox }) => {
      await mgr.setEnabled(true)
      const syncIdx = qSyncBodies.length
      await mgr.handlePlatformRequest(reqBody('deepseek-v4'))
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true)
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'insufficient_balance')
      eq(rec?.autoResumeEligible, false)
      ok(qSyncBodies.length > syncIdx, '402 auto-pause immediately syncs')
      eq(qSyncBodies[qSyncBodies.length - 1].models.length, 0, '402 auto-pause strips provider models from sync')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p?.paused, true); eq(p?.autoPauseReason, 'insufficient_balance')
    })

    // 401 after refresh failure -> immediate plan_expired.
    await withQManager({
      providers: ['kimi-oauth'],
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
      refreshCredentialOnce: async () => { throw new Error('refresh down') },
      callAdapter: async () => jsonBody({ error: { message: 'unauthorized' } }, 401),
    }, async ({ mgr, settingsBox }) => {
      await mgr.setEnabled(true)
      const syncIdx = qSyncBodies.length
      await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true)
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      eq(rec?.reason, 'plan_expired')
      eq(rec?.autoResumeEligible, false)
      ok(qSyncBodies.length > syncIdx, '401 auto-pause syncs')
      eq(qSyncBodies[qSyncBodies.length - 1].models.length, 0)
    })

    // 401 recovered by refreshCredentialOnce -> NOT paused.
    await withQManager({
      providers: ['kimi-oauth'],
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
      refreshCredentialOnce: async () => ({ access: 'fresh-token' }),
      callAdapter: async (providerId, args, ctx) => {
        if (ctx.adapterCalls.length === 1) return jsonBody({ error: { message: 'unauthorized' } }, 401)
        return jsonBody({ id: 'x', choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } })
      },
    }, async ({ mgr, settingsBox, adapterCalls }) => {
      await mgr.setEnabled(true)
      await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
      eq(adapterCalls.length, 2, '401 retried once after credential refresh')
      eq(adapterCalls[1].credential?.access, 'fresh-token', 'retry uses refreshed credential')
      ok(settingsBox.current.pausedProviders['kimi-oauth'] !== true, 'successful 401 retry does not pause provider')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'successful 401 retry writes no providerAutoPause')
    })

    // 403 / 400 / 429 with ban body -> immediate account_banned.
    for (const status of [403, 400, 429]) {
      await withQManager({
        providers: ['kimi-oauth'],
        quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
        callAdapter: async () => jsonBody({ error: { message: 'account_suspended' } }, status),
      }, async ({ mgr, settingsBox }) => {
        await mgr.setEnabled(true)
        const syncIdx = qSyncBodies.length
        await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
        eq(settingsBox.current.pausedProviders['kimi-oauth'], true, `${status} ban body pauses provider`)
        const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
        eq(rec?.reason, 'account_banned', `${status} ban body maps to account_banned`)
        eq(rec?.autoResumeEligible, false)
        ok(qSyncBodies.length > syncIdx, `${status} ban auto-pause syncs`)
        eq(qSyncBodies[qSyncBodies.length - 1].models.length, 0, `${status} ban auto-pause strips models`)
      })
    }

    // 429 with exhausted refreshed quota -> immediate quota_exhausted with auto-resume persisted.
    {
      let refreshedSnapshot = qUsed('kimi-oauth', 10, 100)
      await withQManager({
        providers: ['kimi-oauth'],
        quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
        refreshProviderQuota: async () => refreshedSnapshot,
        callAdapter: async () => jsonBody({ error: { message: 'too many requests' } }, 429),
      }, async ({ mgr, settingsBox }) => {
        await mgr.setEnabled(true)
        refreshedSnapshot = qUsed('kimi-oauth', 99, 100, { resetsAt: Q_RESET })
        const syncIdx = qSyncBodies.length
        await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
        eq(settingsBox.current.pausedProviders['kimi-oauth'], false, '429 exhausted refreshed quota stays switch ON')
        const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
        eq(rec?.reason, 'quota_exhausted')
        eq(rec?.autoResumeEligible, true, '429 exhausted refreshed quota is auto-resume eligible')
        eq(rec?.autoResumeAt, Q_RESET, 'autoResumeAt persisted from reset window')
        const st = await mgr.getStatus()
        const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
        eq(p?.paused, false)
        eq(p?.state, 'cooling_down')
        eq(p?.autoPauseReason, 'quota_exhausted')
        eq(p?.autoResumeAt, Q_RESET, 'getStatus surfaces persisted autoResumeAt')
        ok(qSyncBodies.length > syncIdx, '429 standby syncs')
        ok(!qSyncBodies[qSyncBodies.length - 1].models.some((m) => m.modelId === 'kimi-k3.1-pro'), '429 standby strips models from sync')
      })
    }

    // 429 with healthy refreshed quota -> short rate_limited cooldown, provider stays on.
    await withQManager({
      providers: ['kimi-oauth'],
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
      callAdapter: async () => jsonBody({ error: { message: 'too many requests' } }, 429, { 'retry-after': '5' }),
    }, async ({ mgr, settingsBox }) => {
      await mgr.setEnabled(true)
      await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
      ok(settingsBox.current.pausedProviders['kimi-oauth'] !== true, 'healthy quota 429 keeps provider unpaused')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'healthy quota 429 writes no providerAutoPause')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false, 'provider stays paused:false under short rate_limited cooldown')
      eq(p?.autoPauseReason, 'rate_limited', 'short cooldown uses rate_limited reason')
    })

    // ── Scheduled auto-resume & restart persistence ──
    const persistedSettingsBox = { current: qSettings() }
    const persistedCreds = new Map()
    const persistedNowBox = { nowMs: Q_NOW }
    const persistedQuota = new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]])
    {
      let h1Refreshed = qBalance('deepseek-oauth', 5)
      const h1 = makeQManager({
        providers: ['deepseek-oauth'],
        settingsBox: persistedSettingsBox,
        creds: persistedCreds,
        nowBox: persistedNowBox,
        quota: persistedQuota,
        refreshProviderQuota: async () => h1Refreshed,
        callAdapter: async () => jsonBody({ error: { message: 'too many requests' } }, 429),
      })
      try {
        await h1.mgr.setEnabled(true)
        // The refreshed snapshot only becomes exhausted when the rejection is processed,
        // matching a live 429 before passive quota data catches up.
        h1Refreshed = qUsed('deepseek-oauth', 99, 100, { resetsAt: Q_RESET })
        await h1.mgr.handlePlatformRequest(reqBody('deepseek-v4'))
        const rec = persistedSettingsBox.current.providerAutoPause?.['deepseek-oauth']
        eq(rec?.autoResumeEligible, true, 'setup: persisted auto-resume is eligible')
        eq(rec?.autoResumeAt, Q_RESET, 'setup: persisted autoResumeAt matches reset')
      } finally {
        await h1.mgr.dispose().catch(() => {})
      }
    }
    {
      // Restart: new manager reads the persisted settings. It starts with no cached
      // status snapshot (cold start), connects, then auto-resumes after wall clock passes.
      const h2 = makeQManager({
        providers: ['deepseek-oauth'],
        settingsBox: persistedSettingsBox,
        creds: persistedCreds,
        nowBox: persistedNowBox,
        quota: persistedQuota,
      })
      try {
        eq(persistedSettingsBox.current.pausedProviders['deepseek-oauth'], false, 'restart starts in standby with switch ON')
        ok(persistedSettingsBox.current.providerAutoPause?.['deepseek-oauth'], 'restart still has persisted standby entry')
        persistedQuota.set('deepseek-oauth', qBalance('deepseek-oauth', 5))
        h2.mgr.startAutoResumeScheduler()
        ok(h2.mgr.autoResumeTimer !== null, 'restart arms auto-resume timer from persisted standby settings')
        const wsIdx = qWsMessages.length
        await h2.mgr.connect()
        await waitFor(() => h2.mgr.isConnected())
        persistedNowBox.nowMs = Date.parse(Q_RESET) + 1000
        const statusIdx = qStatusFetches
        const syncIdx = qSyncBodies.length
        await h2.mgr.runDueAutoResumes()
        eq(persistedSettingsBox.current.pausedProviders['deepseek-oauth'], false, 'due auto-resume keeps provider unpaused')
        eq(persistedSettingsBox.current.providerAutoPause?.['deepseek-oauth'], undefined, 'due auto-resume clears providerAutoPause')
        ok(qStatusFetches > statusIdx, 'cold-start auto-resume fetches server status before rebuilding mappings')
        ok(qSyncBodies.length > syncIdx, 'due auto-resume syncs models back to server')
        ok(qSyncBodies[qSyncBodies.length - 1].models.some((m) => m.modelId === 'deepseek-v4'), 'auto-resumed provider model is synced back')
        await waitFor(() => qWsMessages.slice(wsIdx).some((m) => m.type === 'provider.event' && m.event_type === 'provider_resumed'))
        const resumedEvent = qWsMessages.slice(wsIdx).find((m) => m.type === 'provider.event' && m.event_type === 'provider_resumed')
        eq(resumedEvent?.meta?.adapter_id, 'deepseek-oauth')
        const st = await h2.mgr.getStatus()
        const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
        eq(p?.paused, false)
        eq(p?.autoResumeAt, undefined, 'status clears autoResumeAt after resume')
        ok(p?.matchedModels?.includes('deepseek-v4'), 'rebuilt mappings expose resumed model')
        eq(h2.mgr.autoResumeTimer, null, 'no remaining auto-resume timer after map emptied')
      } finally {
        await h2.mgr.dispose().catch(() => {})
      }
    }

    // Manual pause clears providerAutoPause; advancing clock past old autoResumeAt never resumes.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': true },
        providerAutoPause: {
          'deepseek-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
    }, async ({ mgr, settingsBox, nowBox }) => {
      await mgr.setProviderPaused('deepseek-oauth', true)
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth'], undefined, 'manual pause clears persisted providerAutoPause')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true)
      nowBox.nowMs = Date.parse(Q_RESET) + 1000
      const syncIdx = qSyncBodies.length
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'manual pause never auto-resumes when clock passes old autoResumeAt')
      ok(qSyncBodies.length === syncIdx || !qSyncBodies[qSyncBodies.length - 1].models.some((m) => m.modelId === 'deepseek-v4'), 'manually paused model stays out of sync')
    })

    // insufficient_balance / plan_expired / account_banned never auto-resume even when clock advances.
    await withQManager({
      providers: ['deepseek-oauth', 'kimi-oauth', 'chatgpt-api'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': true, 'kimi-oauth': true, 'chatgpt-api': true },
        providerAutoPause: {
          'deepseek-oauth': { reason: 'insufficient_balance', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
          'kimi-oauth': { reason: 'plan_expired', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
          'chatgpt-api': { reason: 'account_banned', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
        },
      }),
      quota: new Map([
        ['deepseek-oauth', qBalance('deepseek-oauth', 5)],
        ['kimi-oauth', qUsed('kimi-oauth', 10, 100)],
        ['chatgpt-api', qUsed('chatgpt-api', 10, 100)],
      ]),
      nowMs: Date.parse(Q_RESET) + 2000,
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      eq(mgr.autoResumeTimer, null, 'non-quota_exhausted reasons do not arm scheduler')
      await mgr.runDueAutoResumes()
      for (const [id, reason] of [['deepseek-oauth', 'insufficient_balance'], ['kimi-oauth', 'plan_expired'], ['chatgpt-api', 'account_banned']]) {
        eq(settingsBox.current.pausedProviders[id], true, `${reason} never auto-resumes`)
        eq(settingsBox.current.providerAutoPause?.[id]?.reason, reason)
      }
    })

    // dispose() / stopAutoResumeScheduler() clean up timers.
    {
      const h = makeQManager({
        providers: ['deepseek-oauth'],
        settings: qSettings({
          enabled: true,
          pausedProviders: { 'deepseek-oauth': false },
          providerAutoPause: {
            'deepseek-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
          },
        }),
      })
      try {
        h.mgr.startAutoResumeScheduler()
        ok(h.mgr.autoResumeTimer !== null, 'startAutoResumeScheduler arms timer')
        h.mgr.stopAutoResumeScheduler()
        eq(h.mgr.autoResumeTimer, null, 'stopAutoResumeScheduler clears timer')
        eq(h.mgr.autoResumeSchedulerActive, false)
        h.mgr.startAutoResumeScheduler()
        ok(h.mgr.autoResumeTimer !== null, 'restart arms timer again')
        await h.mgr.dispose()
        eq(h.mgr.autoResumeTimer, null, 'dispose clears auto-resume timer')
        eq(h.mgr.autoResumeSchedulerActive, false, 'dispose deactivates auto-resume scheduler')
      } finally {
        await h.mgr.dispose().catch(() => {})
      }
    }

    // ── #109 quota_exhausted with resetsAt stays switch ON, skips routing, auto-resumes ──
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({ enabled: true, pausedProviders: { 'kimi-oauth': false } }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 99, 100, { resetsAt: Q_RESET })]]),
    }, async ({ mgr, settingsBox, quotaMap, nowBox }) => {
      const frames = []
      mgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) }
      mgr.wsOpened = true
      await mgr.fetchServerStatus(true)
      const snap = qUsed('kimi-oauth', 99, 100, { resetsAt: Q_RESET })
      await mgr.handleQuotaSnapshotUpdated(snap)
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'quota_exhausted with reset keeps switch ON')
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      eq(rec?.reason, 'quota_exhausted')
      eq(rec?.autoResumeEligible, true)
      eq(rec?.autoResumeAt, Q_RESET)
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_exhausted')
      eq(p?.autoResumeAt, Q_RESET)
      await mgr.sync({ enabled: true })
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'standby provider excluded from sync')
      await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
      const busyErr = frames.find((f) => f.type === 'provider.error' && f.request_id === 'req-kimi-k3.1-pro')
      eq(busyErr?.code, 'busy')
      eq(busyErr?.detail?.error_class, 'quota_exhausted')
      nowBox.nowMs = Date.parse(Q_RESET) + 1000
      quotaMap.set('kimi-oauth', qUsed('kimi-oauth', 10, 100))
      const syncIdx = qSyncBodies.length
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'due auto-resume clears standby record')
      ok(qSyncBodies.length > syncIdx, 'auto-resume re-syncs provider models')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'recovered model advertised again')
      ok(frames.some((f) => f.type === 'provider.event' && f.event_type === 'provider_resumed' && f.meta?.adapter_id === 'kimi-oauth'), 'auto-resume emits provider_resumed')
      const st2 = await mgr.getStatus()
      const p2 = st2.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p2?.state, 'on')
      eq(p2?.paused, false)
      eq(p2?.autoPauseReason, undefined)
      eq(p2?.autoResumeAt, undefined)
    })

    // ── #109 quota_exhausted WITHOUT resetsAt: internal nextCheckAt, periodic recovery/hard transition ──
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({ enabled: true, pausedProviders: { 'kimi-oauth': false } }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 99, 100)]]),
      noResetQuotaRetryMs: 30 * 60 * 1000,
    }, async ({ mgr, settingsBox, quotaMap, nowBox }) => {
      await mgr.handleQuotaSnapshotUpdated(qUsed('kimi-oauth', 99, 100))
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'no-reset standby keeps switch ON')
      eq(rec?.reason, 'quota_exhausted')
      eq(rec?.autoResumeEligible, true)
      eq(rec?.autoResumeAt, undefined, 'no-reset standby does not invent autoResumeAt')
      eq(rec?.nextCheckAt, new Date(Q_NOW + 30 * 60 * 1000).toISOString(), 'internal nextCheckAt set +30m')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_exhausted')
      eq(p?.autoResumeAt, undefined, 'nextCheckAt is never exposed as autoResumeAt')
      nowBox.nowMs = Q_NOW + 29 * 60 * 1000
      quotaMap.set('kimi-oauth', qUsed('kimi-oauth', 10, 100))
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.reason, 'quota_exhausted', 'standby not due before nextCheckAt')
      nowBox.nowMs = Q_NOW + 30 * 60 * 1000 + 1
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'periodic healthy check recovers standby')
      const st2 = await mgr.getStatus()
      eq(st2.providers.find((x) => x.providerId === 'kimi-oauth')?.state, 'on')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'periodic recovery re-syncs model')
      // Enter no-reset standby again, then periodic check reports plan_expired -> hard pause.
      nowBox.nowMs = Q_NOW + 40 * 60 * 1000
      quotaMap.set('kimi-oauth', qUsed('kimi-oauth', 99, 100))
      await mgr.handleQuotaSnapshotUpdated(qUsed('kimi-oauth', 99, 100))
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.reason, 'quota_exhausted')
      nowBox.nowMs += 30 * 60 * 1000 + 1
      quotaMap.set('kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'expired' }))
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true, 'periodic hard reason turns switch OFF')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.reason, 'plan_expired')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.autoResumeEligible, false)
      const stHard = await mgr.getStatus()
      const pHard = stHard.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(pHard?.paused, true)
      eq(pHard?.state, 'paused')
      eq(pHard?.autoPauseReason, 'plan_expired')
    })

    // ── #109 transient 429 rate_limited: cooling_down, skips sync, timer expiry re-syncs ON ──
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({ enabled: true, pausedProviders: { 'kimi-oauth': false } }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
      callAdapter: async () => jsonBody({ error: { message: 'too many requests' } }, 429, { 'retry-after': '5' }),
      emitEvent: (ev) => { if (ev?.type === 'fatiaoai_sharing_changed' && ev.status?.providers) statusEmits.push(ev.status) },
    }, async ({ mgr, settingsBox, nowBox }) => {
      statusEmits.length = 0
      await mgr.setEnabled(true)
      mgr.startAutoResumeScheduler()
      const syncIdx = qSyncBodies.length
      await mgr.handlePlatformRequest(reqBody('kimi-k3.1-pro'))
      eq(settingsBox.current.pausedProviders['kimi-oauth'] !== true, true, 'rate_limited keeps switch ON')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'rate_limited persists no standby record')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'rate_limited')
      eq(p?.autoResumeAt, undefined)
      ok(qSyncBodies.length > syncIdx, 'rate_limited syncs cooling status')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'rate_limited model excluded from sync')
      ok(mgr.autoResumeTimer !== null, 'rate_limited cooldown arms recovery timer')
      nowBox.nowMs += 6000
      await mgr.runDueAutoResumes()
      const st2 = await mgr.getStatus()
      const p2 = st2.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p2?.state, 'on', 'rate_limited expiry returns provider to on')
      eq(p2?.autoPauseReason, undefined)
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'rate_limited expiry re-syncs model')
      ok(statusEmits.some((s) => s.providers.find((x) => x.providerId === 'kimi-oauth')?.state === 'on'), 'rate_limited expiry emits on status')
      eq(mgr.autoResumeTimer, null, 'rate_limited expiry clears timer')
    })

    // ── #109 multi-pool partial cooldown stays on; all pools exhausted cool; one pool recovery restores ──
    await withQManager({
      providers: ['google-antigravity-acp'],
      settings: qSettings({ enabled: true, pausedProviders: { 'google-antigravity-acp': false } }),
      quota: new Map([['google-antigravity-acp', qPools('google-antigravity-acp', 100, 0)]]),
    }, async ({ mgr, settingsBox, quotaMap }) => {
      await mgr.setEnabled(true)
      await mgr.sync({ enabled: true })
      const stPartial = await mgr.getStatus()
      const pPartial = stPartial.providers.find((x) => x.providerId === 'google-antigravity-acp')
      eq(pPartial?.state, 'on', 'partial pool cooldown keeps provider on')
      eq(pPartial?.paused, false)
      eq(pPartial?.autoPauseReason, undefined, 'partial pool cooldown exposes no autoPauseReason')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'gemini-4-neon'), 'healthy pool model synced')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'claude-sonnet-5-5'), 'cooled pool model excluded from sync')
      const allSnap = qPools('google-antigravity-acp', 100, 100)
      quotaMap.set('google-antigravity-acp', allSnap)
      mgr.evaluateQuotaBackoff('google-antigravity-acp', allSnap)
      const stAll = await mgr.getStatus()
      const pAll = stAll.providers.find((x) => x.providerId === 'google-antigravity-acp')
      eq(pAll?.state, 'cooling_down', 'all pools exhausted shows cooling_down')
      eq(pAll?.paused, false)
      eq(pAll?.autoPauseReason, 'quota_threshold')
      await mgr.sync({ enabled: true })
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'gemini-4-neon' || m.modelId === 'claude-sonnet-5-5'), 'all-exhausted excludes every pool')
      const oneRecovered = qPools('google-antigravity-acp', 0, 100)
      quotaMap.set('google-antigravity-acp', oneRecovered)
      await mgr.handleQuotaSnapshotUpdated(oneRecovered)
      await mgr.sync({ enabled: true })
      const stRec = await mgr.getStatus()
      const pRec = stRec.providers.find((x) => x.providerId === 'google-antigravity-acp')
      eq(pRec?.state, 'on', 'one recovered pool restores on')
      eq(pRec?.autoPauseReason, undefined)
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'claude-sonnet-5-5'), 'recovered claude pool model synced')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'gemini-4-neon'), 'still-exhausted gemini pool stays excluded')
      // Live all-exhausted active snapshot enters quota standby and healthy snapshot recovers.
      quotaMap.set('google-antigravity-acp', allSnap)
      await mgr.handleQuotaSnapshotUpdated(allSnap)
      const stStandby = await mgr.getStatus()
      eq(stStandby.providers.find((x) => x.providerId === 'google-antigravity-acp')?.state, 'cooling_down')
      eq(settingsBox.current.pausedProviders['google-antigravity-acp'], false)
      quotaMap.set('google-antigravity-acp', oneRecovered)
      await mgr.handleQuotaSnapshotUpdated(oneRecovered)
      const stLiveRec = await mgr.getStatus()
      eq(stLiveRec.providers.find((x) => x.providerId === 'google-antigravity-acp')?.state, 'on')
    })

    // ── #109 ChatGPT downgrade standby ON: toggle, recovery, manual pause guard ──
    await withQManager({
      providers: ['chatgpt-api'],
      settings: qSettings({ enabled: true, pausedProviders: { 'chatgpt-api': false } }),
      quota: new Map([['chatgpt-api', qUsed('chatgpt-api', 10, 100)]]),
    }, async ({ mgr, settingsBox }) => {
      const frames = []
      mgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)) }
      mgr.wsOpened = true
      await mgr.setEnabled(true)
      const syncIdx = qSyncBodies.length
      await mgr.handleChatgptObservation({
        kind: 'downgraded', requestedModel: 'gpt-5.6-luna', actualModel: 'gpt-4.1', reason: 'model_downgraded', source: 'passive', observedAt: new Date(Q_NOW).toISOString(),
      })
      eq(settingsBox.current.pausedProviders['chatgpt-api'] !== true, true, 'downgrade keeps chatgpt switch ON')
      eq(settingsBox.current.chatgptDowngrade?.downgraded, true)
      ok(qSyncBodies.length > syncIdx, 'downgrade syncs model removal')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'gpt-5.6-luna'), 'downgraded model excluded from sync')
      const stDown = await mgr.getStatus()
      const pDown = stDown.providers.find((x) => x.providerId === 'chatgpt-api')
      eq(pDown?.paused, false)
      eq(pDown?.state, 'downgraded')
      eq(pDown?.autoResumeAt, undefined)
      eq(pDown?.downgrade?.downgraded, true)
      await mgr.handlePlatformRequest(reqBody('gpt-5.6-luna'))
      const downErr = frames.find((f) => f.type === 'provider.error' && f.request_id === 'req-gpt-5.6-luna')
      eq(downErr?.code, 'provider_unavailable', 'downgraded model not routed')
      eq(downErr?.detail?.error_class, 'no_mapping')
      const stOff = await mgr.setProviderPaused('chatgpt-api', true)
      eq(stOff.providers.find((x) => x.providerId === 'chatgpt-api')?.state, 'paused')
      const stOn = await mgr.setProviderPaused('chatgpt-api', false)
      eq(stOn.providers.find((x) => x.providerId === 'chatgpt-api')?.paused, false)
      eq(stOn.providers.find((x) => x.providerId === 'chatgpt-api')?.state, 'downgraded')
      const syncIdxHealthy = qSyncBodies.length
      await mgr.handleChatgptObservation({
        kind: 'healthy', requestedModel: 'gpt-5.6-luna', actualModel: 'gpt-5.6-luna', source: 'passive', observedAt: new Date(Q_NOW).toISOString(),
      })
      eq(settingsBox.current.chatgptDowngrade?.downgraded, false)
      eq(settingsBox.current.pausedProviders['chatgpt-api'], false)
      ok(qSyncBodies.length > syncIdxHealthy, 'healthy observation re-syncs chatgpt')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'gpt-5.6-luna'), 'healthy observation re-advertises model')
      ok(frames.some((f) => f.type === 'provider.event' && f.event_type === 'provider_resumed' && f.reason === 'chatgpt_recovered' && f.meta?.adapter_id === 'chatgpt-api'), 'healthy observation emits provider_resumed chatgpt_recovered')
      const stHealthy = await mgr.getStatus()
      const pHealthy = stHealthy.providers.find((x) => x.providerId === 'chatgpt-api')
      eq(pHealthy?.paused, false)
      eq(pHealthy?.state, 'on')
      eq(pHealthy?.autoResumeAt, undefined)
      // Manual pause during downgraded blocks automatic healthy resume.
      await mgr.handleChatgptObservation({
        kind: 'downgraded', requestedModel: 'gpt-5.6-luna', actualModel: 'gpt-4.1', reason: 'model_downgraded', source: 'passive', observedAt: new Date(Q_NOW).toISOString(),
      })
      await mgr.setProviderPaused('chatgpt-api', true)
      await mgr.handleChatgptObservation({
        kind: 'healthy', requestedModel: 'gpt-5.6-luna', actualModel: 'gpt-5.6-luna', source: 'passive', observedAt: new Date(Q_NOW).toISOString(),
      })
      eq(settingsBox.current.chatgptDowngrade?.downgraded, false)
      eq(settingsBox.current.pausedProviders['chatgpt-api'], true, 'healthy observation does not unpause manually paused chatgpt')
      const stStillPaused = await mgr.getStatus()
      eq(stStillPaused.providers.find((x) => x.providerId === 'chatgpt-api')?.state, 'paused')
    })

    // Master enable accepts a downgraded chatgpt-api into downgraded standby.
    await withQManager({
      providers: ['chatgpt-api'],
      settings: qSettings({
        enabled: false,
        pausedProviders: { 'chatgpt-api': true },
        chatgptDowngrade: { downgraded: true, requestedModel: 'gpt-5.6-luna', source: 'passive' },
      }),
      quota: new Map([['chatgpt-api', qUsed('chatgpt-api', 10, 100)]]),
    }, async ({ mgr, settingsBox }) => {
      const st = await mgr.setEnabled(true)
      eq(st.enabled, true, 'downgraded chatgpt counts as accepted candidate')
      eq(settingsBox.current.pausedProviders['chatgpt-api'], false)
      eq(settingsBox.current.providerAutoPause?.['chatgpt-api'], undefined)
      const p = st.providers.find((x) => x.providerId === 'chatgpt-api')
      eq(p?.paused, false)
      eq(p?.state, 'downgraded')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'gpt-5.6-luna'), 'downgraded master enable excludes model from sync')
    })

    // ── #109 legacy #105 migration on reconcileAndConnect and manual pause override ──
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': true },
        providerAutoPause: {
          'deepseek-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      await mgr.reconcileAndConnect()
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false, 'legacy #105 hard-paused quota entry migrates to standby ON')
      ok(settingsBox.current.providerAutoPause?.['deepseek-oauth'], 'migration preserves standby record')
      ok(mgr.autoResumeTimer !== null, 'migration arms recovery timer')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      await waitFor(() => mgr.isConnected())
    })

    // ── #109 legacy #105 no-reset quota_exhausted (autoResumeEligible false, no timestamps) migrates too ──
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'kimi-oauth': true },
        providerAutoPause: {
          'kimi-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW).toISOString(), autoResumeEligible: false },
        },
      }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 99, 100)]]),
      noResetQuotaRetryMs: 30 * 60 * 1000,
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      await mgr.reconcileAndConnect()
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'legacy #105 no-reset quota entry migrates to standby ON')
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      ok(rec, 'migration retains upgraded standby record')
      eq(rec?.reason, 'quota_exhausted')
      eq(rec?.autoResumeEligible, true, 'migration upgrades autoResumeEligible')
      eq(rec?.autoResumeAt, undefined, 'migration does not invent autoResumeAt')
      eq(rec?.nextCheckAt, new Date(Q_NOW + 30 * 60 * 1000).toISOString(), 'migration schedules periodic nextCheckAt')
      ok(mgr.autoResumeTimer !== null, 'migration arms recovery timer for no-reset standby')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_exhausted')
      await waitFor(() => mgr.isConnected())
    })

    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'kimi-oauth': false },
        providerAutoPause: {
          'kimi-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW).toISOString(), autoResumeAt: Q_RESET, autoResumeEligible: true },
        },
      }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 99, 100, { resetsAt: Q_RESET })]]),
    }, async ({ mgr, settingsBox, nowBox, quotaMap }) => {
      const stPause = await mgr.setProviderPaused('kimi-oauth', true)
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'manual pause during cooling_down clears standby')
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true)
      eq(stPause.providers.find((x) => x.providerId === 'kimi-oauth')?.state, 'paused')
      nowBox.nowMs = Date.parse(Q_RESET) + 1000
      quotaMap.set('kimi-oauth', qUsed('kimi-oauth', 10, 100))
      const syncIdx = qSyncBodies.length
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true, 'manual pause during cooling_down never auto-resumes')
      ok(qSyncBodies.length === syncIdx || !qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'manually paused standby model stays out of sync')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'kimi-oauth')
      eq(p?.state, 'paused')
      eq(p?.autoPauseReason, undefined)
    })

    // ── #109 edge: earliest due timestamp across autoResumeAt/nextCheckAt, and multi-pool recovery reactive sync/emit ──
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'kimi-oauth': false },
        providerAutoPause: {
          'kimi-oauth': {
            reason: 'quota_exhausted',
            pausedAt: new Date(Q_NOW - 60_000).toISOString(),
            autoResumeAt: new Date(Q_NOW).toISOString(),
            nextCheckAt: new Date(Q_NOW + 30 * 60 * 1000).toISOString(),
            autoResumeEligible: true,
          },
        },
      }),
      quota: new Map([['kimi-oauth', qUsed('kimi-oauth', 10, 100)]]),
    }, async ({ mgr, settingsBox }) => {
      const syncIdx = qSyncBodies.length
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'due autoResumeAt earlier than nextCheckAt is picked up by runDueAutoResumes')
      ok(qSyncBodies.length > syncIdx, 'due autoResumeAt re-syncs provider models')
      const st = await mgr.getStatus()
      eq(st.providers.find((x) => x.providerId === 'kimi-oauth')?.state, 'on', 'due autoResumeAt recovers even with future nextCheckAt')
      mgr.startAutoResumeScheduler()
      eq(mgr.autoResumeTimer, null, 'cleared due entry leaves no spinning 0ms timer')
    })

    await withQManager({
      providers: ['google-antigravity-acp'],
      settings: qSettings({ enabled: true, pausedProviders: { 'google-antigravity-acp': false } }),
      quota: new Map([['google-antigravity-acp', qPools('google-antigravity-acp', 100, 0)]]),
      emitEvent: (ev) => { if (ev?.type === 'fatiaoai_sharing_changed' && ev.status?.providers) statusEmits.push(ev.status) },
    }, async ({ mgr, quotaMap }) => {
      await mgr.setEnabled(true)
      await mgr.sync({ enabled: true })
      const allSnap = qPools('google-antigravity-acp', 100, 100)
      quotaMap.set('google-antigravity-acp', allSnap)
      mgr.evaluateQuotaBackoff('google-antigravity-acp', allSnap)
      await mgr.sync({ enabled: true })
      const stCool = await mgr.getStatus()
      eq(stCool.providers.find((x) => x.providerId === 'google-antigravity-acp')?.state, 'cooling_down', 'setup: all-pools-exhausted is cooling_down')
      const syncIdx = qSyncBodies.length
      statusEmits.length = 0
      const oneRecovered = qPools('google-antigravity-acp', 0, 100)
      quotaMap.set('google-antigravity-acp', oneRecovered)
      await mgr.handleQuotaSnapshotUpdated(oneRecovered)
      ok(qSyncBodies.length > syncIdx, 'multi-pool snapshot recovering all-exhausted to one-healthy re-syncs immediately')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'claude-sonnet-5-5'), 'recovered pool model re-synced immediately')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'gemini-4-neon'), 'still-exhausted pool model stays excluded')
      ok(statusEmits.some((s) => s.providers.find((x) => x.providerId === 'google-antigravity-acp')?.state === 'on'), 'multi-pool recovery emits on status immediately')
      const stOn = await mgr.getStatus()
      eq(stOn.providers.find((x) => x.providerId === 'google-antigravity-acp')?.state, 'on', 'multi-pool recovery restores on status')
    })
    // ── quota_unavailable transient standby across remote config, scheduled retry, sync, and restart ──
    const UNAVAIL_RETRY_MS = 90_000

    // Remote desired_config during transient quota_unavailable keeps switch ON in cooling_down standby
    // and recovers on the scheduled retry without waiting for a reset timestamp.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({ enabled: false, configVersion: 0, pausedProviders: {} }),
      quota: new Map([['deepseek-oauth', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })]]),
      autoResumeRetryDelayMs: UNAVAIL_RETRY_MS,
    }, async ({ mgr, settingsBox, quotaMap, nowBox }) => {
      const frames = []
      mgr.ws = { readyState: 1, send: (raw) => frames.push(JSON.parse(raw)), close() {} }
      mgr.wsOpened = true
      mgr.startAutoResumeScheduler()
      const syncIdx = qSyncBodies.length
      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 1,
        desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      }))
      eq(settingsBox.current.enabled, true, 'remote enable succeeds during quota_unavailable')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false, 'quota_unavailable keeps provider switch ON')
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'quota_unavailable')
      eq(rec?.autoResumeEligible, true, 'quota_unavailable standby is auto-resume eligible')
      eq(rec?.nextCheckAt, new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(), 'quota_unavailable schedules retry nextCheckAt')
      eq(rec?.autoResumeAt, undefined, 'quota_unavailable never invents autoResumeAt')
      ok(mgr.autoResumeTimer !== null, 'remote quota_unavailable standby arms autoResumeTimer')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p?.paused, false)
      eq(p?.state, 'cooling_down')
      eq(p?.autoPauseReason, 'quota_unavailable')
      eq(p?.autoResumeAt, undefined)
      ok(qSyncBodies.length > syncIdx, 'remote quota_unavailable standby syncs status')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'deepseek-v4'), 'quota_unavailable standby models excluded from sync')

      nowBox.nowMs = Q_NOW + UNAVAIL_RETRY_MS + 1
      quotaMap.set('deepseek-oauth', qBalance('deepseek-oauth', 5))
      const syncIdx2 = qSyncBodies.length
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth'], undefined, 'scheduled retry clears quota_unavailable standby')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false)
      eq(mgr.autoResumeTimer, null, 'recovered provider leaves no pending timer')
      ok(qSyncBodies.length > syncIdx2, 'quota_unavailable recovery re-syncs provider')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'deepseek-v4'), 'recovered quota_unavailable provider models advertised')
      ok(frames.some((f) => f.type === 'provider.event' && f.event_type === 'provider_resumed' && f.reason === 'quota_recovered' && f.meta?.adapter_id === 'deepseek-oauth'), 'quota_unavailable recovery emits provider_resumed')
      const st2 = await mgr.getStatus()
      const p2 = st2.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p2?.state, 'on')
      eq(p2?.paused, false)
      eq(p2?.autoPauseReason, undefined)
    })

    // Remote desired_config recovers a legacy hard-paused quota_unavailable entry when quota is healthy again.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': true },
        providerAutoPause: {
          'deepseek-oauth': { reason: 'quota_unavailable', pausedAt: new Date(Q_NOW - 60_000).toISOString(), autoResumeEligible: false },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
    }, async ({ mgr, settingsBox }) => {
      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 1,
        desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      }))
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false, 'remote enable re-checks previous quota_unavailable pause')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth'], undefined, 'healthy quota clears previous quota_unavailable record')
      const st = await mgr.getStatus()
      const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p?.state, 'on')
      eq(p?.paused, false)
      eq(p?.autoPauseReason, undefined)
    })

    // A due quota_exhausted provider whose quota refresh returns an error snapshot stays ON in standby
    // and recovers on a later retry; genuine terminal snapshots still hard-pause.
    await withQManager({
      providers: ['kimi-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'kimi-oauth': false },
        providerAutoPause: {
          'kimi-oauth': {
            reason: 'quota_exhausted',
            pausedAt: new Date(Q_NOW - 60_000).toISOString(),
            nextCheckAt: new Date(Q_NOW).toISOString(),
            autoResumeEligible: true,
          },
        },
      }),
      quota: new Map([['kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })]]),
      autoResumeRetryDelayMs: UNAVAIL_RETRY_MS,
    }, async ({ mgr, settingsBox, quotaMap, nowBox }) => {
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'error snapshot during due retry does not hard-pause')
      const rec = settingsBox.current.providerAutoPause?.['kimi-oauth']
      eq(rec?.reason, 'quota_exhausted', 'quota_exhausted reason preserved across transient fetch error')
      eq(rec?.autoResumeEligible, true)
      eq(rec?.nextCheckAt, new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(), 'transient fetch error reschedules nextCheckAt')
      eq(rec?.autoResumeAt, undefined)
      nowBox.nowMs = Q_NOW + UNAVAIL_RETRY_MS + 1
      quotaMap.set('kimi-oauth', qUsed('kimi-oauth', 10, 100))
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth'], undefined, 'later healthy retry clears standby')
      const st = await mgr.getStatus()
      eq(st.providers.find((x) => x.providerId === 'kimi-oauth')?.state, 'on')
    })

    await withQManager({
      providers: ['deepseek-oauth', 'kimi-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': false, 'kimi-oauth': false },
        providerAutoPause: {
          'deepseek-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW - 60_000).toISOString(), nextCheckAt: new Date(Q_NOW).toISOString(), autoResumeEligible: true },
          'kimi-oauth': { reason: 'quota_exhausted', pausedAt: new Date(Q_NOW - 60_000).toISOString(), nextCheckAt: new Date(Q_NOW).toISOString(), autoResumeEligible: true },
        },
      }),
      quota: new Map([
        ['deepseek-oauth', qBalance('deepseek-oauth', 0)],
        ['kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'expired' })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      await mgr.runDueAutoResumes()
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'insufficient_balance snapshot still hard-pauses')
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true, 'plan_expired snapshot still hard-pauses')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.reason, 'insufficient_balance')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.autoResumeEligible, false)
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.reason, 'plan_expired')
      eq(settingsBox.current.providerAutoPause?.['kimi-oauth']?.autoResumeEligible, false)
    })

    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({ enabled: true, pausedProviders: { 'deepseek-oauth': false } }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
      callAdapter: async () => jsonBody({ error: { message: 'account_suspended' } }, 403),
    }, async ({ mgr, settingsBox }) => {
      await mgr.setEnabled(true)
      await mgr.handlePlatformRequest(reqBody('deepseek-v4'))
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'account_banned rejection still hard-pauses')
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'account_banned')
      eq(rec?.autoResumeEligible, false)
    })

    // Immediate recovery via an active healthy quota snapshot without waiting for nextCheckAt.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': false },
        providerAutoPause: {
          'deepseek-oauth': {
            reason: 'quota_unavailable',
            pausedAt: new Date(Q_NOW - 60_000).toISOString(),
            autoResumeEligible: true,
            nextCheckAt: new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(),
          },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
    }, async ({ mgr, settingsBox }) => {
      await mgr.fetchServerStatus(true)
      const syncIdx = qSyncBodies.length
      await mgr.handleQuotaSnapshotUpdated(qBalance('deepseek-oauth', 5))
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth'], undefined, 'active healthy snapshot clears quota_unavailable standby immediately')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false)
      ok(qSyncBodies.length > syncIdx, 'immediate quota_unavailable recovery re-syncs provider')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'deepseek-v4'), 'immediate recovery advertises models')
      const st = await mgr.getStatus()
      eq(st.providers.find((x) => x.providerId === 'deepseek-oauth')?.state, 'on')
    })

    // setEnabled(true): one healthy + one quota_unavailable succeeds, keeping the unavailable switch ON in standby.
    await withQManager({
      providers: ['kimi-oauth', 'deepseek-oauth'],
      settings: qSettings({ enabled: false, pausedProviders: {} }),
      quota: new Map([
        ['kimi-oauth', qUsed('kimi-oauth', 10, 100)],
        ['deepseek-oauth', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })],
      ]),
      autoResumeRetryDelayMs: UNAVAIL_RETRY_MS,
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      const syncIdx = qSyncBodies.length
      const st = await mgr.setEnabled(true)
      eq(st.enabled, true, 'master enable succeeds with one healthy provider')
      eq(settingsBox.current.enabled, true)
      eq(settingsBox.current.pausedProviders['kimi-oauth'], false, 'healthy provider enabled')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false, 'quota_unavailable provider stays switch ON')
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'quota_unavailable')
      eq(rec?.autoResumeEligible, true)
      eq(rec?.nextCheckAt, new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString())
      eq(rec?.autoResumeAt, undefined)
      ok(mgr.autoResumeTimer !== null, 'setEnabled arms autoResumeTimer for quota_unavailable standby')
      const p = st.providers.find((x) => x.providerId === 'deepseek-oauth')
      eq(p?.state, 'cooling_down')
      eq(p?.paused, false)
      eq(p?.autoPauseReason, 'quota_unavailable')
      ok(qSyncBodies.length > syncIdx, 'setEnabled syncs mixed availability')
      ok(qSyncBodies.at(-1).models.some((m) => m.modelId === 'kimi-k3.1-pro'), 'healthy provider model synced')
      ok(!qSyncBodies.at(-1).models.some((m) => m.modelId === 'deepseek-v4'), 'quota_unavailable standby model excluded from sync')
    })

    // setEnabled(true) when ALL candidates are quota_unavailable still rejects and restores original switch states.
    await withQManager({
      providers: ['kimi-oauth', 'deepseek-oauth'],
      settings: qSettings({ enabled: false, pausedProviders: { 'kimi-oauth': true, 'deepseek-oauth': false } }),
      quota: new Map([
        ['kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'unavailable' })],
        ['deepseek-oauth', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      let err
      try { await mgr.setEnabled(true) } catch (e) { err = e }
      ok(String(err?.message ?? err).includes('E_SHARING_NO_ELIGIBLE_QUOTA'), 'all quota_unavailable candidates reject with E_SHARING_NO_ELIGIBLE_QUOTA')
      eq(settingsBox.current.enabled, false, 'all quota_unavailable candidates keep master disabled')
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true, 'previously paused provider stays paused on failed enable')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false, 'previously unpaused provider is not flipped to paused')
    })

    await withQManager({
      providers: ['kimi-oauth', 'deepseek-oauth'],
      settings: qSettings({ enabled: false, pausedProviders: { 'kimi-oauth': true, 'deepseek-oauth': true } }),
      quota: new Map([
        ['kimi-oauth', qSnap('kimi-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'unavailable' })],
        ['deepseek-oauth', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })],
      ]),
    }, async ({ mgr, settingsBox }) => {
      let err
      try { await mgr.setEnabled(true) } catch (e) { err = e }
      ok(String(err?.message ?? err).includes('E_SHARING_NO_ELIGIBLE_QUOTA'), 'all-paused quota_unavailable candidates reject enable')
      eq(settingsBox.current.enabled, false)
      eq(settingsBox.current.pausedProviders['kimi-oauth'], true, 'all-paused failed enable restores paused state')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'all-paused failed enable restores second paused state')
    })

    // Manual toggle ON during quota_unavailable remains fail-closed with E_SHARING_QUOTA_UNAVAILABLE.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({ enabled: true, pausedProviders: { 'deepseek-oauth': true } }),
      quota: new Map([['deepseek-oauth', qSnap('deepseek-oauth', [{ id: 'w', name: 'W', used: 10, limit: 100 }], { status: 'error' })]]),
    }, async ({ mgr, settingsBox }) => {
      let err
      try { await mgr.setProviderPaused('deepseek-oauth', false) } catch (e) { err = e }
      ok(String(err?.message ?? err).includes('E_SHARING_QUOTA_UNAVAILABLE'), 'manual enable during quota_unavailable still rejects with E_SHARING_QUOTA_UNAVAILABLE')
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], true, 'manual quota_unavailable rejection keeps switch OFF')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.reason, 'quota_unavailable')
      eq(settingsBox.current.providerAutoPause?.['deepseek-oauth']?.autoResumeEligible, false)
    })

    // Restart persistence: quota_unavailable standby survives reconcileAndConnect and arms autoResumeTimer.
    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': false },
        providerAutoPause: {
          'deepseek-oauth': {
            reason: 'quota_unavailable',
            pausedAt: new Date(Q_NOW - 60_000).toISOString(),
            autoResumeEligible: true,
            nextCheckAt: new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(),
          },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
      autoResumeRetryDelayMs: UNAVAIL_RETRY_MS,
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      await mgr.reconcileAndConnect()
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'quota_unavailable', 'quota_unavailable standby survives restart')
      eq(rec?.nextCheckAt, new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(), 'valid future nextCheckAt preserved across restart')
      eq(rec?.autoResumeEligible, true)
      eq(rec?.autoResumeAt, undefined)
      eq(settingsBox.current.pausedProviders['deepseek-oauth'], false)
      ok(mgr.autoResumeTimer !== null, 'restart arms autoResumeTimer for quota_unavailable standby')
    })

    await withQManager({
      providers: ['deepseek-oauth'],
      settings: qSettings({
        enabled: true,
        pausedProviders: { 'deepseek-oauth': false },
        providerAutoPause: {
          'deepseek-oauth': {
            reason: 'quota_unavailable',
            pausedAt: new Date(Q_NOW - 60_000).toISOString(),
            autoResumeEligible: false,
          },
        },
      }),
      quota: new Map([['deepseek-oauth', qBalance('deepseek-oauth', 5)]]),
      autoResumeRetryDelayMs: UNAVAIL_RETRY_MS,
    }, async ({ mgr, settingsBox }) => {
      mgr.startAutoResumeScheduler()
      await mgr.reconcileAndConnect()
      const rec = settingsBox.current.providerAutoPause?.['deepseek-oauth']
      eq(rec?.reason, 'quota_unavailable')
      eq(rec?.autoResumeEligible, true, 'restart upgrades eligibility for quota_unavailable standby')
      eq(rec?.nextCheckAt, new Date(Q_NOW + UNAVAIL_RETRY_MS).toISOString(), 'missing nextCheckAt synthesized on restart')
      eq(rec?.autoResumeAt, undefined)
      ok(mgr.autoResumeTimer !== null)
    })
  } finally {
    for (const s of qSockets) { try { s.destroy() } catch {} }
    await new Promise((resolve) => qServer.close(resolve))
    rmSync(qTmp, { recursive: true, force: true })
  }
}

function autoMsgsOpen(msgs) {
  return msgs.some((m) => m.type === 'provider.hello')
}


// ── desktop sync 409 conflict / revocation handling (no infinite reconnect loop) ──
{
  const NODE_CRED_KEY = 'fatiaoai-sharing-node'
  const syncJsonRes = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  })

  class SyncFakeWs {
    static instances = []
    constructor(url, opts) {
      this.url = url
      this.opts = opts
      this.readyState = 0
      this.listeners = new Map()
      this.sent = []
      this.closed = false
      SyncFakeWs.instances.push(this)
    }
    addEventListener(type, fn) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    emit(type, ev) {
      for (const fn of this.listeners.get(type) ?? []) fn(ev)
    }
    send(raw) { this.sent.push(JSON.parse(raw)) }
    close() { this.closed = true; this.readyState = 3 }
    open() { this.readyState = 1; this.emit('open', {}) }
    serverClose() { this.readyState = 3; this.emit('close', { code: 1006 }) }
  }

  const makeSyncFixture = (cfg = {}) => {
    SyncFakeWs.instances = []
    const creds = new Map(cfg.creds ?? [])
    const syncCalls = []
    let settings = {
      enabled: cfg.enabled ?? true,
      deviceId: cfg.deviceId ?? 'sync-device-default',
      pausedProviders: {},
      maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
      providerLimits: {},
      ...(cfg.settings ?? {}),
    }
    const setSettings = (partial) => {
      const current = settings
      const next = {
        ...current,
        ...partial,
        pausedProviders: { ...(current.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) },
      }
      if (Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')) {
        next.providerAutoPause = { ...(partial.providerAutoPause ?? {}) }
      }
      settings = next
      return settings
    }
    const mgr = new SharingManager({
      dataRoot: tmpdir(),
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => {
          const next = await fn(creds.get(id))
          if (next) creds.set(id, next)
          return next
        },
        delete: async (id) => { creds.delete(id) },
      },
      origin: 'https://fatiaoai.example',
      getAccessToken: async () => ({ accessToken: 'access-sync-test', origin: 'https://fatiaoai.example' }),
      WebSocketCtor: SyncFakeWs,
      listProviders: async () => [],
      listAdapterModels: async () => [],
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => syncJsonRes({}, 404),
      fetchFn: async (url, init) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/sync')) {
          const body = JSON.parse(init?.body ?? '{}')
          syncCalls.push(body)
          if (cfg.onSync) return await cfg.onSync(body, syncCalls.length)
          return syncJsonRes({ nodePublicId: `fpn_desktop_${body.deviceId}`, secret: `fatiao_node_SYNC_${syncCalls.length}`, nodeId: 'node-sync' })
        }
        if (u.includes('/v2/provider/desktop/status')) {
          return syncJsonRes({ sharableModels: [] })
        }
        return syncJsonRes({})
      },
      getSettings: () => settings,
      setSettings,
      nowFn: () => Date.now(),
      backoffMs: [10, 10],
    })
    return { mgr, creds, syncCalls, getSettings: () => settings }
  }

  // 1. E_NODE_PUBLIC_ID_CONFLICT rotates deviceId once and succeeds on retry
  {
    let fixture
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'old-device-id',
      onSync: (body, idx) => {
        if (idx === 1) return syncJsonRes({ error: { code: 'E_NODE_PUBLIC_ID_CONFLICT', message: 'owned by another account' } }, 409)
        ok(!fixture.creds.has(NODE_CRED_KEY), 'stale node secret cleared before conflict retry')
        return syncJsonRes({ nodePublicId: `fpn_desktop_${body.deviceId}`, secret: 'fatiao_node_NEW_SECRET', nodeId: 'node-new' })
      },
    })
    fixture = h
    h.creds.set(NODE_CRED_KEY, { type: 'oauth', access: 'fatiao_node_OLD_SECRET', extra: { nodePublicId: 'fpn_desktop_old-device-id' } })
    const res = await h.mgr.sync({ enabled: true })
    eq(res.secret, 'fatiao_node_NEW_SECRET')
    eq(h.syncCalls.length, 2, 'conflict retries exactly once')
    eq(h.syncCalls[0].deviceId, 'old-device-id')
    ok(h.syncCalls[1].deviceId !== 'old-device-id', 'retry uses rotated deviceId')
    eq(h.getSettings().deviceId, h.syncCalls[1].deviceId, 'rotated deviceId persisted')
    ok(!Object.prototype.hasOwnProperty.call(h.syncCalls[1], '_conflictRetried'), '_conflictRetried stays local')
    const cred = h.creds.get(NODE_CRED_KEY)
    ok(cred && cred.access === 'fatiao_node_NEW_SECRET', 'node secret replaced with new secret')
    ok(!JSON.stringify(cred).includes('fatiao_node_OLD_SECRET'), 'old secret not retained')
    eq(h.mgr.lastError, undefined, 'lastError cleared after successful retry')
    await h.mgr.dispose()
  }

  // 2. Persistent E_NODE_PUBLIC_ID_CONFLICT stops reconnecting after one retry
  {
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'conflict-device-id',
      onSync: () => syncJsonRes({ error: { code: 'E_NODE_PUBLIC_ID_CONFLICT', message: 'still owned elsewhere' } }, 409),
    })
    await h.mgr.connect()
    eq(h.syncCalls.length, 2, 'initial sync + one conflict retry')
    eq(h.mgr.reconnectTimer, null, 'no reconnect timer scheduled on persistent conflict')
    ok(/E_NODE_PUBLIC_ID_CONFLICT/.test(h.mgr.lastError ?? ''), 'lastError records conflict code')
    ok(h.syncCalls[1].deviceId !== 'conflict-device-id', 'deviceId rotated once before final failure')
    await new Promise((r) => setTimeout(r, 60))
    eq(h.syncCalls.length, 2, 'no infinite retry loop after persistent conflict')
    eq(h.mgr.reconnectTimer, null)
    await h.mgr.dispose()
  }

  // 3a. E_NODE_REVOKED never rotates deviceId and clears stale node secret
  {
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'revoked-device-id',
      onSync: () => syncJsonRes({ error: { code: 'E_NODE_REVOKED', message: 'node revoked' } }, 409),
    })
    h.creds.set(NODE_CRED_KEY, { type: 'oauth', access: 'fatiao_node_REVOKED_STALE', extra: { nodePublicId: 'fpn_desktop_revoked-device-id' } })
    let err
    try { await h.mgr.sync({ enabled: true }) } catch (e) { err = e }
    ok(err instanceof DesktopSyncError, 'revoked sync throws DesktopSyncError')
    eq(err.status, 409)
    eq(err.code, 'E_NODE_REVOKED')
    eq(err.nonRetryable, true)
    eq(h.getSettings().deviceId, 'revoked-device-id', 'revoked node keeps deviceId')
    eq(h.syncCalls.length, 1, 'revoked node does not retry')
    ok(!h.creds.has(NODE_CRED_KEY), 'stale node secret deleted on revocation')
    eq(h.mgr.reconnectTimer, null)
    await h.mgr.dispose()
  }

  // 3b. E_NODE_REVOKED via connect stops reconnect loop (stays at 1 sync call)
  {
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'revoked-connect-device',
      onSync: () => syncJsonRes({ error: { code: 'E_NODE_REVOKED', message: 'node revoked on connect' } }, 409),
    })
    await h.mgr.connect()
    eq(h.syncCalls.length, 1, 'connect revoked sync sent once')
    eq(h.getSettings().deviceId, 'revoked-connect-device', 'connect revocation does not rotate deviceId')
    eq(h.mgr.reconnectTimer, null, 'connect revocation schedules no reconnect')
    ok(/E_NODE_REVOKED/.test(h.mgr.lastError ?? ''), 'connect lastError records revocation')
    await new Promise((r) => setTimeout(r, 60))
    eq(h.syncCalls.length, 1, 'connect revocation stays at 1 sync call after wait')
    eq(h.mgr.reconnectTimer, null)
    await h.mgr.dispose()
  }

  // 3c. WS close before open triggers rotateCredential sync; E_NODE_REVOKED halts reconnect
  {
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'revoked-close-device',
      creds: [[NODE_CRED_KEY, { type: 'oauth', access: 'fatiao_node_VALID', extra: { nodePublicId: 'fpn_desktop_revoked-close-device' } }]],
      onSync: () => syncJsonRes({ error: { code: 'E_NODE_REVOKED', message: 'node revoked on close' } }, 409),
    })
    await h.mgr.connect()
    eq(h.syncCalls.length, 0, 'existing node secret connects without sync')
    const ws = SyncFakeWs.instances[0]
    ok(ws, 'fake websocket constructed')
    ws.serverClose()
    await waitFor(() => h.syncCalls.length === 1)
    eq(h.syncCalls[0].rotateCredential, true, 'close before open triggers rotateCredential sync')
    eq(h.getSettings().deviceId, 'revoked-close-device', 'close-before-open revocation does not rotate deviceId')
    ok(!h.creds.has(NODE_CRED_KEY), 'close-before-open revocation deletes stale node secret')
    eq(h.mgr.reconnectTimer, null, 'close-before-open revocation cancels reconnect')
    ok(/E_NODE_REVOKED/.test(h.mgr.lastError ?? ''), 'close-before-open lastError records revocation')
    await new Promise((r) => setTimeout(r, 60))
    eq(h.syncCalls.length, 1, 'close-before-open revocation does not retry')
    eq(h.mgr.reconnectTimer, null)
    await h.mgr.dispose()
  }

  // 4. E_NODE_PUBLIC_ID_CONFLICT with enabled: false does not rotate or retry
  {
    const h = makeSyncFixture({
      enabled: false,
      deviceId: 'disabled-device-id',
      onSync: () => syncJsonRes({ error: { code: 'E_NODE_PUBLIC_ID_CONFLICT', message: 'conflict on disable' } }, 409),
    })
    h.creds.set(NODE_CRED_KEY, { type: 'oauth', access: 'fatiao_node_DISABLED_STALE' })
    let err
    try { await h.mgr.sync({ enabled: false }) } catch (e) { err = e }
    ok(err instanceof DesktopSyncError, 'disabled conflict throws DesktopSyncError')
    eq(err.status, 409)
    eq(err.code, 'E_NODE_PUBLIC_ID_CONFLICT')
    eq(err.nonRetryable, true)
    eq(h.getSettings().deviceId, 'disabled-device-id', 'disabled conflict does not rotate deviceId')
    eq(h.syncCalls.length, 1, 'disabled conflict sends only one sync request')
    ok(!h.creds.has(NODE_CRED_KEY), 'disabled conflict clears stale node secret')
    eq(h.mgr.reconnectTimer, null)
    await h.mgr.dispose()
  }

  // 5. deleteNodeSecretForLogout clears deviceId after draining with the old deviceId
  {
    const h = makeSyncFixture({
      enabled: true,
      deviceId: 'logout-device-id',
      creds: [[NODE_CRED_KEY, { type: 'oauth', access: 'fatiao_node_LOGOUT_OLD', extra: { nodePublicId: 'fpn_desktop_logout-device-id' } }]],
      onSync: (body) => syncJsonRes({ nodePublicId: `fpn_desktop_${body.deviceId}`, secret: 'fatiao_node_LOGOUT_SYNC', nodeId: 'node-logout' }),
    })
    await h.mgr.deleteNodeSecretForLogout()
    const drainSync = h.syncCalls.find((b) => b.enabled === false)
    ok(drainSync, 'logout syncs enabled:false during drain')
    eq(drainSync.deviceId, 'logout-device-id', 'drain sync uses outgoing deviceId before clearing it')
    eq(h.getSettings().enabled, false, 'logout disables sharing')
    eq(h.getSettings().deviceId, undefined, 'logout clears deviceId for next account')
    ok(!h.creds.has(NODE_CRED_KEY), 'logout deletes node secret')
    await h.mgr.dispose()
  }
}


// ── per-model sharing selection: blacklist semantics, routing, DTO flags, auto-pause/restore ──
{
  const SEL_NOW = Date.parse('2026-07-01T00:00:00.000Z')
  const selJson = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  })
  class SilentSelectionWs {
    constructor() { this.readyState = 0; this.listeners = new Map() }
    addEventListener(type, fn) { this.listeners.set(type, fn) }
    send() {}
    close() { this.readyState = 3 }
  }
  const SEL_CATALOG = [
    { id: 'model-a', displayName: 'Model A' },
    { id: 'model-b', display_name: 'Model B' },
    { id: 'model-c', name: 'Model C' },
  ]

  function makeSelectionFixture(cfg = {}) {
    const creds = new Map([
      ['fatiaoai-sharing-node', { type: 'oauth', access: 'fatiao_node_SELECTION', extra: { nodePublicId: 'fpn_desktop_sel' } }],
    ])
    let now = cfg.now ?? SEL_NOW
    let settings = {
      enabled: cfg.enabled ?? true,
      deviceId: 'sel-device',
      pausedProviders: { ...(cfg.pausedProviders ?? {}) },
      excludedModels: { ...(cfg.excludedModels ?? {}) },
      providerAutoPause: { ...(cfg.providerAutoPause ?? {}) },
      maxConcurrencyPerProvider: 3,
      providerLimits: {},
      ...(cfg.chatgptDowngrade ? { chatgptDowngrade: { ...cfg.chatgptDowngrade } } : {}),
    }
    const providers = cfg.providers ?? [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
      { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, defaultApi: 'openai-completions' },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
    ]
    const adapterModels = cfg.adapterModels ?? {
      'deepseek-oauth': [{ id: 'model-b', api: 'anthropic-messages' }, { id: 'model-a', api: 'anthropic-messages' }],
      'google-antigravity-acp': [{ id: 'model-a', api: 'openai-completions' }],
      'chatgpt-api': [{ id: 'model-c', api: 'openai-responses' }],
    }
    const catalog = cfg.catalog ?? SEL_CATALOG
    const syncBodies = []
    const setSettings = (partial) => {
      const current = settings
      const next = { ...current, ...partial }
      next.pausedProviders = Object.prototype.hasOwnProperty.call(partial, 'pausedProviders')
        ? { ...(current.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) }
        : { ...(current.pausedProviders ?? {}) }
      next.providerAutoPause = Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')
        ? { ...(partial.providerAutoPause ?? {}) }
        : { ...(current.providerAutoPause ?? {}) }
      next.excludedModels = partial.excludedModels !== undefined
        ? { ...(partial.excludedModels ?? {}) }
        : { ...(current.excludedModels ?? {}) }
      settings = next
      return settings
    }
    const mgr = new SharingManager({
      dataRoot: tmpdir(),
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
        delete: async (id) => { creds.delete(id) },
      },
      origin: 'https://fatiaoai.example',
      WebSocketCtor: SilentSelectionWs,
      getAccessToken: async () => ({ accessToken: 'sel-access', origin: 'https://fatiaoai.example' }),
      listProviders: async () => providers,
      listAdapterModels: async (id) => adapterModels[id] ?? [],
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => selJson({}),
      fetchFn: async (url, init) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          return selJson({ sharableModels: catalog, payouts: [], transfers: [], giftCards: [] })
        }
        if (u.includes('/v2/provider/desktop/sync')) {
          const body = JSON.parse(init?.body ?? '{}')
          syncBodies.push(body)
          return selJson({
            nodePublicId: `fpn_desktop_${body.deviceId}`,
            secret: 'fatiao_node_SELECTION',
            nodeId: 'sel-node',
          })
        }
        if (u.includes('/api/bsc/payouts')) return selJson({ payouts: [] })
        if (u.includes('/v2/provider/gift-cards')) return selJson({ giftCards: [] })
        return selJson({})
      },
      getSettings: () => settings,
      setSettings,
      nowFn: () => now,
      backoffMs: [100000, 100000],
      ...(cfg.getQuotaSnapshot ? { getQuotaSnapshot: cfg.getQuotaSnapshot } : {}),
    })
    return {
      mgr,
      syncBodies,
      getSettings: () => settings,
      setNow: (v) => { now = v },
      box: { get current() { return settings } },
    }
  }

  async function withSelectionFixture(cfg, fn) {
    const fx = makeSelectionFixture(cfg)
    try {
      return await fn(fx)
    } finally {
      await fx.mgr.dispose().catch(() => {})
    }
  }

  // 1) Blacklist defaults, multi-provider independence, DTO flags, routing, cooling rules, auto-pause/restore.
  await withSelectionFixture({}, async ({ mgr, syncBodies, getSettings }) => {
    await mgr.fetchServerStatus(true)
    const initial = await mgr.getStatus()
    const deep0 = initial.providers.find((p) => p.providerId === 'deepseek-oauth')
    deep(deep0.availableModels.map((m) => m.id), ['model-a', 'model-b'], 'availableModels sorted deterministically')
    eq(deep0.availableModels.find((m) => m.id === 'model-a')?.displayName, 'Model A')
    eq(deep0.availableModels.find((m) => m.id === 'model-b')?.displayName, 'Model B')
    eq(initial.providers.find((p) => p.providerId === 'chatgpt-api')?.availableModels?.[0]?.displayName, 'Model C')
    deep(deep0.excludedModels, [], 'excludedModels defaults to empty list')
    ok(deep0.matchedModels.includes('model-a') && deep0.matchedModels.includes('model-b'), 'blacklist semantics share all models by default')

    let picked = mgr.pickMapping('openai', 'model-a', getSettings(), SEL_NOW)
    eq(picked.mapping?.adapterId, 'deepseek-oauth', 'direct provider preferred before exclusion')

    const syncBefore = syncBodies.length
    const stEx = await mgr.setProviderExcludedModels('deepseek-oauth', [' model-a ', 'MODEL-A', '', 'bad\u0001id', 'y'.repeat(201)])
    ok(syncBodies.length > syncBefore, 'exclusion mutation syncs immediately when enabled')
    deep(getSettings().excludedModels['deepseek-oauth'], ['model-a'], 'excludedModels trimmed, sanitized, deduped canonically')
    const deepEx = stEx.providers.find((p) => p.providerId === 'deepseek-oauth')
    deep(deepEx.matchedModels, ['model-b'], 'excluded model hidden; newly discovered sibling remains shared')
    deep(deepEx.availableModels.map((m) => m.id), ['model-a', 'model-b'], 'availableModels sorted after exclusion')
    eq(deepEx.availableModels.find((m) => m.id === 'model-a')?.enabled, false, 'availableModels enabled=false for excluded model')
    eq(deepEx.availableModels.find((m) => m.id === 'model-b')?.enabled, true, 'availableModels enabled=true for shared model')
    deep(deepEx.excludedModels, ['model-a'])
    deep(stEx.providers.find((p) => p.providerId === 'google-antigravity-acp').matchedModels, ['model-a'], 'other provider unaffected by provider-scoped exclusion')
    ok(syncBodies.at(-1).models.some((m) => m.modelId === 'model-b'), 'newly discovered sharable model kept in sync')

    const directSync = mgr.buildSyncModels({
      ...getSettings(),
      pausedProviders: { ...(getSettings().pausedProviders ?? {}), 'google-antigravity-acp': true },
    })
    ok(!directSync.some((m) => m.modelId === 'model-a'), 'buildSyncModels skips excluded mapping')
    ok(directSync.some((m) => m.modelId === 'model-b'), 'buildSyncModels retains non-excluded mapping')
    const vendorsBefore = mgr.vendorsPayload()
    ok(vendorsBefore[0].modelFamilies.includes('model-a'), 'vendorsPayload keeps model still shared by another provider')

    picked = mgr.pickMapping('openai', 'model-a', getSettings(), SEL_NOW)
    eq(picked.mapping?.adapterId, 'google-antigravity-acp', 'pickMapping falls back to provider B sharing same model')

    await mgr.setProviderExcludedModels('google-antigravity-acp', ['model-a'])
    const vendors = mgr.vendorsPayload()
    ok(!vendors[0].modelFamilies.includes('model-a'), 'vendorsPayload omits models excluded everywhere')
    picked = mgr.pickMapping('openai', 'model-a', getSettings(), SEL_NOW)
    eq(picked.busy, false, 'pickMapping returns busy:false when no provider serves the model')
    eq(picked.mapping, undefined)

    // Excluded-only cooling must not mark provider cooling; shared-model cooling must.
    mgr.providerPoolCooldowns.set('deepseek-oauth', [{ until: SEL_NOW + 60_000, reason: 'quota_threshold', models: ['model-a'] }])
    eq(mgr.isProviderFullyCoolingDown('deepseek-oauth', SEL_NOW, getSettings()), false, 'excluded cooling model does not cool provider')
    mgr.providerPoolCooldowns.set('deepseek-oauth', [{ until: SEL_NOW + 60_000, reason: 'quota_threshold', models: ['model-b'] }])
    eq(mgr.isProviderFullyCoolingDown('deepseek-oauth', SEL_NOW, getSettings()), true, 'shared model cooling cools provider even when excluded model is not cooling')
    const stCool = await mgr.getStatus()
    const deepCool = stCool.providers.find((p) => p.providerId === 'deepseek-oauth')
    eq(deepCool.state, 'cooling_down')
    deep(deepCool.matchedModels, [], 'matchedModels excludes cooling-down shared model')
    deep(deepCool.availableModels.map((m) => m.id), ['model-a', 'model-b'], 'availableModels still populated while cooling down')
    eq(deepCool.availableModels.find((m) => m.id === 'model-a')?.coolingDown, undefined, 'non-cooling excluded model omits coolingDown')
    eq(deepCool.availableModels.find((m) => m.id === 'model-b')?.coolingDown, true, 'cooling shared model sets coolingDown')
    mgr.providerPoolCooldowns.delete('deepseek-oauth')

    // Auto-pause when excluding the provider's last remaining mapped model.
    getSettings().providerAutoPause['chatgpt-api'] = {
      reason: 'quota_exhausted',
      pausedAt: new Date(SEL_NOW).toISOString(),
      autoResumeEligible: true,
    }
    mgr.providerCooldowns.set('chatgpt-api', { until: SEL_NOW + 60_000, reason: 'rate_limited' })
    mgr.providerPoolCooldowns.set('chatgpt-api', [{ until: SEL_NOW + 60_000, reason: 'quota_threshold' }])
    mgr.autoPauseReasons.set('chatgpt-api', 'quota_exhausted')
    const syncBeforePause = syncBodies.length
    const stPaused = await mgr.setProviderExcludedModels('chatgpt-api', ['model-c'])
    eq(getSettings().pausedProviders['chatgpt-api'], true, 'excluding all mapped models auto-pauses provider')
    eq(getSettings().providerAutoPause?.['chatgpt-api'], undefined, 'auto-pause clears persisted auto-pause state')
    ok(!mgr.providerCooldowns.has('chatgpt-api') && !mgr.providerPoolCooldowns.has('chatgpt-api') && !mgr.autoPauseReasons.has('chatgpt-api'), 'auto-pause clears runtime cooldown/breaker state')
    ok(syncBodies.length > syncBeforePause, 'auto-pause mutation syncs immediately')
    ok(!syncBodies.at(-1).models.some((m) => m.modelId === 'model-c'), 'auto-paused provider models omitted from sync')
    const chatPaused = stPaused.providers.find((p) => p.providerId === 'chatgpt-api')
    eq(chatPaused.paused, true)
    eq(chatPaused.state, 'paused')
    deep(chatPaused.availableModels.map((m) => m.id), ['model-c'], 'availableModels populated while paused')
    eq(chatPaused.availableModels[0].enabled, false)
    deep(chatPaused.excludedModels, ['model-c'])
    deep(chatPaused.matchedModels, [])

    // Auto-restore on normal re-enable; partial exclusions stay intact.
    const stRestored = await mgr.setProviderPaused('chatgpt-api', false)
    eq(getSettings().pausedProviders['chatgpt-api'], false)
    eq(getSettings().excludedModels?.['chatgpt-api'], undefined, 'normal re-enable clears all-excluded provider selection')
    ok(syncBodies.at(-1).models.some((m) => m.modelId === 'model-c'), 'restored provider model synced')
    deep(stRestored.providers.find((p) => p.providerId === 'chatgpt-api').matchedModels, ['model-c'])

    await mgr.setProviderPaused('deepseek-oauth', true)
    const stPartial = await mgr.setProviderPaused('deepseek-oauth', false)
    deep(getSettings().excludedModels?.['deepseek-oauth'], ['model-a'], 'partial exclusions are NOT cleared on re-enable')
    deep(stPartial.providers.find((p) => p.providerId === 'deepseek-oauth').matchedModels, ['model-b'])
    eq(stPartial.providers.find((p) => p.providerId === 'deepseek-oauth').availableModels.find((m) => m.id === 'model-a')?.enabled, false)

    let rejected = 0
    try { await mgr.setProviderExcludedModels('fatiaoai-oauth', ['model-a']) } catch { rejected += 1 }
    try { await mgr.setProviderExcludedModels('nope-provider', ['model-a']) } catch { rejected += 1 }
    eq(rejected, 2, 'fatiaoai-oauth and unknown provider ids rejected')
  })

  // 2) Auto-restore via chatgptDowngraded unpause path (prebuilt mappings clear before setSettings).
  await withSelectionFixture({
    enabled: true,
    pausedProviders: { 'chatgpt-api': true },
    excludedModels: { 'chatgpt-api': ['model-c'] },
    chatgptDowngrade: { downgraded: true, source: 'passive', detectedAt: new Date(SEL_NOW).toISOString() },
    providers: [{ providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' }],
    adapterModels: { 'chatgpt-api': [{ id: 'model-c', api: 'openai-responses' }] },
    catalog: [{ id: 'model-c', displayName: 'Model C' }],
  }, async ({ mgr, getSettings }) => {
    await mgr.fetchServerStatus(true)
    const st = await mgr.setProviderPaused('chatgpt-api', false)
    eq(getSettings().pausedProviders['chatgpt-api'], false)
    eq(getSettings().excludedModels?.['chatgpt-api'], undefined, 'downgraded re-enable clears all-excluded selection')
    const row = st.providers.find((p) => p.providerId === 'chatgpt-api')
    eq(row?.state, 'downgraded')
    deep(row?.availableModels.map((m) => m.id), ['model-c'], 'availableModels populated while downgraded')
    eq(row?.availableModels?.[0]?.enabled, true)
  })

  // 3) Auto-restore via quota_exhausted standby path on cold-start mappings (clears after rebuildMappings).
  await withSelectionFixture({
    enabled: true,
    pausedProviders: { 'kimi-oauth': true },
    excludedModels: { 'kimi-oauth': ['model-c'] },
    providers: [{ providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, defaultApi: 'openai-completions' }],
    adapterModels: { 'kimi-oauth': [{ id: 'model-c', api: 'openai-completions' }] },
    catalog: [{ id: 'model-c', displayName: 'Model C' }],
    getQuotaSnapshot: (providerId) => providerId !== 'kimi-oauth' ? undefined : {
      providerId,
      status: 'ok',
      source: 'active',
      windows: [{ id: 'w', name: 'Weekly', used: 99, limit: 100, resetsAt: new Date(SEL_NOW + 60 * 60 * 1000).toISOString() }],
    },
  }, async ({ mgr, getSettings, syncBodies }) => {
    const st = await mgr.setProviderPaused('kimi-oauth', false)
    eq(getSettings().pausedProviders['kimi-oauth'], false)
    eq(getSettings().excludedModels?.['kimi-oauth'], undefined, 'quota standby re-enable clears all-excluded selection after cold rebuild')
    eq(getSettings().providerAutoPause?.['kimi-oauth']?.reason, 'quota_exhausted')
    const row = st.providers.find((p) => p.providerId === 'kimi-oauth')
    eq(row?.state, 'cooling_down')
    eq(row?.availableModels?.[0]?.id, 'model-c')
    eq(row?.availableModels?.[0]?.enabled, true)
    ok(Array.isArray(syncBodies) && syncBodies.length > 0)
  })

  // 4) Auto-restore via setEnabled(true) allPausedBranch when quota is NOT wired.
  await withSelectionFixture({
    enabled: false,
    pausedProviders: { 'deepseek-oauth': true, 'chatgpt-api': true },
    excludedModels: { 'deepseek-oauth': ['model-a'], 'chatgpt-api': ['model-c'] },
    providers: [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
    ],
    adapterModels: {
      'deepseek-oauth': [{ id: 'model-a', api: 'anthropic-messages' }, { id: 'model-b', api: 'anthropic-messages' }],
      'chatgpt-api': [{ id: 'model-c', api: 'openai-responses' }],
    },
  }, async ({ mgr, getSettings, syncBodies }) => {
    await mgr.fetchServerStatus(true)
    const st = await mgr.setEnabled(true)
    eq(st.enabled, true)
    eq(getSettings().pausedProviders['deepseek-oauth'], false)
    eq(getSettings().pausedProviders['chatgpt-api'], false)
    eq(getSettings().excludedModels?.['chatgpt-api'], undefined, 'setEnabled all-paused restores fully excluded provider')
    deep(getSettings().excludedModels?.['deepseek-oauth'], ['model-a'], 'setEnabled all-paused preserves partial exclusions')
    const synced = syncBodies.at(-1)
    ok(synced.models.some((m) => m.modelId === 'model-c'), 'restored fully-excluded provider synced')
    ok(synced.models.some((m) => m.modelId === 'model-b'), 'partial provider remaining model synced')
    ok(!synced.models.some((m) => m.modelId === 'model-a'), 'partial provider excluded model not synced')
  })

  // 5) Auto-restore via setEnabled(true) allPausedBranch when quota IS wired.
  await withSelectionFixture({
    enabled: false,
    pausedProviders: { 'kimi-oauth': true, 'deepseek-oauth': true },
    excludedModels: { 'kimi-oauth': ['model-c'], 'deepseek-oauth': ['model-a'] },
    providers: [
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, defaultApi: 'openai-completions' },
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
    ],
    adapterModels: {
      'kimi-oauth': [{ id: 'model-c', api: 'openai-completions' }],
      'deepseek-oauth': [{ id: 'model-a', api: 'anthropic-messages' }, { id: 'model-b', api: 'anthropic-messages' }],
    },
    getQuotaSnapshot: (providerId) => ({
      providerId,
      status: 'ok',
      source: 'active',
      windows: [{ id: 'w', name: 'Window', used: 10, limit: 100 }],
    }),
  }, async ({ mgr, getSettings, syncBodies }) => {
    await mgr.fetchServerStatus(true)
    const st = await mgr.setEnabled(true)
    eq(st.enabled, true)
    eq(getSettings().pausedProviders['kimi-oauth'], false)
    eq(getSettings().pausedProviders['deepseek-oauth'], false)
    eq(getSettings().excludedModels?.['kimi-oauth'], undefined, 'quota-wired setEnabled all-paused restores fully excluded provider')
    deep(getSettings().excludedModels?.['deepseek-oauth'], ['model-a'], 'quota-wired setEnabled preserves partial exclusions')
    const synced = syncBodies.at(-1)
    ok(synced.models.some((m) => m.modelId === 'model-c'), 'quota-wired restored fully-excluded provider synced')
    ok(synced.models.some((m) => m.modelId === 'model-b'), 'quota-wired partial provider remaining model synced')
    ok(!synced.models.some((m) => m.modelId === 'model-a'), 'quota-wired partial provider excluded model not synced')
  })
}


// ── remote sharing config sync + sanitized local inventory (issue #162) ──
{
  const RC_NOW = Date.parse('2026-08-01T00:00:00.000Z')
  const rcJson = (obj, status = 200) => new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json' },
  })
  const RC_CATALOG = [
    { id: 'ds-model', displayName: 'DeepSeek Model' },
    { id: 'gpt-a', displayName: 'GPT A' },
    { id: 'gpt-b', displayName: 'GPT B' },
    { id: 'ag-model', displayName: 'AG Model' },
    { id: 'kimi-model', displayName: 'Kimi Model' },
    { id: 'minimax-model', displayName: 'MiniMax Model' },
    { id: 'grok-model', displayName: 'Grok Model' },
    { id: 'omp-model', displayName: 'OMP Model' },
  ]
  const RC_PROVIDERS = [
    { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, accountLabel: 'alice@example.com', defaultApi: 'anthropic-messages' },
    { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, accountLabel: 'sk-SECRET_ABC', defaultApi: 'openai-responses' },
    { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, accountLabel: 'gho_SECRETGH', defaultApi: 'openai-completions' },
  ]
  const RC_MODELS = {
    'deepseek-oauth': [{ id: 'ds-model', api: 'anthropic-messages' }],
    'chatgpt-api': [{ id: 'gpt-a', api: 'openai-responses' }, { id: 'gpt-b', api: 'openai-responses' }],
    'google-antigravity-acp': [{ id: 'ag-model', api: 'openai-completions' }],
  }

  function makeRemoteFixture(cfg = {}) {
    const creds = new Map([
      ['fatiaoai-sharing-node', { type: 'oauth', access: 'fatiao_node_RC_SECRET', extra: { nodePublicId: 'fpn_desktop_rc-device' } }],
    ])
    let settings = {
      configVersion: cfg.configVersion ?? 0,
      enabled: cfg.enabled ?? true,
      deviceId: 'rc-device',
      pausedProviders: { ...(cfg.pausedProviders ?? {}) },
      excludedModels: { ...(cfg.excludedModels ?? {}) },
      providerAutoPause: { ...(cfg.providerAutoPause ?? {}) },
      maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
      providerLimits: { ...(cfg.providerLimits ?? {}) },
      ...(cfg.chatgptDowngrade ? { chatgptDowngrade: { ...cfg.chatgptDowngrade } } : {}),
    }
    const providers = cfg.providers ?? RC_PROVIDERS
    const adapterModels = cfg.adapterModels ?? RC_MODELS
    const catalog = cfg.catalog ?? RC_CATALOG
    const syncBodies = []
    const emitted = []
    let now = cfg.now ?? RC_NOW
    let syncResponse = cfg.syncResponse ?? ((body) => ({
      nodePublicId: `fpn_desktop_${body.deviceId}`,
      secret: 'fatiao_node_RC_SECRET',
      nodeId: 'rc-node',
    }))
    let statusResponse = cfg.statusResponse ?? { sharableModels: catalog, payouts: [], transfers: [], giftCards: [] }
    let statusCalls = 0
    class RCWs {
      static instances = []
      constructor() {
        this.readyState = 1
        RCWs.instances.push(this)
      }
      addEventListener() {}
      send() {}
      close() { this.readyState = 3 }
    }
    const setSettings = (partial) => {
      const current = settings
      const next = { ...current, ...partial }
      next.pausedProviders = Object.prototype.hasOwnProperty.call(partial, 'pausedProviders')
        ? { ...(current.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) }
        : { ...(current.pausedProviders ?? {}) }
      next.providerAutoPause = Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')
        ? { ...(partial.providerAutoPause ?? {}) }
        : { ...(current.providerAutoPause ?? {}) }
      next.excludedModels = partial.excludedModels !== undefined
        ? { ...(partial.excludedModels ?? {}) }
        : { ...(current.excludedModels ?? {}) }
      settings = next
      return settings
    }
    const mgr = new SharingManager({
      dataRoot: tmpdir(),
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
        delete: async (id) => { creds.delete(id) },
      },
      origin: 'https://fatiaoai.example',
      WebSocketCtor: RCWs,
      getAccessToken: async () => ({ accessToken: 'rc-access', origin: 'https://fatiaoai.example' }),
      listProviders: async () => providers,
      listAdapterModels: async (id) => adapterModels[id] ?? [],
      getCredential: async () => ({ access: 'oauth-provider-secret' }),
      callAdapter: async () => rcJson({}),
      fetchFn: async (url, init) => {
        const u = String(url)
        if (u.includes('/v2/provider/desktop/status')) {
          statusCalls += 1
          const payload = typeof statusResponse === 'function' ? statusResponse() : statusResponse
          return rcJson(payload)
        }
        if (u.includes('/v2/provider/desktop/sync')) {
          const body = JSON.parse(init?.body ?? '{}')
          syncBodies.push(body)
          const payload = await (typeof syncResponse === 'function' ? syncResponse(body) : syncResponse)
          return rcJson(payload)
        }
        if (u.includes('/api/bsc/payouts')) return rcJson({ payouts: [] })
        if (u.includes('/v2/provider/gift-cards')) return rcJson({ giftCards: [] })
        return rcJson({})
      },
      getSettings: () => settings,
      setSettings,
      emitEvent: (payload) => emitted.push(payload),
      nowFn: () => now,
      backoffMs: [100000, 100000],
      ...(cfg.getQuotaSnapshot ? { getQuotaSnapshot: cfg.getQuotaSnapshot } : {}),
      ...(cfg.refreshProviderQuota ? { refreshProviderQuota: cfg.refreshProviderQuota } : {}),
    })
    return {
      mgr,
      syncBodies,
      emitted,
      creds,
      getSettings: () => settings,
      setNow: (v) => { now = v },
      setSyncResponse: (v) => { syncResponse = v },
      setStatusResponse: (v) => { statusResponse = v },
      get statusCalls() { return statusCalls },
      RCWs,
    }
  }
  async function withRemoteFixture(cfg, fn) {
    const fx = makeRemoteFixture(cfg)
    try {
      return await fn(fx)
    } finally {
      await fx.mgr.dispose().catch(() => {})
    }
  }

  // (a) Online platform.config toggles: master off/on, provider pause/unpause,
  // per-model exclude/include, version bumps, capability re-sync, UI status emit.
  await withRemoteFixture({ configVersion: 5, enabled: true }, async ({ mgr, syncBodies, emitted, getSettings }) => {
    await mgr.fetchServerStatus(true)
    const emitBase = emitted.length
    const syncBase = syncBodies.length
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      config_version: 6,
      desired_config: { enabled: false, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    }))
    eq(getSettings().configVersion, 6, 'platform.config advances configVersion')
    eq(getSettings().enabled, false, 'platform.config master off persists')
    ok(syncBodies.length > syncBase, 'platform.config master off resyncs capabilities')
    const offSync = syncBodies.at(-1)
    eq(offSync.enabled, false)
    eq(offSync.appliedConfigVersion, 6)
    eq(offSync.localConfig.enabled, false)
    eq(offSync.inventory.appliedConfigVersion, 6)
    eq(offSync.inventory.localEnabled, false)
    deep(offSync.models, [], 'master off advertises no models')
    ok(emitted.length > emitBase, 'platform.config emits UI status update')
    eq(emitted.at(-1).type, 'fatiaoai_sharing_changed')
    eq(emitted.at(-1).status.enabled, false)

    const syncBefore7 = syncBodies.length
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      configVersion: 7,
      desiredConfig: {
        enabled: true,
        pausedProviders: { 'deepseek-oauth': true },
        excludedModels: { 'chatgpt-api': ['gpt-a'] },
        providerLimits: { 'deepseek-oauth': { maxConcurrency: 9999, maxRpm: 99999 } },
      },
    }))
    eq(getSettings().configVersion, 7)
    eq(getSettings().enabled, true)
    eq(getSettings().pausedProviders['deepseek-oauth'], true, 'remote provider pause applied')
    deep(getSettings().excludedModels['chatgpt-api'], ['gpt-a'], 'remote per-model exclusion applied')
    eq(getSettings().providerLimits['deepseek-oauth'].maxConcurrency, DEEPSEEK_MAX_PROVIDER_CONCURRENCY, 'remote concurrency clamped')
    eq(getSettings().providerLimits['deepseek-oauth'].maxRpm, DEEPSEEK_MAX_PROVIDER_RPM, 'remote rpm clamped')
    ok(syncBodies.length > syncBefore7, 'platform.config provider/model changes resync')
    const sync7 = syncBodies.at(-1)
    eq(sync7.enabled, true)
    eq(sync7.appliedConfigVersion, 7)
    ok(!sync7.models.some((m) => m.modelId === 'ds-model'), 'paused provider models omitted from sync')
    ok(!sync7.models.some((m) => m.modelId === 'gpt-a'), 'excluded model omitted from capability sync')
    ok(sync7.models.some((m) => m.modelId === 'gpt-b'), 'non-excluded sibling model remains shared')
    ok(sync7.models.some((m) => m.modelId === 'ag-model'), 'unaffected provider model remains shared')
    eq(emitted.at(-1).status.providers.find((p) => p.providerId === 'deepseek-oauth')?.state, 'paused')

    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      config_version: 8,
      desired_config: { enabled: true, pausedProviders: { 'deepseek-oauth': false }, excludedModels: {}, providerLimits: {} },
    }))
    eq(getSettings().configVersion, 8)
    eq(getSettings().pausedProviders['deepseek-oauth'], false, 'remote provider unpause replaces prior pause')
    eq(getSettings().excludedModels['chatgpt-api'], undefined, 'remote exclude clear re-includes model')
    const sync8 = syncBodies.at(-1)
    ok(sync8.models.some((m) => m.modelId === 'ds-model'), 'unpaused provider model synced again')
    ok(sync8.models.some((m) => m.modelId === 'gpt-a'), 're-included model synced again')

    const beforeLocal = getSettings().configVersion
    await mgr.setProviderLimits('google-antigravity-acp', { maxConcurrency: 6, maxRpm: 31 })
    eq(getSettings().configVersion, beforeLocal + 1, 'local limit edit increments configVersion')
    eq(syncBodies.at(-1).appliedConfigVersion, beforeLocal + 1)
    eq(syncBodies.at(-1).localConfigVersion, beforeLocal + 1)
    eq(syncBodies.at(-1).localConfig.providerLimits['google-antigravity-acp'].maxConcurrency, 6)
  })

  // (b) Offline reconnect convergence via platform.welcome, sync response, and status refresh.
  await withRemoteFixture({ configVersion: 2, enabled: false }, async ({ mgr, syncBodies, getSettings }) => {
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.welcome',
      heartbeat_interval_ms: 60000,
      config_version: 3,
      desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    }))
    eq(getSettings().configVersion, 3, 'platform.welcome applies newer desired config')
    eq(getSettings().enabled, true)
    ok(syncBodies.some((b) => b.enabled === true && b.appliedConfigVersion === 3), 'welcome reconciliation resyncs with applied version')
  })
  await withRemoteFixture({ configVersion: 3, enabled: true }, async ({ mgr, syncBodies, setSyncResponse, getSettings }) => {
    setSyncResponse({
      nodePublicId: 'fpn_desktop_rc-device',
      secret: 'fatiao_node_RC_SECRET',
      nodeId: 'rc-node',
      configVersion: 4,
      desiredConfig: { enabled: false, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    })
    const before = syncBodies.length
    await mgr.sync()
    eq(getSettings().configVersion, 4, 'sync response applies newer desired config')
    eq(getSettings().enabled, false)
    const offSync = syncBodies.slice(before).find((b) => b.enabled === false)
    ok(offSync, 'sync-triggered disable reports enabled=false')
    eq(offSync.appliedConfigVersion, 4)
    eq(offSync.inventory.localEnabled, false)
    ok(syncBodies.length <= before + 3, 'sync response reconciliation does not recurse')
  })
  await withRemoteFixture({ configVersion: 4, enabled: false }, async ({ mgr, syncBodies, setStatusResponse, getSettings }) => {
    setStatusResponse({
      sharableModels: RC_CATALOG,
      node: {
        configVersion: 5,
        desiredConfig: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      },
      payouts: [],
      transfers: [],
      giftCards: [],
    })
    await mgr.fetchServerStatus(true)
    eq(getSettings().configVersion, 5, 'GET status node.desiredConfig applies newer config')
    eq(getSettings().enabled, true)
    ok(syncBodies.some((b) => b.enabled === true && b.appliedConfigVersion === 5))
  })

  // (c) Stale remote versions are ignored; local edits are never overwritten; concurrent updates serialize.
  await withRemoteFixture({ configVersion: 10, enabled: true, pausedProviders: { 'deepseek-oauth': true } }, async ({ mgr, syncBodies, emitted, getSettings }) => {
    await mgr.fetchServerStatus(true)
    const syncCount = syncBodies.length
    const emitCount = emitted.length
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      config_version: 10,
      desired_config: { enabled: false, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    }))
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      config_version: 9,
      desired_config: { enabled: false, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    }))
    eq(getSettings().configVersion, 10)
    eq(getSettings().enabled, true, 'stale platform.config ignored')
    eq(getSettings().pausedProviders['deepseek-oauth'], true)
    eq(syncBodies.length, syncCount, 'stale config triggers no sync')
    eq(emitted.length, emitCount, 'stale config emits no status')

    await mgr.setEnabled(false)
    eq(getSettings().configVersion, 11, 'local toggle bumps configVersion')
    const afterLocalSync = syncBodies.length
    await mgr.handlePlatformMessage(JSON.stringify({
      type: 'platform.config',
      config_version: 10,
      desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
    }))
    eq(getSettings().enabled, false, 'stale remote cannot overwrite newer local edit')
    eq(getSettings().configVersion, 11)
    eq(syncBodies.length, afterLocalSync)

    await Promise.all([
      mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 12,
        desired_config: { enabled: false, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      })),
      mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 13,
        desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      })),
    ])
    eq(getSettings().configVersion, 13, 'concurrent remote config updates converge to newest')
    eq(getSettings().enabled, true)
  })

  // (c2) Rapid sequential platform.config frames while an earlier version is
  // still awaiting its sync must queue, not drop the newer version.
  {
    let releaseV4Sync
    const v4SyncGate = new Promise((resolve) => { releaseV4Sync = resolve })
    let v4SyncStarted
    const v4SyncStartedP = new Promise((resolve) => { v4SyncStarted = resolve })
    const syncAppliedVersions = []
    let inFlightSyncs = 0
    let maxInFlightSyncs = 0
    await withRemoteFixture({
      configVersion: 3,
      enabled: true,
      syncResponse: async (body) => {
        inFlightSyncs += 1
        maxInFlightSyncs = Math.max(maxInFlightSyncs, inFlightSyncs)
        syncAppliedVersions.push(body.appliedConfigVersion)
        try {
          if (body.appliedConfigVersion === 4) {
            v4SyncStarted()
            await v4SyncGate
          }
          return {
            nodePublicId: `fpn_desktop_${body.deviceId}`,
            secret: 'fatiao_node_RC_SECRET',
            nodeId: 'rc-node',
          }
        } finally {
          inFlightSyncs -= 1
        }
      },
    }, async ({ mgr, syncBodies, getSettings }) => {
      const v4Apply = mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 4,
        desired_config: {
          enabled: true,
          pausedProviders: { 'deepseek-oauth': true },
          excludedModels: {},
          providerLimits: {},
        },
      }))
      await v4SyncStartedP
      eq(getSettings().configVersion, 4, 'v4 applied before its sync completes')
      eq(getSettings().pausedProviders['deepseek-oauth'], true, 'v4 pause persisted')

      // v5 arrives over the WebSocket while v4 is still awaiting sync.
      const v5Apply = mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 5,
        desired_config: {
          enabled: true,
          pausedProviders: { 'deepseek-oauth': false },
          excludedModels: { 'chatgpt-api': ['gpt-a'] },
          providerLimits: {},
        },
      }))
      // Give any accidental concurrent application a chance to misbehave.
      await Promise.race([
        v5Apply.then(() => 'resolved'),
        new Promise((resolve) => setTimeout(() => resolve('blocked'), 20)),
      ]).then((state) => eq(state, 'blocked', 'v5 waits for v4 apply to finish'))

      releaseV4Sync()
      await Promise.all([v4Apply, v5Apply])

      eq(maxInFlightSyncs, 1, 'syncs serialize cleanly')
      deep(syncAppliedVersions, [4, 5], 'both v4 and v5 sync in order')
      eq(getSettings().configVersion, 5, 'rapid v4 -> v5 converges to v5')
      eq(getSettings().pausedProviders['deepseek-oauth'], false, 'v5 unpause wins')
      deep(getSettings().excludedModels['chatgpt-api'], ['gpt-a'], 'v5 exclusion wins')
      const sync4 = syncBodies.find((b) => b.appliedConfigVersion === 4)
      ok(sync4, 'v4 sync sent with appliedConfigVersion 4')
      ok(!sync4.models.some((m) => m.modelId === 'ds-model'), 'v4 paused provider omitted from sync')
      const sync5 = syncBodies.at(-1)
      eq(sync5.appliedConfigVersion, 5, 'final sync reports appliedConfigVersion 5')
      ok(sync5.models.some((m) => m.modelId === 'ds-model'), 'v5 unpaused provider resynced')
      ok(!sync5.models.some((m) => m.modelId === 'gpt-a'), 'v5 excluded model omitted from final sync')
    })
  }

  // (d) Local safety vetoes win over remote enable: hard auto-pause, signed-out, downgraded, quota standby.
  {
    const D_NOW = Date.parse('2026-09-01T00:00:00.000Z')
    const futureIso = new Date(D_NOW + 60 * 60 * 1000).toISOString()
    const dProviders = [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, accountLabel: 'alice@example.com', defaultApi: 'anthropic-messages' },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, accountLabel: 'bob@example.com', defaultApi: 'openai-responses' },
      { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: false, accountLabel: 'gone@example.com', defaultApi: 'openai-completions' },
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, accountLabel: 'k@example.com', defaultApi: 'openai-completions' },
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, accountLabel: 'm@example.com', defaultApi: 'anthropic-messages' },
      { providerId: 'grok-oauth', displayName: 'Grok', signedIn: true, accountLabel: 'g@example.com', defaultApi: 'openai-responses' },
      { providerId: 'omp-pass', displayName: 'OMP', signedIn: false, defaultApi: 'openai-completions' },
    ]
    const dModels = {
      'deepseek-oauth': [{ id: 'ds-model', api: 'anthropic-messages' }],
      'chatgpt-api': [{ id: 'gpt-a', api: 'openai-responses' }],
      'kimi-oauth': [{ id: 'kimi-model', api: 'openai-completions' }],
      'minimax-oauth': [{ id: 'minimax-model', api: 'anthropic-messages' }],
      'grok-oauth': [{ id: 'grok-model', api: 'openai-responses' }],
    }
    await withRemoteFixture({
      configVersion: 1,
      enabled: true,
      now: D_NOW,
      providers: dProviders,
      adapterModels: dModels,
      pausedProviders: { 'deepseek-oauth': false },
      providerAutoPause: {
        'deepseek-oauth': { reason: 'account_banned', pausedAt: new Date(D_NOW - 60_000).toISOString(), autoResumeEligible: false },
      },
      chatgptDowngrade: { downgraded: true, source: 'probe', detectedAt: new Date(D_NOW - 60_000).toISOString() },
      getQuotaSnapshot: (providerId) => {
        if (providerId === 'kimi-oauth') {
          return {
            providerId,
            status: 'ok',
            source: 'active',
            windows: [{ id: 'w', name: 'Weekly', used: 99, limit: 100, resetsAt: futureIso }],
          }
        }
        if (providerId === 'minimax-oauth') {
          return { providerId, status: 'expired', source: 'active', windows: [] }
        }
        if (providerId === 'grok-oauth') {
          return {
            providerId,
            status: 'ok',
            source: 'active',
            windows: [{ id: 'w', name: 'Daily', used: 10, limit: 100 }],
          }
        }
        return undefined
      },
    }, async ({ mgr, syncBodies, getSettings }) => {
      await mgr.fetchServerStatus(true)
      await mgr.handlePlatformMessage(JSON.stringify({
        type: 'platform.config',
        config_version: 2,
        desired_config: { enabled: true, pausedProviders: {}, excludedModels: {}, providerLimits: {} },
      }))
      eq(getSettings().configVersion, 2)
      eq(getSettings().enabled, true)

      eq(getSettings().pausedProviders['deepseek-oauth'], true, 'existing hard auto-pause forces local paused')
      eq(getSettings().providerAutoPause['deepseek-oauth']?.reason, 'account_banned', 'hard auto-pause reason preserved')
      eq(getSettings().pausedProviders['minimax-oauth'], true, 'quota plan_expired hard-vetoes remote enable')
      eq(getSettings().providerAutoPause['minimax-oauth']?.reason, 'plan_expired')
      eq(getSettings().pausedProviders['kimi-oauth'], false, 'quota_exhausted stays ON in standby')
      eq(getSettings().providerAutoPause['kimi-oauth']?.reason, 'quota_exhausted')
      eq(getSettings().providerAutoPause['kimi-oauth']?.autoResumeAt, futureIso, 'quota standby records autoResumeAt')
      eq(getSettings().pausedProviders['chatgpt-api'] !== true, true, 'downgraded ChatGPT is not advertised')
      eq(getSettings().chatgptDowngrade?.downgraded, true, 'downgraded state preserved')

      const sync = syncBodies.at(-1)
      eq(sync.enabled, true)
      ok(!sync.models.some((m) => m.modelId === 'ds-model'), 'hard-paused provider never advertised')
      ok(!sync.models.some((m) => m.modelId === 'gpt-a'), 'downgraded provider never advertised')
      ok(!sync.models.some((m) => m.modelId === 'kimi-model'), 'quota-cooldown provider never advertised')
      ok(!sync.models.some((m) => m.modelId === 'minimax-model'), 'expired-plan provider never advertised')
      ok(sync.models.some((m) => m.modelId === 'grok-model'), 'locally healthy provider still advertised')

      const inventory = sync.inventory
      const byId = new Map(inventory.providers.map((p) => [p.providerId, p]))
      const deep = byId.get('deepseek-oauth')
      eq(deep?.state, 'paused')
      eq(deep?.paused, true)
      eq(deep?.autoPauseReason, 'account_banned')
      const gpt = byId.get('chatgpt-api')
      eq(gpt?.state, 'downgraded')
      eq(gpt?.signedIn, true)
      const anti = byId.get('google-antigravity-acp')
      eq(anti?.state, 'signed_out')
      eq(anti?.signedIn, false)
      const kimi = byId.get('kimi-oauth')
      eq(kimi?.state, 'cooling_down')
      eq(kimi?.paused, false)
      eq(kimi?.autoPauseReason, 'quota_exhausted')
      eq(kimi?.autoResumeAt, futureIso, 'inventory reports real autoResumeAt for cooldown')
      const mini = byId.get('minimax-oauth')
      eq(mini?.state, 'paused')
      eq(mini?.autoPauseReason, 'plan_expired')
      const grok = byId.get('grok-oauth')
      eq(grok?.state, 'on')
      eq(grok?.paused, false)
      eq(byId.get('omp-pass')?.state, 'signed_out')
    })
  }

  // (e) Zero secret leakage: emails masked, token-like labels omitted, raw secrets never sent.
  {
    eq(maskAccountLabel('alice@example.com'), 'a***@e***.com')
    eq(maskAccountLabel('a@b.com'), '*@b***.com')
    eq(maskAccountLabel('sk-live_SECRET'), undefined)
    eq(maskAccountLabel('fatiao_node_SECRET'), undefined)
    eq(maskAccountLabel('eyJhbGciOiJIUzI1NiJ9.payload.sig'), undefined)
    eq(maskAccountLabel('Bearer secret-token'), undefined)
    eq(maskAccountLabel('gho_SECRET'), undefined)
    eq(maskAccountLabel('abcdefghijklmnopqrstuvwxyz'), undefined)
    eq(maskAccountLabel('sessionid=secretcookie'), undefined)
    eq(maskAccountLabel('  \u0001Alice\u0002  '), 'Alice')
    eq(maskAccountLabel(`Alice ${'Smith '.repeat(20)}`).length, 48, 'account labels capped at 48 chars')

    const eProviders = [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, accountLabel: 'alice@example.com', defaultApi: 'anthropic-messages' },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, accountLabel: 'eyJhbGciOiJIUzI1NiJ9.SECRET.sig', defaultApi: 'openai-responses' },
      { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: true, accountLabel: 'gho_SECRET123', defaultApi: 'openai-completions' },
      { providerId: 'grok-oauth', displayName: 'Grok', signedIn: true, accountLabel: 'sk-SECRET123', defaultApi: 'openai-responses' },
      { providerId: 'kimi-oauth', displayName: 'Kimi', signedIn: true, accountLabel: 'fatiao_node_SECRET123', defaultApi: 'openai-completions' },
      { providerId: 'minimax-oauth', displayName: 'MiniMax', signedIn: true, accountLabel: 'Bearer SECRET123', defaultApi: 'anthropic-messages' },
      { providerId: 'omp-pass', displayName: 'OMP', signedIn: true, accountLabel: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456', defaultApi: 'openai-completions' },
    ]
    const eModels = {
      'deepseek-oauth': [{ id: 'ds-model', api: 'anthropic-messages' }],
      'chatgpt-api': [{ id: 'gpt-a', api: 'openai-responses' }],
      'google-antigravity-acp': [{ id: 'ag-model', api: 'openai-completions' }],
      'grok-oauth': [{ id: 'grok-model', api: 'openai-responses' }],
      'kimi-oauth': [{ id: 'kimi-model', api: 'openai-completions' }],
      'minimax-oauth': [{ id: 'minimax-model', api: 'anthropic-messages' }],
      'omp-pass': [{ id: 'omp-model', api: 'openai-completions' }],
    }
    await withRemoteFixture({
      configVersion: 0,
      enabled: true,
      providers: eProviders,
      adapterModels: eModels,
      syncResponse: (body) => ({
        nodePublicId: `fpn_desktop_${body.deviceId}`,
        secret: 'fatiao_node_SYNC_ONLY_SECRET',
        nodeId: 'rc-node',
      }),
    }, async ({ mgr, syncBodies, creds }) => {
      await mgr.fetchServerStatus(true)
      await mgr.sync({ enabled: true })
      const body = syncBodies.at(-1)
      const serialized = JSON.stringify(syncBodies)
      for (const secret of [
        'alice@example.com',
        'eyJhbGciOiJIUzI1NiJ9.SECRET.sig',
        'gho_SECRET123',
        'sk-SECRET123',
        'fatiao_node_',
        'Bearer SECRET123',
        'ABCDEFGHIJKLMNOPQRSTUVWXYZ123456',
        'oauth-provider-secret',
        'fatiao_node_SYNC_ONLY_SECRET',
      ]) {
        ok(!serialized.includes(secret), `sync body never leaks ${secret}`)
      }
      ok(creds.has('fatiaoai-sharing-node'), 'node secret remains only in credential store')
      ok(serialized.includes('a***@e***.com'), 'masked account label is reported')
      const byId = new Map(body.inventory.providers.map((p) => [p.providerId, p]))
      eq(byId.get('deepseek-oauth')?.maskedAccount, 'a***@e***.com')
      for (const id of ['chatgpt-api', 'google-antigravity-acp', 'grok-oauth', 'kimi-oauth', 'minimax-oauth', 'omp-pass']) {
        eq(byId.get(id)?.maskedAccount, undefined, `${id} token-like account label omitted`)
      }
      eq(body.appliedConfigVersion, 0)
      eq(body.localConfigVersion, 0)
      eq(body.inventory.appliedConfigVersion, 0)
      ok(!serialized.includes('"access"') && !serialized.includes('"refresh"') && !serialized.includes('"cookie"'), 'no credential fields serialized')
    })
  }
}


// ── shared-account quota reporting & quota_sync over WebSocket ──
{
  // 1) Pure buildReportedQuota sanitizer & signature
  {
    const pctSnap = {
      providerId: 'chatgpt-api',
      status: 'ok',
      source: 'active',
      readAt: '2026-09-01T00:00:00.000Z',
      plan: 'Plus',
      accountLabel: 'alice@example.com',
      usageUrl: 'https://example.test/usage',
      actionUrl: 'https://example.test/action',
      actionLabel: 'Upgrade now',
      windows: [
        {
          id: '5h', name: '5 Hour', used: 25, limit: 100, resetsAt: '2026-09-01T05:00:00.000Z',
          spanSeconds: 18000, status: 'ok', display: '25%', pool: 'ChatGPT', models: ['gpt-a', 'gpt-a', 'gpt-b'],
          aside: true, note: 'primary', unit: 'requests', amount: 12, model: 'gpt-a',
        },
        { id: 'weekly', name: 'Weekly', used: 10, limit: 100, status: 'warn', resetsAt: 'not-a-date' },
      ],
    }
    const out = buildReportedQuota(pctSnap)
    eq(out.status, 'ok')
    eq(out.source, 'active')
    eq(out.plan, 'Plus')
    eq(out.readAt, '2026-09-01T00:00:00.000Z')
    eq(out.windows.length, 2)
    eq(out.windows[0].id, '5h')
    eq(out.windows[0].name, '5 Hour')
    eq(out.windows[0].used, 25)
    eq(out.windows[0].limit, 100)
    eq(out.windows[0].resetsAt, '2026-09-01T05:00:00.000Z')
    eq(out.windows[0].spanSeconds, 18000)
    eq(out.windows[0].status, 'ok')
    eq(out.windows[0].display, '25%')
    eq(out.windows[0].pool, 'ChatGPT')
    deep(out.windows[0].models, ['gpt-a', 'gpt-b'])
    eq(out.windows[0].aside, true)
    eq(out.windows[0].note, 'primary')
    eq(out.windows[0].amount, 12)
    eq(out.windows[0].unit, 'requests')
    eq(out.windows[0].model, 'gpt-a')
    eq(out.windows[1].resetsAt, undefined, 'invalid resetsAt omitted')
    eq(out.windows[1].status, 'warn')
    const pctSerialized = JSON.stringify(out)
    for (const secret of ['alice@example.com', 'https://example.test/usage', 'https://example.test/action', 'Upgrade now']) {
      ok(!pctSerialized.includes(secret), `quota report never copies ${secret}`)
    }

    // DeepSeek balance-only display window
    const balance = buildReportedQuota({
      providerId: 'deepseek-oauth', status: 'ok', source: 'active', readAt: '2026-09-01T00:00:00.000Z',
      windows: [{ id: 'balance', name: 'Balance', display: '¥12.34', amount: 12.34, unit: 'CNY', status: 'ok' }],
    })
    eq(balance.windows[0].display, '¥12.34')
    eq(balance.windows[0].amount, 12.34)
    eq(balance.windows[0].unit, 'CNY')

    // unlimited window
    const unlimited = buildReportedQuota({
      providerId: 'minimax-oauth', status: 'ok', source: 'passive', readAt: '2026-09-01T00:00:00.000Z',
      windows: [{ id: 'u', name: 'Unlimited', status: 'unlimited' }],
    })
    eq(unlimited.windows[0].status, 'unlimited')

    // expired + stale error snapshots
    const expired = buildReportedQuota({
      providerId: 'kimi-oauth', status: 'expired', source: 'active', readAt: '2026-09-01T00:00:00.000Z',
      error: 'Credential expired', windows: [],
    })
    eq(expired.status, 'expired')
    eq(expired.error, 'Credential expired')
    const staleErr = buildReportedQuota({
      providerId: 'grok-oauth', status: 'error', stale: true, source: 'passive', readAt: '2026-09-01T00:00:00.000Z',
      error: 'upstream sk-SECRET123 Bearer tok_abc fatiao_node_NODESECRET alice@example.com \u0007boom',
      windows: [{ id: 'w', name: 'W', used: 1, limit: 10 }],
    })
    eq(staleErr.status, 'error')
    eq(staleErr.stale, true)
    ok(staleErr.error.length <= 160)
    ok(!staleErr.error.includes('sk-SECRET123'), 'sk- secret scrubbed')
    ok(!staleErr.error.includes('tok_abc'), 'Bearer token scrubbed')
    ok(!staleErr.error.includes('fatiao_node_NODESECRET'), 'node secret scrubbed')
    ok(!staleErr.error.includes('alice@example.com'), 'raw email scrubbed')
    ok(!/[\u0000-\u001f\u007f]/.test(staleErr.error), 'control chars stripped')

    // loading semantics
    eq(buildReportedQuota({ providerId: 'chatgpt-api', status: 'loading', source: 'active', windows: [] }), undefined)
    eq(buildReportedQuota(null), undefined)
    const loadingWithWindows = buildReportedQuota({
      providerId: 'chatgpt-api', status: 'loading', source: 'active', windows: [{ id: 'w', name: 'W', used: 1, limit: 10 }],
    })
    eq(loadingWithWindows.status, 'ok')

    // unavailable compact shape
    const unavailable = buildReportedQuota({
      providerId: 'chatgpt-api', status: 'unavailable', source: 'active', readAt: '2026-09-01T00:00:00.000Z', windows: [], error: 'ignored',
    })
    deep(unavailable, { status: 'unavailable', source: 'unavailable', readAt: '2026-09-01T00:00:00.000Z' })

    // error only copied for error/expired
    const okWithError = buildReportedQuota({
      providerId: 'chatgpt-api', status: 'ok', source: 'active', error: 'do not leak', windows: [],
    })
    eq(okWithError.error, undefined)

    // invalid timestamps, numeric bounds, text bounds, window cap, skipped empty windows
    const long = 'A'.repeat(300)
    const capped = buildReportedQuota({
      providerId: 'chatgpt-api', status: 'ok', source: 'active', readAt: 'garbage',
      plan: `plan fatiaoai_SECRET ${long}`,
      windows: [
        {
          id: 'x'.repeat(120), name: long, used: 2e12, limit: 2e12, amount: -2e12, unit: long,
          display: long, resetsAt: 'xyz', spanSeconds: 1.5, pool: long, model: long,
          models: Array.from({ length: 20 }, (_, i) => `m${i}`), note: long, aside: false,
        },
        { id: 'y', name: 'Y', used: NaN, limit: 0, amount: Infinity, spanSeconds: -1 },
        { id: 'z', name: 'Z', used: -5, limit: 100, amount: 2e12, spanSeconds: 316224000 },
        { id: 'badspan', name: 'BadSpan', spanSeconds: 316224001 },
        { id: '   ', name: '\u0007\u0008', used: 1 },
        ...Array.from({ length: 20 }, (_, i) => ({ id: `w${i}`, name: `W${i}`, used: i, limit: 100 })),
      ],
    })
    eq(capped.plan.length, 64)
    ok(!capped.plan.includes('fatiaoai_SECRET'))
    eq(capped.readAt, undefined)
    eq(capped.windows.length, 16, 'windows capped at 16')
    const first = capped.windows[0]
    eq(first.id.length, 64)
    eq(first.name.length, 64)
    eq(first.used, 1e12, 'used clamped to 1e12')
    eq(first.limit, undefined, 'limit > 1e12 omitted')
    eq(first.amount, -1e12, 'amount clamped to -1e12')
    eq(first.unit.length, 24)
    eq(first.display.length, 64)
    eq(first.resetsAt, undefined)
    eq(first.spanSeconds, undefined)
    eq(first.pool.length, 64)
    eq(first.model.length, 64)
    eq(first.models.length, 16)
    eq(first.note.length, 128)
    eq(first.aside, undefined, 'aside false omitted')
    const second = capped.windows[1]
    eq(second.used, undefined)
    eq(second.limit, undefined)
    eq(second.amount, undefined)
    eq(second.spanSeconds, undefined)
    const third = capped.windows[2]
    eq(third.used, 0, 'negative used clamped to 0')
    eq(third.limit, 100)
    eq(third.amount, 1e12)
    eq(third.spanSeconds, 316224000)
    eq(capped.windows[3].spanSeconds, undefined)
    ok(!capped.windows.some((w) => w.id === '' && w.name === ''), 'empty id+name window skipped')

    // signature ignores readAt, detects meaningful changes
    const sigBase = buildReportedQuota(pctSnap)
    const sigReadAtOnly = buildReportedQuota({ ...pctSnap, readAt: '2026-09-01T01:02:03.000Z' })
    eq(reportedQuotaSignature(sigBase), reportedQuotaSignature(sigReadAtOnly), 'readAt-only change has same signature')
    eq(reportedQuotaSignature(undefined), reportedQuotaSignature(undefined))
    const sigUsed = buildReportedQuota({ ...pctSnap, windows: [{ ...pctSnap.windows[0], used: 26 }, pctSnap.windows[1]] })
    ok(reportedQuotaSignature(sigBase) !== reportedQuotaSignature(sigUsed), 'used change changes signature')
    const sigReset = buildReportedQuota({ ...pctSnap, windows: [{ ...pctSnap.windows[0], resetsAt: '2026-09-01T06:00:00.000Z' }, pctSnap.windows[1]] })
    ok(reportedQuotaSignature(sigBase) !== reportedQuotaSignature(sigReset), 'resetsAt change changes signature')
    const sigStatus = buildReportedQuota({ ...pctSnap, windows: [{ ...pctSnap.windows[0], status: 'rejected' }, pctSnap.windows[1]] })
    ok(reportedQuotaSignature(sigBase) !== reportedQuotaSignature(sigStatus), 'window status change changes signature')
    const sigDisplay = buildReportedQuota({ ...pctSnap, windows: [{ ...pctSnap.windows[0], display: '26%' }, pctSnap.windows[1]] })
    ok(reportedQuotaSignature(sigBase) !== reportedQuotaSignature(sigDisplay), 'display change changes signature')
  }

  // 2) buildReportedInventory attaches quota only for signed-in eligible providers
  {
    const invTmp = mkdtempSync(join(tmpdir(), 'fatiao-sharing-inv-quota-'))
    try {
      const invSettings = { enabled: false, pausedProviders: {}, maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY, providerLimits: {} }
      const invSnap = {
        providerId: 'deepseek-oauth', status: 'ok', source: 'active', readAt: '2026-09-01T00:00:00.000Z',
        accountLabel: 'alice@example.com', usageUrl: 'https://secret.test/usage', plan: 'Pro',
        windows: [{ id: 'balance', name: 'Balance', display: '$5.00', amount: 5 }],
      }
      const invMgr = new SharingManager({
        dataRoot: invTmp,
        credentialStore: {
          read: async () => undefined,
          modify: async (_id, fn) => await fn(undefined),
          delete: async () => {},
        },
        origin: 'http://127.0.0.1:1',
        getAccessToken: async () => ({ accessToken: 'tok', origin: 'http://127.0.0.1:1' }),
        listProviders: async () => [
          { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
          { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: false, defaultApi: 'openai-responses' },
        ],
        listAdapterModels: async () => [],
        getCredential: async () => ({ access: 'tok' }),
        callAdapter: async () => new Response('{}', { status: 404 }),
        fetchFn: async () => new Response(JSON.stringify({ nodePublicId: 'fpn_desktop_inv', secret: 'fatiao_node_inv', nodeId: 'inv-node' }), { status: 200, headers: { 'content-type': 'application/json' } }),
        getSettings: () => invSettings,
        getQuotaSnapshot: (id) => ({ ...invSnap, providerId: id }),
      })
      try {
        const inv = await invMgr.buildReportedInventory(invSettings, false)
        const byId = new Map(inv.providers.map((p) => [p.providerId, p]))
        ok(byId.get('deepseek-oauth')?.quota, 'signed-in eligible provider reports quota')
        eq(byId.get('deepseek-oauth').quota.status, 'ok')
        eq(byId.get('deepseek-oauth').quota.plan, 'Pro')
        eq(byId.get('deepseek-oauth').quota.windows[0].display, '$5.00')
        const serialized = JSON.stringify(inv)
        ok(!serialized.includes('alice@example.com'), 'inventory quota omits accountLabel')
        ok(!serialized.includes('https://secret.test/usage'), 'inventory quota omits usageUrl')
        eq(byId.get('chatgpt-api')?.quota, undefined, 'signed-out provider never reports quota')
      } finally {
        await invMgr.dispose().catch(() => {})
      }
    } finally {
      rmSync(invTmp, { recursive: true, force: true })
    }
  }

  // 3) Full WS integration over loopback server
  const QS_NOW0 = Date.parse('2026-10-01T00:00:00.000Z')
  const makeQuotaSyncFixture = async (cfg = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'fatiao-sharing-quota-sync-'))
    let nowMs = cfg.nowMs ?? QS_NOW0
    let settings = {
      enabled: true,
      deviceId: 'qs-device',
      pausedProviders: {},
      maxConcurrencyPerProvider: DEFAULT_PROVIDER_MAX_CONCURRENCY,
      providerLimits: {},
      ...(cfg.settings ?? {}),
    }
    const providers = cfg.providers ?? [
      { providerId: 'deepseek-oauth', displayName: 'DeepSeek', signedIn: true, defaultApi: 'anthropic-messages' },
      { providerId: 'chatgpt-api', displayName: 'ChatGPT', signedIn: true, defaultApi: 'openai-responses' },
      { providerId: 'google-antigravity-acp', displayName: 'Antigravity', signedIn: false, defaultApi: 'openai-completions' },
    ]
    const models = cfg.models ?? {
      'deepseek-oauth': [{ id: 'deepseek-v4', api: 'anthropic-messages' }],
      'chatgpt-api': [{ id: 'gpt-5.6', api: 'openai-responses' }],
    }
    const quotaMap = cfg.quotaMap ?? new Map()
    const creds = new Map()
    const refreshCalls = []
    const wsMessages = []
    const sockets = new Set()
    const syncBodies = []
    const welcomeSupported = cfg.quotaSyncSupported !== undefined ? cfg.quotaSyncSupported : true
    const server = createServer((req, res) => {
      const chunks = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks).toString()
        const json = (obj, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)) }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        if (url.pathname === '/v2/provider/desktop/status') {
          return json({ sharableModels: ['deepseek-v4', 'gpt-5.6'], shareBps: 8000, earnings: { availableUsd: '0', minPayoutUsd: '1', settledUsd: '0', committedUsd: '0', bscPayoutsEnabled: false }, payouts: [], transfers: [], giftCards: [] })
        }
        if (url.pathname === '/v2/provider/desktop/sync') {
          const parsed = JSON.parse(body || '{}')
          syncBodies.push(parsed)
          return json({ nodePublicId: `fpn_desktop_${parsed.deviceId}`, secret: 'fatiao_node_QS', nodeId: 'node-qs' })
        }
        if (url.pathname === '/api/bsc/payouts' && req.method === 'GET') return json({ payouts: [] })
        if (url.pathname === '/v2/provider/gift-cards' && req.method === 'GET') return json({ giftCards: [] })
        res.writeHead(404); res.end('{}')
      })
    })
    server.on('upgrade', (req, socket) => {
      sockets.add(socket)
      const accept = wsAccept(req.headers['sec-websocket-key'])
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`)
      const state = { buf: Buffer.alloc(0) }
      socket.on('data', (chunk) => {
        for (const f of decodeFrames(state, chunk)) {
          if (f.op === 8) { socket.end(); return }
          if (f.op !== 1) continue
          const msg = JSON.parse(f.payload.toString())
          wsMessages.push(msg)
          if (msg.type === 'provider.hello') {
            sendRaw(socket, JSON.stringify({
              type: 'platform.welcome',
              heartbeat_interval_ms: 60000,
              ...(welcomeSupported ? { quota_sync_supported: true } : {}),
            }))
          }
        }
      })
      socket.on('close', () => sockets.delete(socket))
    })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${server.address().port}`
    const refreshProviderQuota = async (providerId) => {
      refreshCalls.push(providerId)
      if (cfg.refreshProviderQuota) return await cfg.refreshProviderQuota(providerId, { nowMs, quotaMap })
      const cur = quotaMap.get(providerId)
      const snap = typeof cur === 'function' ? await cur(providerId, nowMs) : cur
      const next = snap ?? {
        providerId, status: 'ok', source: 'active',
        windows: [{ id: '5h', name: '5 Hour', used: 5, limit: 100 }],
      }
      quotaMap.set(providerId, { ...next, readAt: new Date(nowMs).toISOString(), stale: false })
      return next
    }
    const mgr = new SharingManager({
      dataRoot: dir,
      credentialStore: {
        read: async (id) => creds.get(id),
        modify: async (id, fn) => { const next = await fn(creds.get(id)); if (next) creds.set(id, next); return next },
        delete: async (id) => { creds.delete(id) },
      },
      origin,
      getAccessToken: async () => ({ accessToken: 'access-qs', origin }),
      listProviders: async () => providers,
      listAdapterModels: async (id) => models[id] ?? [],
      getCredential: async () => ({ access: 'tok' }),
      callAdapter: async () => new Response('{}', { status: 404 }),
      getSettings: () => settings,
      setSettings: (partial) => {
        const next = {
          ...settings,
          ...partial,
          pausedProviders: { ...(settings.pausedProviders ?? {}), ...(partial.pausedProviders ?? {}) },
        }
        if (Object.prototype.hasOwnProperty.call(partial, 'providerAutoPause')) next.providerAutoPause = { ...(partial.providerAutoPause ?? {}) }
        settings = next
        return settings
      },
      getQuotaSnapshot: (providerId) => {
        const v = quotaMap.get(providerId)
        return typeof v === 'function' ? undefined : v
      },
      refreshProviderQuota,
      nowFn: () => nowMs,
      quotaSyncIntervalMs: cfg.quotaSyncIntervalMs ?? 10_000,
      quotaPushDebounceMs: cfg.quotaPushDebounceMs ?? 15,
      quotaPushMinIntervalMs: cfg.quotaPushMinIntervalMs ?? 0,
      quotaRefreshCooldownMs: cfg.quotaRefreshCooldownMs ?? 5000,
      quotaRefreshTimeoutMs: cfg.quotaRefreshTimeoutMs ?? 200,
      backoffMs: [10, 20, 30],
    })
    const start = async () => {
      await mgr.fetchServerStatus(true)
      await mgr.sync({ enabled: true })
      await mgr.connect()
      await waitFor(() => wsMessages.some((m) => m.type === 'provider.hello'))
    }
    const pushServer = (obj) => {
      for (const socket of sockets) sendRaw(socket, JSON.stringify(obj))
    }
    const cleanup = async () => {
      await mgr.dispose().catch(() => {})
      for (const s of sockets) { try { s.destroy() } catch {} }
      await new Promise((r) => server.close(r))
      rmSync(dir, { recursive: true, force: true })
    }
    return {
      mgr, quotaMap, refreshCalls, wsMessages, syncBodies, pushServer, start, cleanup,
      get nowMs() { return nowMs }, advance(ms) { nowMs += ms }, getSettings: () => settings, setSettings: (p) => { settings = { ...settings, ...p, pausedProviders: { ...settings.pausedProviders, ...(p.pausedProviders ?? {}) } } },
    }
  }

  // 3a) supported server: initial sync, periodic freshness, event-driven push, platform refresh cooldown, dispose
  {
    const fx = await makeQuotaSyncFixture({})
    const resetIso = new Date(QS_NOW0 + 2 * 3600 * 1000).toISOString()
    const freshIso = new Date(QS_NOW0).toISOString()
    fx.quotaMap.set('chatgpt-api', {
      providerId: 'chatgpt-api', status: 'ok', source: 'active', readAt: freshIso,
      windows: [{ id: 'weekly', name: 'Weekly', used: 10, limit: 100, resetsAt: resetIso, status: 'ok' }],
    })
    // antigravity is signed out but has a snapshot; it must never be refreshed/reported
    fx.quotaMap.set('google-antigravity-acp', {
      providerId: 'google-antigravity-acp', status: 'ok', source: 'active', readAt: freshIso,
      windows: [{ id: 'w', name: 'W', used: 1, limit: 100 }],
    })
    try {
      await fx.start()
      const hello = fx.wsMessages.find((m) => m.type === 'provider.hello')
      deep(hello.capabilities, ['quota_sync'], 'provider.hello advertises quota_sync capability')
      await waitFor(() => fx.wsMessages.some((m) => m.type === 'provider.inventory'))
      await waitFor(() => fx.refreshCalls.includes('deepseek-oauth'))
      const initial = fx.wsMessages.find((m) => m.type === 'provider.inventory')
      ok(initial, 'initial background quota sync pushed provider.inventory')
      const initialById = new Map(initial.inventory.providers.map((p) => [p.providerId, p]))
      eq(initialById.get('deepseek-oauth')?.quota?.status, 'ok', 'missing snapshot refreshed and reported')
      eq(initialById.get('chatgpt-api')?.quota?.windows?.[0]?.used, 10, 'fresh snapshot reported without refresh')
      eq(fx.refreshCalls.filter((id) => id === 'google-antigravity-acp').length, 0, 'signed-out provider not refreshed')
      eq(initialById.get('google-antigravity-acp')?.quota, undefined, 'signed-out provider quota omitted from inventory')
      ok(!fx.refreshCalls.includes('chatgpt-api'), 'fresh snapshot skipped by initial background sync')
      const serialized = JSON.stringify(initial)
      ok(!serialized.includes('accountLabel') && !serialized.includes('usageUrl'), 'inventory quota is secret-free')

      // periodic sync: fresh snapshots (< interval/2) are skipped
      fx.advance(2000)
      const inventoryCountBefore = fx.wsMessages.filter((m) => m.type === 'provider.inventory').length
      const refreshCountBefore = fx.refreshCalls.length
      await fx.mgr.runBackgroundQuotaSync()
      eq(fx.refreshCalls.length, refreshCountBefore, 'fresh snapshots skipped by background sync')
      eq(fx.wsMessages.filter((m) => m.type === 'provider.inventory').length, inventoryCountBefore, 'unchanged quota does not re-push inventory')

      // stale snapshot is refreshed and changed quota pushes provider.inventory
      fx.quotaMap.set('deepseek-oauth', {
        providerId: 'deepseek-oauth', status: 'ok', source: 'active', readAt: new Date(fx.nowMs - 6000).toISOString(),
        windows: [{ id: '5h', name: '5 Hour', used: 88, limit: 100, resetsAt: resetIso }],
      })
      await fx.mgr.runBackgroundQuotaSync()
      ok(fx.refreshCalls.filter((id) => id === 'deepseek-oauth').length >= 2, 'stale snapshot refreshed')
      eq(fx.refreshCalls.filter((id) => id === 'chatgpt-api').length, 0, 'fresh sibling snapshot remains unrefreshed')
      await waitFor(() => fx.wsMessages.filter((m) => m.type === 'provider.inventory').length > inventoryCountBefore)
      const changedFrame = fx.wsMessages.filter((m) => m.type === 'provider.inventory').at(-1)
      eq(changedFrame.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')?.quota?.windows?.[0]?.used, 88)

      // event-driven push for passive snapshot with windows, even when provider paused
      fx.mgr.setSettings({ pausedProviders: { 'deepseek-oauth': true } })
      fx.quotaMap.set('chatgpt-api', { ...fx.quotaMap.get('chatgpt-api'), readAt: new Date(fx.nowMs).toISOString() })
      const framesBeforeEvent = fx.wsMessages.filter((m) => m.type === 'provider.inventory').length
      const passiveSnap = {
        providerId: 'chatgpt-api', status: 'ok', source: 'passive', readAt: new Date(fx.nowMs).toISOString(),
        windows: [{ id: '5h', name: '5 Hour', used: 42, limit: 100, resetsAt: resetIso }],
      }
      fx.quotaMap.set('chatgpt-api', passiveSnap)
      await fx.mgr.handleQuotaSnapshotUpdated(passiveSnap)
      await waitFor(() => fx.wsMessages.filter((m) => m.type === 'provider.inventory').length > framesBeforeEvent)
      const passiveFrame = fx.wsMessages.filter((m) => m.type === 'provider.inventory').at(-1)
      const passiveProv = passiveFrame.inventory.providers.find((p) => p.providerId === 'chatgpt-api')
      eq(passiveProv?.quota?.source, 'passive')
      eq(passiveProv?.quota?.windows?.[0]?.used, 42)
      eq(passiveFrame.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')?.state, 'paused', 'paused provider still included in event push')
      fx.mgr.setSettings({ pausedProviders: { 'deepseek-oauth': false } })

      // only readAt changed -> signature unchanged -> no push
      const framesBeforeReadAt = fx.wsMessages.filter((m) => m.type === 'provider.inventory').length
      await fx.mgr.handleQuotaSnapshotUpdated({ ...passiveSnap, readAt: new Date(fx.nowMs + 12345).toISOString() })
      await new Promise((r) => setTimeout(r, 80))
      eq(fx.wsMessages.filter((m) => m.type === 'provider.inventory').length, framesBeforeReadAt, 'readAt-only change schedules no inventory push')

      // changed quota via handleQuotaSnapshotUpdated schedules debounced/throttled push
      const changedSnap = {
        ...passiveSnap, windows: [{ id: '5h', name: '5 Hour', used: 43, limit: 100, resetsAt: resetIso }],
      }
      fx.quotaMap.set('chatgpt-api', changedSnap)
      await fx.mgr.handleQuotaSnapshotUpdated(changedSnap)
      await waitFor(() => fx.wsMessages.filter((m) => m.type === 'provider.inventory').length > framesBeforeReadAt)
      const eventFrame = fx.wsMessages.filter((m) => m.type === 'provider.inventory').at(-1)
      eq(eventFrame.inventory.providers.find((p) => p.providerId === 'chatgpt-api')?.quota?.windows?.[0]?.used, 43)

      // platform.inventory_ack silently ignored
      const framesBeforeAck = fx.wsMessages.filter((m) => m.type === 'provider.inventory').length
      await fx.mgr.handlePlatformMessage(JSON.stringify({ type: 'platform.inventory_ack', request_id: 'ack-1' }))
      eq(fx.wsMessages.filter((m) => m.type === 'provider.inventory').length, framesBeforeAck, 'inventory_ack ignored')

      // platform.refresh_quota refreshes all eligible signed-in providers and replies with request_id
      const refreshBeforeFirst = fx.refreshCalls.length
      fx.pushServer({ type: 'platform.refresh_quota', request_id: 'rq-1' })
      await waitFor(() => fx.wsMessages.some((m) => m.type === 'provider.inventory' && m.request_id === 'rq-1'))
      const firstRefreshFrame = fx.wsMessages.find((m) => m.type === 'provider.inventory' && m.request_id === 'rq-1')
      ok(firstRefreshFrame.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')?.quota, 'refresh_quota reply carries cached/fresh quota')
      const firstRefreshDelta = fx.refreshCalls.slice(refreshBeforeFirst)
      ok(firstRefreshDelta.includes('deepseek-oauth') && firstRefreshDelta.includes('chatgpt-api'), 'refresh_quota refreshes all signed-in eligible providers')
      ok(!firstRefreshDelta.includes('google-antigravity-acp'), 'refresh_quota skips signed-out provider')

      // second refresh_quota within cooldown skips upstream refresh but still replies immediately
      const refreshBeforeSecond = fx.refreshCalls.length
      fx.pushServer({ type: 'platform.refresh_quota', request_id: 'rq-2', provider_id: 'deepseek-oauth' })
      await waitFor(() => fx.wsMessages.some((m) => m.type === 'provider.inventory' && m.request_id === 'rq-2'))
      const secondRefreshFrame = fx.wsMessages.find((m) => m.type === 'provider.inventory' && m.request_id === 'rq-2')
      eq(fx.refreshCalls.length, refreshBeforeSecond, 'cooldown skips upstream refreshProviderQuota')
      ok(secondRefreshFrame.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')?.quota, 'cooldown reply still carries cached quota')

      // after cooldown, provider-scoped refresh only refreshes requested provider
      fx.advance(6000)
      fx.quotaMap.set('deepseek-oauth', {
        providerId: 'deepseek-oauth', status: 'ok', source: 'active', readAt: new Date(fx.nowMs - 6000).toISOString(),
        windows: [{ id: '5h', name: '5 Hour', used: 61, limit: 100, resetsAt: resetIso }],
      })
      const refreshBeforeThird = fx.refreshCalls.length
      fx.pushServer({ type: 'platform.refresh_quota', request_id: 'rq-3', provider_id: 'deepseek-oauth' })
      await waitFor(() => fx.wsMessages.some((m) => m.type === 'provider.inventory' && m.request_id === 'rq-3'))
      const thirdDelta = fx.refreshCalls.slice(refreshBeforeThird)
      deep(thirdDelta, ['deepseek-oauth'], 'provider-scoped refresh_quota refreshes only requested eligible provider')
      const thirdFrame = fx.wsMessages.find((m) => m.type === 'provider.inventory' && m.request_id === 'rq-3')
      eq(thirdFrame.inventory.providers.find((p) => p.providerId === 'deepseek-oauth')?.quota?.windows?.[0]?.used, 61)

      // dispose clears timers and session quota state
      ok(fx.mgr.quotaSyncTimer !== null, 'background quota sync loop timer armed while welcome supports quota_sync')
      await fx.mgr.handleQuotaSnapshotUpdated({
        providerId: 'chatgpt-api', status: 'ok', source: 'passive', readAt: new Date(fx.nowMs).toISOString(),
        windows: [{ id: '5h', name: '5 Hour', used: 999, limit: 100, resetsAt: resetIso }],
      })
      ok(fx.mgr.quotaPushTimer !== null, 'event-driven push timer armed before dispose')
      await fx.mgr.dispose()
      eq(fx.mgr.quotaSyncTimer, null, 'dispose clears quota sync timer')
      eq(fx.mgr.quotaPushTimer, null, 'dispose clears quota push timer')
      eq(fx.mgr.serverQuotaSyncSupported, false, 'dispose resets serverQuotaSyncSupported')
      eq(fx.mgr.lastPushedQuotaSigs.size, 0, 'dispose clears pushed quota signatures')
    } finally {
      await fx.cleanup()
    }
  }

  // 3b) server without quota_sync_supported: no provider.inventory frames, no background polling
  {
    const fx = await makeQuotaSyncFixture({ quotaSyncSupported: false, quotaPushDebounceMs: 10, quotaSyncIntervalMs: 50 })
    fx.quotaMap.set('deepseek-oauth', {
      providerId: 'deepseek-oauth', status: 'ok', source: 'active', readAt: new Date(QS_NOW0 - 3600_000).toISOString(),
      windows: [{ id: '5h', name: '5 Hour', used: 5, limit: 100 }],
    })
    try {
      await fx.start()
      await waitFor(() => fx.wsMessages.some((m) => m.type === 'provider.heartbeat'))
      await new Promise((r) => setTimeout(r, 150))
      eq(fx.wsMessages.filter((m) => m.type === 'provider.inventory').length, 0, 'no provider.inventory frames without quota_sync_supported')
      eq(fx.refreshCalls.length, 0, 'no background quota polling without quota_sync_supported')
      eq(fx.mgr.quotaSyncTimer, null, 'quota sync loop not started without quota_sync_supported')
      await fx.mgr.handleQuotaSnapshotUpdated({
        providerId: 'chatgpt-api', status: 'ok', source: 'passive',
        windows: [{ id: 'w', name: 'W', used: 1, limit: 100 }],
      })
      await new Promise((r) => setTimeout(r, 80))
      eq(fx.wsMessages.filter((m) => m.type === 'provider.inventory').length, 0, 'event updates do not push inventory without server support')
      ok(fx.mgr.quotaPushTimer === null, 'event push timer not armed without server support')
    } finally {
      await fx.cleanup()
    }
  }
}
console.log(`sharing.selfcheck: ${n} assertions passed`)
