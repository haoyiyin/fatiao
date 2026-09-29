// telegram/drain.selfcheck.mjs — outbox drain contract for drain.js + outbox.js.
//
// Pure node, no network: the shared http.js transport is scripted. The rules here
// are the ones a channel cannot get wrong without losing a user's reply:
//   * a rate limit (429) is NOT an attempt — the entry keeps its attempt counter
//     and only the bot that hit it parks (per-bot cooldown), so another bot's
//     queue keeps draining
//   * a text entry that only partly went out keeps exactly the unsent chunks
//   * a deleted bot's entries are dropped instead of lingering for a day
//   * the drain re-reads the queue before writing (the extension may have appended)
//   * entries without a botId/peerKey are refused at enqueue time

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setTransportForTest } from './http.js'
import { OUTBOX_LIMITS, enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { createDrainer } from './drain.js'
import { peerKeyForChat } from './protocol.js'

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

const dir = mkdtempSync(join(tmpdir(), 'fatiao-tg-drain-'))
const peer = peerKeyForChat({ chatType: 'private', chatId: 777 })
const bot = { id: 'b1', enabled: true, chunkChars: 3500, chunkDelayMs: 0, maxFileMB: 25, secret: { token: '1:tok' } }

function json(value, status = 200) {
  return { status, headers: {}, ok: status < 400, body: Buffer.from(JSON.stringify(value)) }
}

const server = { calls: [], responses: [] }
setTransportForTest(async (req) => {
  const method = new RegExp('/bot[^/]+/([A-Za-z]+)$').exec(new URL(req.url).pathname)?.[1] || 'download'
  server.calls.push({ method, body: typeof req.body === 'string' ? JSON.parse(req.body) : null })
  const next = server.responses.shift()
  return typeof next === 'function' ? next(req) : next || json({ ok: true, result: { message_id: 1 } })
})

let botStates = {}
const settings = { enabled: true }
const bots = [
  { id: 'b1', enabled: true, secret: { token: '1:tok' } },
  { id: 'b2', enabled: true, secret: { token: '2:tok' } },
]

function makeDrainer() {
  return createDrainer({
    dataDir: () => dir,
    readConfig: () => ({ enabled: settings.enabled, baseUrl: 'https://api.telegram.test', replyProgress: 'chat' }),
    readBotState: (botId) => botStates[String(botId)] || { rateLimitedUntil: 0 },
    writeBotState: (botId, patch) => {
      const id = String(botId)
      botStates = { ...botStates, [id]: { ...(botStates[id] || {}), ...(patch || {}) } }
    },
    listBots: () => bots,
    rateLimitCooldownMs: 60_000,
    log: () => {},
    warn: () => {},
    describe: (e) => (e instanceof Error ? e.message : String(e)),
  })
}

function reset() {
  server.calls.length = 0
  server.responses.length = 0
  botStates = {}
  settings.enabled = true
  writeOutbox(dir, [])
}

await check('a queued text entry is delivered and removed', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '排队回复' })
  const drainer = makeDrainer()
  const delivered = await drainer.drain(bot)
  assert.equal(delivered, 1)
  assert.equal(readOutbox(dir).length, 0)
  const sent = server.calls.filter((c) => c.method === 'sendMessage')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].body.text, '排队回复')
  assert.equal(sent[0].body.chat_id, '777')
})

await check('entries for another bot are left alone', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: 'A 的' })
  enqueueOutbox(dir, { kind: 'text', botId: 'b2', peerKey: peer, text: 'B 的' })
  const drainer = makeDrainer()
  await drainer.drain(bot)
  const left = readOutbox(dir)
  assert.equal(left.length, 1)
  assert.equal(left[0].text, 'B 的')
  assert.equal(server.calls.filter((c) => c.method === 'sendMessage').length, 1)
})

await check('a 429 pauses the drain without burning an attempt', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '被限流' })
  // Two 429s: the sender retries once (after the API's own retry_after: 1s), then
  // surfaces the rate limit. The 1s keeps this selfcheck quick.
  const throttled = () => json({ ok: false, error_code: 429, description: 'too many', parameters: { retry_after: 1 } }, 429)
  server.responses.push(throttled, throttled)
  const drainer = makeDrainer()
  const delivered = await drainer.drain(bot)
  assert.equal(delivered, 0)
  const left = readOutbox(dir)
  assert.equal(left.length, 1)
  assert.equal(Number(left[0].attempts), 0, 'a rate limit is not an attempt')
  assert.ok((botStates.b1?.rateLimitedUntil || 0) > Date.now(), 'the cooldown is recorded for that bot only')
  // while the cooldown is active nothing is even attempted
  const before = server.calls.length
  await drainer.drain(bot)
  assert.equal(server.calls.length, before)
})

await check('a 429 parks only the bot that hit it (multi-bot isolation)', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: 'A 被限流' })
  enqueueOutbox(dir, { kind: 'text', botId: 'b2', peerKey: peer, text: 'B 不受影响' })
  const throttled = () => json({ ok: false, error_code: 429, description: 'too many', parameters: { retry_after: 1 } }, 429)
  server.responses.push(throttled, throttled)
  const drainer = makeDrainer()
  assert.equal(await drainer.drain(bot), 0, 'b1 is throttled')
  assert.ok((botStates.b1?.rateLimitedUntil || 0) > Date.now(), 'b1 got the cooldown')
  assert.equal(botStates.b2, undefined, 'b2 was never parked')
  // The other bot's queue drains in the same window — a shared cooldown would
  // leave both entries sitting until it expired.
  assert.equal(await drainer.drain(bots[1]), 1, "b2's entry is delivered")
  const left = readOutbox(dir)
  assert.equal(left.length, 1)
  assert.equal(left[0].text, 'A 被限流')
})

await check('retry_after is honoured (the send is retried once inside outbound)', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '先限流后成功' })
  server.responses.push(json({ ok: false, error_code: 429, description: 'slow down', parameters: { retry_after: 1 } }, 429))
  const drainer = makeDrainer()
  const delivered = await drainer.drain(bot)
  assert.equal(delivered, 1)
  assert.equal(readOutbox(dir).length, 0)
  assert.equal(server.calls.filter((c) => c.method === 'sendMessage').length, 2)
})

await check('a partial text failure keeps only the unsent chunks', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '第一段\n第二段' })
  // First chunk ok, second chunk permanently rejected (bot blocked).
  let n = 0
  const byCall = () => {
    n++
    return n === 1
      ? json({ ok: true, result: { message_id: 1 } })
      : json({ ok: false, error_code: 403, description: 'blocked' }, 403)
  }
  // One response PER REQUEST (the fake shifts one entry per call).
  server.responses.push(byCall, byCall)
  const drainer = makeDrainer()
  // A 4-char chunk limit splits '第一段\n第二段' into two sends.
  await drainer.drain({ ...bot, chunkChars: 4 })
  const left = readOutbox(dir)
  assert.equal(left.length, 1)
  assert.equal(left[0].text, '第二段', 'the delivered chunk is not queued again')
  assert.equal(Number(left[0].attempts), 1)
  assert.match(String(left[0].lastError), /blocked/)
})

await check('entries of a bot that no longer exists are dropped', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'gone', peerKey: peer, text: '孤儿' })
  const drainer = makeDrainer()
  await drainer.drain(bot)
  assert.equal(readOutbox(dir).length, 0)
  assert.equal(server.calls.length, 0)
})

await check('entries with an unusable peer key are dropped', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: 'garbage', text: '坏 key' })
  const drainer = makeDrainer()
  await drainer.drain(bot)
  assert.equal(readOutbox(dir).length, 0)
})

await check('an entry appended during the drain survives (read-merge-write)', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '第一条' })
  server.responses.push(() => {
    // The extension appends while the send is in flight.
    enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '并发追加' })
    return json({ ok: true, result: { message_id: 2 } })
  })
  const drainer = makeDrainer()
  await drainer.drain(bot)
  const left = readOutbox(dir)
  assert.equal(left.length, 1)
  assert.equal(left[0].text, '并发追加')
})

await check('a disabled channel or a disabled bot drains nothing', async () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: '不该发' })
  settings.enabled = false
  const drainer = makeDrainer()
  await drainer.drain(bot)
  assert.equal(readOutbox(dir).length, 1)
  settings.enabled = true
  await drainer.drain({ ...bot, enabled: false })
  assert.equal(readOutbox(dir).length, 1)
  assert.equal(server.calls.length, 0)
})

await check('queueDepth counts only this bot', () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: 'x' })
  enqueueOutbox(dir, { kind: 'text', botId: 'b2', peerKey: peer, text: 'y' })
  const drainer = makeDrainer()
  assert.equal(drainer.queueDepth('b1'), 1)
  assert.equal(drainer.queueDepth('b2'), 1)
})

// ── outbox.js guards (this copy differs from the WeChat pack: multi-bot keys) ──

await check('enqueue refuses an entry without botId or peerKey', () => {
  reset()
  enqueueOutbox(dir, { kind: 'text', peerKey: peer, text: 'no bot' })
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', text: 'no peer' })
  enqueueOutbox(dir, { kind: 'text', text: 'neither' })
  assert.equal(readOutbox(dir).length, 0)
  enqueueOutbox(dir, { kind: 'text', botId: 'b1', peerKey: peer, text: 'ok' })
  assert.equal(readOutbox(dir).length, 1)
  assert.equal(readOutbox(dir)[0].attempts, 0)
})

await check('the queue cap and TTL still hold', () => {
  reset()
  writeOutbox(dir, [
    { kind: 'text', botId: 'b1', peerKey: peer, text: 'old', ts: Date.now() - OUTBOX_LIMITS.MAX_AGE_MS - 1, attempts: 0 },
  ])
  assert.equal(readOutbox(dir).length, 0)
  const many = Array.from({ length: OUTBOX_LIMITS.MAX_ENTRIES + 3 }, (_, i) => ({
    kind: 'text',
    botId: 'b1',
    peerKey: peer,
    text: `t${i}`,
    ts: Date.now(),
    attempts: 0,
  }))
  writeOutbox(dir, many)
  assert.equal(readOutbox(dir).length, OUTBOX_LIMITS.MAX_ENTRIES)
})

setTransportForTest(null)
rmSync(dir, { recursive: true, force: true })

console.log(`\ndrain.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
