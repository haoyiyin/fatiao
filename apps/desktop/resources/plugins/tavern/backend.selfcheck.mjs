// tavern/backend.selfcheck.mjs — runs the REAL pack backend over HTTP.
//
// The pack is copied to a temp dir (so the repo's pack dir is never written),
// then backend.js is imported with a stub bridge: the config file, the data
// root, the LLM host port and the lifecycle are all driven by the test, and
// everything else (server.js / library.js / chats.js / settings.js / llm.js /
// core/*) is the shipped code. A local mock OpenAI-compatible endpoint proves
// the streaming path; a host.call stub proves the 'fatiao' path.
//
// HTTP client policy: this test deliberately takes the listener under test down
// and back up (restart / failed port switch / disable / before-quit), and the
// pack destroys its sockets on the way down by design (server.js close(), so a
// restart cannot be held open by a stream — config M-3/M-4). Node's
// process-global `fetch` pool (undici 6.23 on node 22) can still hold the
// just-destroyed keep-alive socket for that origin, so the FIRST request after
// a teardown may be dispatched onto it and die with `SocketError: other side
// closed`. That is a client-side connection-reuse race, not a pack defect, and
// undici does not retry where browsers do — so `fetchResilient` re-issues that
// exact case once (see its comment) and `listenerAccepts` asserts the product's
// own readiness claim on a fresh connection.
//
// Run: node apps/desktop/resources/plugins/tavern/backend.selfcheck.mjs

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, request } from 'node:http'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const PACK_DIR = dirname(fileURLToPath(import.meta.url))
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
  'base64',
)

let passed = 0
function ok(cond, label) {
  assert.ok(cond, label)
  passed += 1
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port
      srv.close(() => resolve(port))
    })
    srv.on('error', reject)
  })
}

/** Raw request so a foreign Origin header survives (undici may drop it). */
function rawRequest(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let body = ''
      res.on('data', (chunk) => {
        body += chunk
      })
      res.on('end', () => resolve({ status: res.statusCode, body }))
    })
    req.on('error', reject)
    req.end()
  })
}

/**
 * Does 127.0.0.1:<port> accept a TCP connection RIGHT NOW? Used immediately
 * after the pack reports a failed port switch "restored" the old port. `sync()`
 * only returns once its own 'listening' event fired, so the listening socket is
 * already bound at this point and the kernel completes the handshake on its
 * own — this is a strict one-shot probe, not a wait, so a pack that reports
 * "running" without a bound socket (or that never puts the old port back)
 * fails this instead of being covered up by a retry loop.
 */
function listenerAccepts(port, timeoutMs = 1000) {
  return new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port })
    const settle = (accepted) => {
      socket.destroy()
      resolve(accepted)
    }
    socket.once('connect', () => settle(true))
    socket.once('error', () => settle(false))
    socket.setTimeout(timeoutMs, () => settle(false))
  })
}

/**
 * A connection-level failure that arrived before any response byte, i.e. the
 * socket died under the request (undici's `SocketError: other side closed`,
 * `ECONNRESET`, `EPIPE`). Deliberately NOT ECONNREFUSED (nothing listening) and
 * NOT a timeout: those are real failures this test must not paper over.
 */
function isDeadConnectionError(err) {
  const cause = err && err.cause ? err.cause : err
  const code = cause && cause.code
  return err instanceof TypeError && (code === 'UND_ERR_SOCKET' || code === 'ECONNRESET' || code === 'EPIPE')
}

/**
 * `fetch` that re-issues the request ONCE when the connection died under it —
 * exactly the transient measured above: the harness restarts the listener and
 * the process-global undici pool still points at the socket the pack just
 * destroyed, so the first request after a teardown can fail before it is sent.
 * This cannot turn a pack bug green: the retry has to be answered by the pack
 * (a pack that is down, hung or erroring fails both attempts), and every
 * assertion on the response is unchanged. Browsers do the same for a reused
 * connection; undici does not.
 */
async function fetchResilient(url, init) {
  try {
    return await fetch(url, init)
  } catch (err) {
    if (!isDeadConnectionError(err)) throw err
    return await fetch(url, init)
  }
}

async function json(port, method, path, body) {
  const res = await fetchResilient(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let payload = null
  try {
    payload = JSON.parse(text)
  } catch {
    payload = null
  }
  return { status: res.status, payload, text, headers: res.headers }
}

async function ndjson(port, path, body) {
  const res = await fetchResilient(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l))
}

/** One mock OpenAI-compatible chat completion (SSE), with failure switches. */
function startMockLlm() {
  const seen = { auth: null, body: null }
  const state = { fail: false, cut: false, hang: false }
  return new Promise((resolve) => {
    const srv = createServer((req, res) => {
      let raw = ''
      req.on('data', (c) => {
        raw += c
      })
      req.on('end', () => {
        seen.auth = req.headers.authorization || null
        try {
          seen.body = JSON.parse(raw)
        } catch {
          seen.body = null
        }
        if (state.fail) {
          res.writeHead(500, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: 'boom from upstream' } }))
          return
        }
        if (state.hang) {
          // Slow upstream: the reply arrives long after any teardown budget.
          setTimeout(() => {
            try {
              res.writeHead(200, { 'content-type': 'application/json' })
              res.end(JSON.stringify({ choices: [{ message: { content: 'late' } }] }))
            } catch {
              /* socket gone */
            }
          }, 5000)
          return
        }
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '哼' } }] })}\n\n`)
        if (state.cut) {
          setTimeout(() => res.destroy(), 20)
          return
        }
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '。' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    srv.listen(0, '127.0.0.1', () => resolve({ srv, port: srv.address().port, seen, state }))
  })
}

const tmp = mkdtempSync(join(tmpdir(), 'tavern-selfcheck-'))
const packCopy = join(tmp, 'pack')
const dataRoot = join(tmp, 'data')
mkdirSync(dataRoot, { recursive: true })
cpSync(PACK_DIR, packCopy, {
  recursive: true,
  filter: (src) => !src.endsWith('.selfcheck.mjs') && !src.endsWith('config.json'),
})

const services = new Map()
let hostImpl = async () => ({ ok: false, code: 'E_NOT_WIRED', message: 'no host in selfcheck' })
const lifecycles = []
const bridge = {
  slug: 'tavern',
  dataRoot,
  registerService: (name, fn) => services.set(name, fn),
  registerTool: () => {
    throw new Error('tavern must not register agent tools')
  },
  registerIpcChannel: () => {
    throw new Error('tavern must not register ipc channels')
  },
  onLifecycle: (fn) => lifecycles.push(fn),
  require: async () => {
    throw new Error('no electron in selfcheck')
  },
  host: { call: (name, args) => hostImpl(name, args) },
}

process.env.FATIAO_DATA_ROOT = dataRoot

const cfgFile = join(packCopy, 'config.json')
function writeConfig(cfg) {
  writeFileSync(cfgFile, JSON.stringify(cfg, null, 2))
}

const tavernPort = await freePort()
const mock = await startMockLlm()
let dispose = null

try {
  const mod = await import(pathToFileURL(join(packCopy, 'backend.js')).href)
  dispose = mod.register(bridge)

  for (const name of ['status', 'sync', 'restart', 'openExternal', 'setDataRoot']) {
    ok(typeof services.get(name) === 'function', `service registered: ${name}`)
  }
  ok(lifecycles.length === 1, 'one lifecycle handler registered')

  // ── disabled start ────────────────────────────────────────────────────────
  writeConfig({ enabled: false, port: tavernPort })
  let st = await services.get('sync')()
  ok(st.enabled === false && st.running === false, 'disabled: server stays down')

  // ── enabled start ─────────────────────────────────────────────────────────
  writeConfig({ enabled: true, port: tavernPort })
  st = await services.get('sync')()
  ok(st.running === true, `enabled: server is running (${st.error || ''})`)
  ok(st.url === `http://127.0.0.1:${tavernPort}`, 'status url')
  ok(st.stats && st.stats.cards === 0, 'status carries stats')

  const page = await fetch(`${st.url}/`)
  const html = await page.text()
  ok(page.status === 200 && html.includes('<!doctype html'), 'page served')
  ok(html.includes('/app.js') && html.includes('/styles.css'), 'page references assets')
  const css = await fetch(`${st.url}/styles.css`)
  ok(css.status === 200 && (css.headers.get('content-type') || '').includes('text/css'), 'css served')
  const js = await fetch(`${st.url}/app.js`)
  ok(js.status === 200, 'app.js served')

  let stateRes = await json(tavernPort, 'GET', '/api/state')
  ok(stateRes.status === 200 && Array.isArray(stateRes.payload.cards) && Array.isArray(stateRes.payload.chats), 'state API')
  ok(stateRes.payload.settings.source === 'fatiao', 'default model source is fatiao')

  // ── cards ─────────────────────────────────────────────────────────────────
  const created = await json(tavernPort, 'POST', '/api/cards', {
    name: '测试角色',
    card: { name: '测试角色', description: '一把剑', first_mes: '你好。', alternate_greetings: ['夜晚好。'] },
  })
  ok(created.status === 200 && created.payload.id, 'card created')
  const cardId = created.payload.id

  const imported = await fetch(`http://127.0.0.1:${tavernPort}/api/cards/import?filename=hero.json`, {
    method: 'POST',
    body: JSON.stringify({ name: '英雄', description: '来自文件' }),
  })
  const importedJson = await imported.json()
  ok(imported.status === 200 && importedJson.kind === 'card' && importedJson.name === '英雄', 'card imported from JSON bytes')

  const avatarPost = await fetch(`http://127.0.0.1:${tavernPort}/api/cards/${cardId}/avatar`, { method: 'POST', body: PNG_1PX })
  ok(avatarPost.status === 200, 'avatar uploaded')
  const avatarGet = await fetch(`http://127.0.0.1:${tavernPort}/api/cards/${cardId}/avatar`)
  ok(avatarGet.status === 200 && (avatarGet.headers.get('content-type') || '').includes('image/png'), 'avatar served')
  const avatarBytes = Buffer.from(await avatarGet.arrayBuffer())
  ok(avatarBytes.subarray(0, 8).equals(PNG_1PX.subarray(0, 8)), 'avatar bytes round-trip')

  const exportRes = await fetch(`http://127.0.0.1:${tavernPort}/api/cards/${cardId}/export?format=png`)
  const exportBytes = Buffer.from(await exportRes.arrayBuffer())
  ok(exportRes.status === 200 && exportBytes.subarray(0, 8).equals(PNG_1PX.subarray(0, 8)), 'card exports as PNG')
  ok((exportRes.headers.get('content-disposition') || '').includes('attachment'), 'export is a download')

  // ── worlds ────────────────────────────────────────────────────────────────
  const worldRes = await json(tavernPort, 'POST', '/api/worlds', {
    name: '龙之书',
    book: { name: '龙之书', entries: [{ uid: 1, key: ['龙'], content: '龙很古老。' }] },
  })
  ok(worldRes.status === 200 && worldRes.payload.id, 'world saved')

  // ── chats + custom (streaming) LLM ────────────────────────────────────────
  const chatRes = await json(tavernPort, 'POST', '/api/chats', { cardId, greetingIndex: 1 })
  ok(chatRes.status === 200 && chatRes.payload.id, 'chat created')
  const chatId = chatRes.payload.id
  ok(chatRes.payload.messages.length === 1 && chatRes.payload.messages[0].content === '夜晚好。', 'greeting index honoured')

  const settingsPut = await json(tavernPort, 'PUT', '/api/settings', {
    source: 'custom',
    baseUrl: `http://127.0.0.1:${mock.port}/v1`,
    apiKey: 'test-key',
    model: 'mock-model',
    maxTokens: 128,
  })
  ok(settingsPut.status === 200 && settingsPut.payload.hasKey === true, 'settings saved, key masked')
  ok(settingsPut.payload.apiKey === '', 'api key never echoed')

  let frames = await ndjson(tavernPort, `/api/chats/${chatId}/send`, { mode: 'chat', text: '你好' })
  ok(frames.some((f) => f.t === 'delta' && f.text === '哼'), 'custom LLM streams deltas')
  ok(frames.length && frames[frames.length - 1].t === 'done', 'stream ends with done')
  ok(mock.seen.auth === 'Bearer test-key', 'api key sent upstream')
  ok(mock.seen.body && mock.seen.body.stream === true && mock.seen.body.model === 'mock-model', 'upstream payload shape')
  ok(
    mock.seen.body.messages.some((m) => m.role === 'system') && mock.seen.body.messages.some((m) => m.role === 'user'),
    'upstream carries system+user turns',
  )

  let chat = (await json(tavernPort, 'GET', `/api/chats/${chatId}`)).payload
  ok(chat.messages.length === 3 && chat.messages[2].role === 'assistant' && chat.messages[2].content === '哼。', 'reply persisted')

  // regenerate: trailing assistant turn is replaced, not appended
  frames = await ndjson(tavernPort, `/api/chats/${chatId}/send`, { mode: 'regenerate' })
  ok(frames.some((f) => f.t === 'done'), 'regenerate succeeds')
  chat = (await json(tavernPort, 'GET', `/api/chats/${chatId}`)).payload
  ok(chat.messages.length === 3 && chat.messages[1].role === 'user', 'regenerate replaces the assistant turn')

  // continue: no new user message appended
  frames = await ndjson(tavernPort, `/api/chats/${chatId}/send`, { mode: 'continue' })
  ok(frames.some((f) => f.t === 'done'), 'continue succeeds')
  chat = (await json(tavernPort, 'GET', `/api/chats/${chatId}`)).payload
  ok(chat.messages.length === 4 && chat.messages[3].role === 'assistant', 'continue appends only the assistant turn')

  // ── fatiao host LLM path ──────────────────────────────────────────────────
  let hostCalls = 0
  hostImpl = async (name, args) => {
    hostCalls += 1
    ok(name === 'completeOnce', 'host port is completeOnce')
    ok(typeof args.system === 'string' && typeof args.user === 'string', 'host port takes system+user')
    ok(args.user.includes('测试角色: 夜晚好。') && args.user.includes('User: 在吗'), 'host transcript labels character and user turns')
    return { ok: true, text: '发条回复' }
  }
  await json(tavernPort, 'PUT', '/api/settings', { source: 'fatiao' })
  frames = await ndjson(tavernPort, `/api/chats/${chatId}/send`, { mode: 'chat', text: '在吗' })
  ok(hostCalls === 1, 'fatiao source calls the host port')
  ok(frames.some((f) => f.t === 'delta' && f.text === '发条回复') && frames[frames.length - 1].t === 'done', 'fatiao reply streamed as one delta')
  chat = (await json(tavernPort, 'GET', `/api/chats/${chatId}`)).payload
  ok(chat.messages[chat.messages.length - 1].content === '发条回复', 'fatiao reply persisted')

  // host port failure surfaces as an error frame
  hostImpl = async () => ({ ok: false, code: 'E_NOT_WIRED' })
  frames = await ndjson(tavernPort, `/api/chats/${chatId}/send`, { mode: 'chat', text: '在吗' })
  ok(frames[frames.length - 1].t === 'error', 'host failure becomes an error frame')

  // ── regenerate must never destroy history (user-simulation H1/H2) ────────
  const freshRes = await json(tavernPort, 'POST', '/api/chats', { cardId, greetingIndex: 0 })
  const freshId = freshRes.payload.id
  ok(freshRes.payload.messages.length === 1 && freshRes.payload.messages[0].role === 'assistant', 'fresh chat holds only a greeting')

  const badRegen = await json(tavernPort, 'POST', `/api/chats/${freshId}/send`, { mode: 'regenerate' })
  ok(badRegen.status === 400, 'regenerate without a user turn is rejected')
  let freshChat = (await json(tavernPort, 'GET', `/api/chats/${freshId}`)).payload
  ok(freshChat.messages.length === 1 && freshChat.messages[0].content === '你好。', 'rejected regenerate keeps the greeting')

  // Establish one real turn, then fail the next regenerate upstream.
  await json(tavernPort, 'PUT', '/api/settings', { source: 'custom' })
  mock.state.fail = false
  let frames2 = await ndjson(tavernPort, `/api/chats/${freshId}/send`, { mode: 'chat', text: '在吗' })
  ok(frames2[frames2.length - 1].t === 'done', 'turn before the failing regenerate succeeded')
  freshChat = (await json(tavernPort, 'GET', `/api/chats/${freshId}`)).payload
  const before = freshChat.messages.length
  mock.state.fail = true
  frames2 = await ndjson(tavernPort, `/api/chats/${freshId}/send`, { mode: 'regenerate' })
  ok(frames2[frames2.length - 1].t === 'error', 'failed regenerate reports an error')
  freshChat = (await json(tavernPort, 'GET', `/api/chats/${freshId}`)).payload
  ok(freshChat.messages.length === before && freshChat.messages[before - 1].role === 'assistant', 'failed regenerate keeps the previous reply')

  // A mid-stream cut keeps the partial reply and warns (chat M2 / RB-5).
  mock.state.fail = false
  mock.state.cut = true
  frames2 = await ndjson(tavernPort, `/api/chats/${freshId}/send`, { mode: 'chat', text: '断流' })
  const cutDone = frames2[frames2.length - 1]
  ok(cutDone.t === 'done' && /不完整/.test(cutDone.warning || ''), 'mid-stream cut ends with a partial + warning')
  freshChat = (await json(tavernPort, 'GET', `/api/chats/${freshId}`)).payload
  ok(freshChat.messages[freshChat.messages.length - 1].content === '哼', 'partial reply is persisted')
  mock.state.cut = false

  // ── 404 for a missing chat ───────────────────────────────────────────────
  const missing = await json(tavernPort, 'GET', '/api/chats/nope')
  ok(missing.status === 404, 'missing chat answers 404')

  // ── host header must be loopback (anti DNS-rebinding) ────────────────────
  const badHost = await rawRequest(tavernPort, 'GET', '/api/state', { host: 'evil.example' })
  ok(badHost.status === 403, 'foreign Host header rejected')

  // ── origin rejection ──────────────────────────────────────────────────────
  const raw = await rawRequest(tavernPort, 'GET', '/api/state', { origin: 'http://evil.example' })
  ok(raw.status === 403, 'cross-origin api call rejected')

  // ── card delete removes its chats ─────────────────────────────────────────
  const del = await json(tavernPort, 'DELETE', `/api/cards/${cardId}`)
  ok(del.status === 200 && del.payload.chatsRemoved === 2, 'deleting a card removes all of its chats')
  const chatsAfter = await json(tavernPort, 'GET', '/api/chats')
  ok(chatsAfter.payload.chats.length === 0, 'chat list empty after card delete')

  // ── restart + disable ─────────────────────────────────────────────────────
  st = await services.get('restart')()
  ok(st.running === true, 'restart keeps serving')

  // A switch to an occupied port must NOT kill the live server (config M-2).
  const occupied = await freePort()
  const blocker2 = createServer()
  await new Promise((resolve) => blocker2.listen(occupied, '127.0.0.1', resolve))
  writeConfig({ enabled: true, port: occupied })
  st = await services.get('sync')()
  ok(st.running === true && st.url === `http://127.0.0.1:${tavernPort}`, 'occupied switch keeps the old port')
  ok(/已恢复到原端口/.test(st.error || ''), 'occupied switch reports the restore')
  // Assert the claim on a fresh connection before any pooled client speaks for
  // the server: a failed switch must leave a REAL listener behind.
  ok(await listenerAccepts(tavernPort), 'restored port accepts a fresh connection')
  const stillUp = await json(tavernPort, 'GET', '/api/state')
  ok(stillUp.status === 200, 'old port still serves after a failed switch')
  await new Promise((resolve) => blocker2.close(resolve))
  writeConfig({ enabled: true, port: tavernPort })

  writeConfig({ enabled: false, port: tavernPort })
  st = await services.get('sync')()
  ok(st.running === false, 'disable stops the server')
  let refused = false
  try {
    await fetch(`http://127.0.0.1:${tavernPort}/api/state`)
  } catch {
    refused = true
  }
  ok(refused, 'disabled server refuses connections')

  let openFailed = false
  try {
    await services.get('openExternal')()
  } catch (e) {
    openFailed = /还没有开启/.test(String(e && e.message))
  }
  ok(openFailed, 'openExternal fails closed while disabled')

  // ── port conflict is reported, not thrown ─────────────────────────────────
  const blocker = createServer()
  await new Promise((resolve) => blocker.listen(tavernPort, '127.0.0.1', resolve))
  writeConfig({ enabled: true, port: tavernPort })
  st = await services.get('sync')()
  ok(st.running === false && /端口被占用/.test(st.error), 'port conflict reported in status')
  await new Promise((resolve) => blocker.close(resolve))

  writeConfig({ enabled: true, port: tavernPort })
  st = await services.get('sync')()
  ok(st.running === true, 'recovers once the port is free')

  // ── lifecycle: before-quit stops, app-ready restarts ──────────────────────
  await lifecycles[0]({ type: 'before-quit' })
  ok((await services.get('status')()).running === false, 'before-quit stops the server')
  await lifecycles[0]({ type: 'app-ready' })
  ok((await services.get('status')()).running === true, 'app-ready restarts it')

  // An in-flight generation must not hold teardown for minutes (config M-3/M-4).
  mock.state.hang = true
  const hanging = fetchResilient(`http://127.0.0.1:${tavernPort}/api/chats/${chatId}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'chat', text: '慢' }),
  }).catch(() => 'aborted')
  await new Promise((r) => setTimeout(r, 300))
  const quitStarted = Date.now()
  await lifecycles[0]({ type: 'before-quit' })
  const quitMs = Date.now() - quitStarted
  ok(quitMs < 3000, `before-quit resolves while a generation is in flight (${quitMs}ms)`)
  ok((await services.get('status')()).running === false, 'before-quit stopped the streaming server')
  void hanging
  mock.state.hang = false
  await lifecycles[0]({ type: 'app-ready' })
  ok((await services.get('status')()).running === true, 'app-ready after the streaming quit restarts')

  // ── disposer stops the socket ─────────────────────────────────────────────
  await dispose()
  dispose = null
  refused = false
  try {
    await fetch(`http://127.0.0.1:${tavernPort}/api/state`)
  } catch {
    refused = true
  }
  ok(refused, 'disposer closes the socket')
} finally {
  if (dispose) {
    try {
      await dispose()
    } catch {
      /* ignore */
    }
  }
  try {
    mock.srv.closeAllConnections?.()
  } catch {
    /* ignore */
  }
  await new Promise((resolve) => mock.srv.close(resolve))
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`tavern backend selfcheck: ${passed} assertions passed`)
