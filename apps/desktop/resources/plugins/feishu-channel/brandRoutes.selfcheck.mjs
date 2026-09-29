// feishu/brandRoutes.selfcheck.mjs — per-bot brand routing through the REAL seams.
//
// The merged pack serves two services; a single hardcoded host left on any code
// path (tenant token, WS endpoint fetch, socket URL, message send, media upload,
// inbound resource download) would silently send a Lark bot's traffic to Feishu.
// channelBrands.selfcheck strips comments and greps for host literals, but a host
// built from a WRONG constant (e.g. `brandHosts('feishu')` in a lark path) is
// invisible to source scanning. This check drives the real backend + inbound +
// pi-extension with the pack's own transport and WS seams and asserts every URL
// that leaves for a lark bot lands on open.larksuite.com (and feishu → feishu).
//
// Offline: fake transport + fake WebSocket + stub host; no network.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { setSleepForTest, setWsFactoryForTest } from './lark.js'
import { register } from './backend.js'
import { createPiExtensions } from './pi-extension.js'
import { encodeFrame } from './proto.js'
import { sessionIdForPeer, writeSession } from './sessionmap.js'

let passed = 0
let failed = 0
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (e) {
    failed++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}
const settle = async (n = 20) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}
const waitFor = async (cond, label, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ── fixture dataRoot ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-brandroutes-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'feishu-channel')
const dataDir = join(packDir, 'data')
mkdirSync(dataDir, { recursive: true })

const bots = {
  version: 1,
  bots: [
    {
      id: 'b-lark', label: 'Lark bot', brand: 'lark', enabled: true,
      secret: { appId: 'cli_lark', appSecret: 'secret-lark' },
      dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention',
      chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 1,
    },
    {
      id: 'b-feishu', label: 'Feishu bot', brand: 'feishu', enabled: true,
      secret: { appId: 'cli_feishu', appSecret: 'secret-feishu' },
      dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention',
      chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 2,
    },
    // A bot written before the merge carries no brand and must stay Feishu.
    {
      id: 'b-legacy', label: 'Legacy bot', enabled: true,
      secret: { appId: 'cli_legacy', appSecret: 'secret-legacy' },
      dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention',
      chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 3,
    },
  ],
}
writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(bots, null, 2), 'utf8')
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true, replyProgress: 'chat' }), 'utf8')

// ── fake platform (both hosts, recorded per host) ──

const requests = [] // { host, path, appId }
const json = (obj, status = 200) => ({
  status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)),
})
const appIdOf = (req, body) => {
  const fromBody = body && typeof body === 'object' ? body.app_id ?? body.AppID : null
  if (fromBody) return String(fromBody)
  const auth = String(req.headers?.Authorization || '')
  return auth.replace(/^Bearer\s+token:/, '')
}
async function fakePlatform(req) {
  const url = new URL(req.url)
  let parsed = null
  try {
    parsed = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body ?? ''))
  } catch {
    parsed = null
  }
  requests.push({ host: url.host, path: url.pathname, appId: appIdOf(req, parsed), query: url.search })
  assert.ok(['open.feishu.cn', 'open.larksuite.com'].includes(url.host), `unexpected host: ${url.host}`)
  if (url.pathname === '/callback/ws/endpoint') {
    const appId = String(parsed?.AppID ?? '')
    return json({
      code: 0,
      data: {
        URL: `wss://${url.host}/connect?device_id=${appId}&service_id=1`,
        ClientConfig: { ReconnectCount: -1, ReconnectInterval: 1, ReconnectNonce: 0, PingInterval: 3600 },
      },
    })
  }
  if (url.pathname.endsWith('/tenant_access_token/internal')) {
    return json({ code: 0, tenant_access_token: `token:${parsed?.app_id ?? ''}`, expire: 7200 })
  }
  if (url.pathname.endsWith('/open-apis/bot/v3/info')) {
    return json({ code: 0, bot: { app_name: 'app', open_id: `ou_${url.host}`, activate_status: 2 } })
  }
  if (url.pathname.endsWith('/open-apis/im/v1/messages')) {
    return json({ code: 0, data: { message_id: 'om_1' } })
  }
  if (url.pathname.endsWith('/open-apis/im/v1/files')) return json({ code: 0, data: { file_key: 'fk_1' } })
  if (url.pathname.endsWith('/open-apis/im/v1/images')) return json({ code: 0, data: { image_key: 'ik_1' } })
  if (url.pathname.includes('/resources/')) return { status: 200, ok: true, headers: {}, body: Buffer.from('BYTES') }
  throw new Error(`unexpected request: ${req.method} ${req.url}`)
}
setTransportForTest(fakePlatform)

// ── fake WebSocket ──

const sockets = []
class FakeSocket {
  constructor(url) {
    this.url = url
    this.listeners = new Map()
    sockets.push(this)
  }
  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), fn])
  }
  emit(type, event) {
    for (const fn of [...(this.listeners.get(type) || [])]) fn(event)
  }
  send() {}
  close() {
    this.emit('close', {})
  }
  open() {
    this.emit('open', {})
  }
  message(data) {
    this.emit('message', { data })
  }
}
setWsFactoryForTest((url) => new FakeSocket(url))
setSleepForTest(async () => {})

// ── stub host bridge ──

const services = new Map()
const tools = new Map()
const hostCalls = []
async function hostCall(name, args) {
  hostCalls.push({ name, args })
  if (name === 'setPluginConfig') {
    writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true, replyProgress: 'chat', ...(args?.patch || {}) }), 'utf8')
    return { ok: true }
  }
  if (name === 'getPluginConfig') return { enabled: true, replyProgress: 'chat' }
  if (name === 'ensureSessionDir') {
    return { sessionId: args.sessionId, absolutePath: join(root, 'sessions', args.sessionId), relativeDir: 'sessions/x' }
  }
  if (name === 'agentRun') return { ok: true, value: {} }
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: true } }
  throw new Error(`unexpected host call: ${name}`)
}
const bridge = {
  dataRoot: root,
  host: { call: hostCall },
  registerService: (name, fn) => services.set(name, fn),
  registerTool: (name, fn) => tools.set(name, fn),
  onLifecycle: () => {},
  onAgentSettled: () => {},
}
register(bridge)
const callService = (name, args) => services.get(name)(args)

// ── 1. connections came up per brand ──

await check('each bot handshakes with the API host of its own brand', async () => {
  await callService('setDataRoot', { root })
  await waitFor(() => requests.filter((r) => r.path === '/callback/ws/endpoint').length >= 3, 'ws endpoint handshakes')
  await settle(10)
  const ws = requests.filter((r) => r.path === '/callback/ws/endpoint')
  const byApp = new Map(ws.map((r) => [r.appId, r.host]))
  assert.equal(byApp.get('cli_lark'), 'open.larksuite.com', 'lark bot bootstraps on the larksuite host')
  assert.equal(byApp.get('cli_feishu'), 'open.feishu.cn', 'feishu bot bootstraps on the feishu host')
  assert.equal(byApp.get('cli_legacy'), 'open.feishu.cn', 'a pre-merge record (no brand) stays feishu')
})

await check('each socket dials the server-provided URL host of its own brand', async () => {
  await waitFor(() => sockets.length >= 3, 'sockets')
  for (const s of sockets) if (!s.opened) s.open()
  await settle(10)
  const hostFor = (appId) => {
    const s = sockets.find((x) => x.url.includes(`device_id=${appId}`))
    assert.ok(s, `socket for ${appId}`)
    return new URL(s.url).host
  }
  assert.equal(hostFor('cli_lark'), 'open.larksuite.com', 'lark socket host')
  assert.equal(hostFor('cli_feishu'), 'open.feishu.cn', 'feishu socket host')
  assert.equal(hostFor('cli_legacy'), 'open.feishu.cn', 'legacy socket host')
})

// ── helper: run one phase and assert every request hit the expected host ──

function phase() {
  const mark = requests.length
  return () => requests.slice(mark)
}
function assertHosts(list, host, what) {
  assert.ok(list.length > 0, `${what}: no request happened`)
  for (const r of list) assert.equal(r.host, host, `${what}: ${r.path} went to ${r.host}`)
}

// ── 2. lark bot: token / bot info / inbound resource / send / upload ──

const larkRoom = 'b-lark|chat:oc_lark'
const larkSession = sessionIdForPeer(larkRoom, 'lark')
assert.match(larkSession, /^plugin_sess_lark_[0-9a-f]{16}$/, 'lark session id carries the lark prefix')

await check('lark bot: testConnection uses only larksuite hosts', async () => {
  const seen = phase()
  const info = await callService('testConnection', { id: 'b-lark' })
  assert.equal(info.brand, 'lark', 'testConnection reports the stored brand')
  const urls = seen()
  assertHosts(urls, 'open.larksuite.com', 'lark testConnection')
  assert.ok(urls.some((r) => r.path.endsWith('/tenant_access_token/internal')), 'tenant token hit')
  assert.ok(urls.some((r) => r.path.endsWith('/open-apis/bot/v3/info')), 'bot info hit')
})

await check('lark bot: inbound image download uses the larksuite resource host', async () => {
  const seen = phase()
  const sock = sockets.find((s) => s.url.includes('device_id=cli_lark'))
  const body = {
    header: { event_id: 'ev_lark_1', event_type: 'im.message.receive_v1', create_time: String(Date.now()) },
    event: {
      sender: { sender_id: { open_id: 'ou_user' }, sender_type: 'user' },
      message: {
        message_id: 'om_lark_1', chat_id: 'oc_lark', chat_type: 'p2p', message_type: 'image',
        content: JSON.stringify({ image_key: 'ik_in_1' }), create_time: String(Date.now()),
      },
    },
  }
  sock.message(encodeFrame({ seqId: 1, logId: 2, service: 1, method: 1, headers: [{ key: 'type', value: 'event' }], payload: Buffer.from(JSON.stringify(body), 'utf8') }))
  await waitFor(() => requests.some((r) => r.path.includes('/resources/')), 'resource download')
  const urls = seen()
  assertHosts(urls, 'open.larksuite.com', 'lark inbound')
  const resource = urls.find((r) => r.path.includes('/resources/'))
  assert.ok(resource, 'resource path captured')
  assert.equal(resource.query, '?type=image', 'resource type query')
})

await check('lark bot: the reply path sends on the larksuite message host', async () => {
  const seen = phase()
  const pi = { on: (n, fn) => ((pi.hooks[n] = [...(pi.hooks[n] || []), fn]), undefined), hooks: {} }
  const api = {
    slug: 'feishu-channel', dataDir, dataRoot: root, sessionId: larkSession,
    hostCall: (n, a) => hostCall(n, a), log: () => {},
  }
  for (const fn of createPiExtensions(api).agentHooks) fn(pi)
  const fire = async (name, event) => {
    for (const fn of pi.hooks[name] || []) await fn(event)
  }
  await fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '你好' }] } })
  await fire('agent_settled', {})
  await settle(10)
  const urls = seen()
  assertHosts(urls, 'open.larksuite.com', 'lark reply')
  assert.ok(urls.some((r) => r.path.endsWith('/open-apis/im/v1/messages')), 'message send hit')
})

await check('lark bot: send-file uploads and sends on larksuite hosts', async () => {
  // The tool resolves the chat from the session record written by the inbound run.
  writeSession(dataDir, larkSession, { botId: 'b-lark', peerId: 'chat:oc_lark', chatId: 'oc_lark', chatType: 'p2p', roomKey: larkRoom })
  const file = join(root, 'note.txt')
  writeFileSync(file, 'hello', 'utf8')
  const seen = phase()
  const res = await tools.get('send-file')({ path: file, caption: '' }, { sessionId: larkSession })
  await settle(5)
  assert.equal(res.sent, true, 'file sent')
  const urls = seen()
  assertHosts(urls, 'open.larksuite.com', 'lark send-file')
  assert.ok(urls.some((r) => r.path.endsWith('/open-apis/im/v1/files')), 'upload hit')
  assert.ok(urls.some((r) => r.path.endsWith('/open-apis/im/v1/messages')), 'send hit')
})

// ── 3. feishu bot: the same seams must stay on the feishu host ──

await check('feishu bot: testConnection + send stay on the feishu host', async () => {
  const seen = phase()
  await callService('testConnection', { id: 'b-feishu' })
  const feishuRoom = 'b-feishu|chat:oc_feishu'
  const feishuSession = sessionIdForPeer(feishuRoom, 'feishu')
  writeSession(dataDir, feishuSession, { botId: 'b-feishu', peerId: 'chat:oc_feishu', chatId: 'oc_feishu', chatType: 'p2p', roomKey: feishuRoom })
  const file = join(root, 'note2.txt')
  writeFileSync(file, 'hi', 'utf8')
  await tools.get('send-file')({ path: file }, { sessionId: feishuSession })
  await settle(5)
  assertHosts(seen(), 'open.feishu.cn', 'feishu phase')
})

// ── 4. no cross-brand leak anywhere in the whole run ──

await check('no captured URL ever mixed the two services', async () => {
  const expected = { cli_lark: 'open.larksuite.com', cli_feishu: 'open.feishu.cn', cli_legacy: 'open.feishu.cn' }
  for (const r of requests) {
    if (!r.appId || !expected[r.appId]) continue
    assert.equal(r.host, expected[r.appId], `request by ${r.appId} went to ${r.host} (${r.path})`)
  }
  for (const s of sockets) {
    const id = new URL(s.url).searchParams.get('device_id')
    assert.equal(new URL(s.url).host, expected[id], `socket for ${id}`)
  }
})

console.log(`brandRoutes.selfcheck: ${passed} passed, ${failed} failed`)
rmSync(root, { recursive: true, force: true })
process.exit(failed === 0 ? 0 : 1)
