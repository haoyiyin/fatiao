// drain.selfcheck.mjs — outbox drain contract for drain.js.
//
// Pure node, no network: http.js is driven by a scripted OpenAPI, and the store
// helpers point at a temp dir. This is the highest-risk logic in the channel (a
// wrong branch either loses a reply or spams it), so each rule the plan calls
// out has its own case: throttle ≠ attempt, partial sends re-queue only the
// tail, entries appended mid-drain survive, an undeliverable entry is consumed.
// Entries carry `sessionId` so the drain can read the passive window; a missing
// record falls back to an active message.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { clearTokenCache } from './openapi.js'
import { addBot, readBots, updateBot } from './bots.js'
import { createDrainer } from './drain.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { readSession, writeSession } from './sessionmap.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const dir = mkdtempSync(join(tmpdir(), 'fatiao-qq-drain-'))
mkdirSync(dir, { recursive: true })
const bot = addBot(dir, { label: 'A', appId: 'APP-D', appSecret: 'SEC-D' })
const PEER = 'u:PEER-D'
const SESSION = 'plugin_sess_qq_drain'
writeSession(dir, SESSION, { sessionId: SESSION, botId: bot.id, peerId: PEER, scope: 'c2c', lastMsgId: '', lastInboundAt: 0 })

let script = () => ({ status: 200, body: { id: 'OK' } })
let sent = []
setTransportForTest(async (req) => {
  const url = String(req.url)
  if (url.endsWith('/app/getAppAccessToken')) {
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ access_token: 'TOK', expires_in: '7200' })) }
  }
  const body = (() => {
    try {
      return JSON.parse(String(req.body))
    } catch {
      return {}
    }
  })()
  if (url.endsWith('/files')) {
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ file_info: 'FINFO', ttl: 300 })) }
  }
  if (/\/messages$/.test(url)) sent.push(body)
  const r = script(body, url)
  return { status: r.status, headers: {}, ok: r.status < 400, body: Buffer.from(JSON.stringify(r.body ?? {})) }
})

let state = { bots: {} }
const drainer = createDrainer({
  dataDir: () => dir,
  config: () => ({ enabled: true, baseUrl: 'https://api.bot.qq.com' }),
  bots: {
    list: () => readBots(dir),
    find: (list, id) => list.find((b) => b.id === id) || null,
    ready: (b) => Boolean(b && b.enabled !== false && b.appId && b.appSecret),
    creds: (b, baseUrl) => ({ baseUrl, appId: b.appId, appSecret: b.appSecret, botAgent: '' }),
  },
  sessions: { read: (id) => readSession(dir, id) },
  state: {
    read: () => state,
    patchBot: (id, p) => {
      state = { ...state, bots: { ...state.bots, [id]: { ...(state.bots[id] || {}), ...p } } }
    },
  },
  outbox: { read: () => readOutbox(dir), write: (e) => writeOutbox(dir, e) },
  sleep: () => Promise.resolve(),
  log: () => {},
})

function reset() {
  clearTokenCache()
  sent = []
  state = { bots: {} }
  script = () => ({ status: 200, body: { id: 'OK' } })
  writeOutbox(dir, [])
}

const entry = (over = {}) => ({ kind: 'text', botId: bot.id, peer: PEER, sessionId: SESSION, text: '补发', ts: Date.now(), attempts: 0, ...over })

await check('a successful send clears the entry', async () => {
  reset()
  writeOutbox(dir, [entry()])
  const n = await drainer.drain()
  assert.equal(n, 1)
  assert.deepEqual(readOutbox(dir), [])
  assert.equal(sent.at(-1).content, '补发')
})

await check('a rate limit keeps the entry and does not count as an attempt', async () => {
  reset()
  script = () => ({ status: 200, body: { code: 40034100, message: '主动消息发送超过频控限制' } })
  writeOutbox(dir, [entry()])
  const n = await drainer.drain()
  assert.equal(n, 0)
  const kept = readOutbox(dir)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].attempts, 0, 'throttling is not the entry’s fault')
  assert.ok(
    state.bots[bot.id].rateLimitedUntil > Date.now(),
    'the cooldown is parked on the bot that hit the limit',
  )

  const before = sent.length
  assert.equal(await drainer.drain(), 0, 'a second drain inside the cooldown does nothing')
  assert.equal(sent.length, before)
})

await check('a rate-limited bot does not stall another bot’s queue', async () => {
  reset()
  const other = addBot(dir, { label: 'B', appId: 'APP-E', appSecret: 'SEC-E' })
  script = (_body, url) =>
    String(url).includes('/users/PEER-D/') ? { status: 200, body: { code: 40034100, message: '频控' } } : { status: 200, body: { id: 'OK' } }
  const aEntry = entry({ ts: Date.now() })
  const bEntry = entry({ botId: other.id, peer: 'u:PEER-E', text: 'B 的补发', ts: Date.now() + 1 })

  // (1) A is already cooling down (persisted per bot by an earlier drain).
  state = { bots: { [bot.id]: { rateLimitedUntil: Date.now() + 60_000 } } }
  writeOutbox(dir, [aEntry, bEntry])
  assert.equal(await drainer.drain(), 1, 'the unthrottled bot must still deliver')
  assert.equal(sent.at(-1).content, 'B 的补发')

  // (2) No cooldown yet: this drain takes the 40034100 for A mid-loop and must
  // still finish B's entry (the pre-fix code parked ALL bots for 3 minutes).
  sent = []
  state = { bots: {} }
  writeOutbox(dir, [aEntry, bEntry])
  assert.equal(await drainer.drain(), 1, 'B must be delivered even when A is throttled during the same drain')
  // A's entry burned its bounded retries (4 requests), B's exactly one.
  assert.equal(sent.filter((b) => b.content === 'B 的补发').length, 1, 'B is delivered once')
  assert.ok(
    sent.some((b) => b.content === '补发'),
    'A’s own send was attempted (and throttled) before B was reached',
  )
  assert.deepEqual(
    readOutbox(dir).map((e) => e.text),
    ['补发'],
    'only the throttled bot’s entry stays queued',
  )
})

await check('a terminal failure ages the entry and surfaces the reason', async () => {
  reset()
  script = () => ({ status: 200, body: { code: 40054004, message: '无好友关系' } })
  writeOutbox(dir, [entry()])
  await drainer.drain()
  const kept = readOutbox(dir)
  assert.equal(kept[0].attempts, 1)
  assert.ok(kept[0].lastError.includes('好友'), 'the reason is kept for the UI')
  assert.ok(state.bots[bot.id].lastError.length > 0)
})

await check('an entry is abandoned after the attempt ceiling', async () => {
  reset()
  script = () => ({ status: 200, body: { code: 40054004, message: '无好友关系' } })
  writeOutbox(dir, [entry({ attempts: 20 })])
  await drainer.drain()
  assert.deepEqual(readOutbox(dir), [])
})

await check('a partially delivered reply re-queues only the tail', async () => {
  reset()
  // The pack clamps chunkChars to >= 200, so the fixture is 200 + a tail.
  updateBot(dir, bot.id, { chunkChars: 200 })
  const tail = 'b'.repeat(50)
  const full = 'a'.repeat(199) + ' ' + tail
  let calls = 0
  script = (body) => {
    calls++
    if (calls === 2) return { status: 200, body: { code: 40054007, message: '消息长度超限' } }
    return { status: 200, body: { id: 'OK' } }
  }
  writeOutbox(dir, [entry({ text: full, chunkDelayMs: 0 })])
  await drainer.drain()
  const kept = readOutbox(dir)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].text, tail, 'only the undelivered tail stays queued')
  assert.equal(kept[0].attempts, 1)
  updateBot(dir, bot.id, { chunkChars: 1500 })
})

await check('identical tail chunks are never collapsed onto one entry', async () => {
  reset()
  updateBot(dir, bot.id, { chunkChars: 200 })
  const text = 'A'.repeat(600) // three IDENTICAL chunks at 200 chars each
  script = () => ({ status: 200, body: { code: 40054007, message: '消息长度超限' } })
  writeOutbox(dir, [entry({ text, chunkDelayMs: 0 })])
  await drainer.drain()
  const kept = readOutbox(dir)
  assert.equal(kept.length, 1)
  assert.equal(kept[0].text, text, 'the whole unsent tail survives (equal chunk texts must not share one entry key)')
  updateBot(dir, bot.id, { chunkChars: 1500 })
})

await check('entries appended while the drain is sending survive', async () => {
  reset()
  let appended = false
  script = () => {
    if (!appended) {
      appended = true
      // The pi-extension appends while we are mid-send.
      const list = readOutbox(dir)
      writeOutbox(dir, [...list, entry({ text: '后来加的', ts: Date.now() + 1000 })])
    }
    return { status: 200, body: { id: 'OK' } }
  }
  writeOutbox(dir, [entry({ text: '先发的' })])
  await drainer.drain()
  const kept = readOutbox(dir)
  assert.deepEqual(kept.map((e) => e.text), ['后来加的'], 'a blind snapshot write would have clobbered it')
})

await check('an entry whose bot is gone is consumed instead of blocking the queue', async () => {
  reset()
  writeOutbox(dir, [entry({ botId: 'bdead' }), entry({ ts: Date.now() + 1 })])
  await drainer.drain()
  assert.deepEqual(readOutbox(dir), [], 'the good entry was delivered, the orphan was consumed')
  assert.equal(sent.length, 1)
})

await check('a file entry is sent through the media path', async () => {
  reset()
  const filePath = join(dir, 'report.txt')
  const { writeFileSync } = await import('node:fs')
  writeFileSync(filePath, 'hi', 'utf8')
  writeOutbox(dir, [entry({ kind: 'file', path: filePath, caption: '给你' })])
  const n = await drainer.drain()
  assert.equal(n, 1)
  assert.equal(sent.at(-1).msg_type, 7)
  assert.equal(sent.at(-1).content, '给你')
})

rmSync(dir, { recursive: true, force: true })
setTransportForTest(null)

console.log(`\ndrain.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
