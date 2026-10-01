// qq/pairbind.selfcheck.mjs — the scan-to-bind state machine, fully offline.
//
// pair.selfcheck covers the HTTP protocol; this covers the piece backend.js
// wires on top: superseded starts, cancel races, error mapping and the
// completed→onBound handoff. Transport is a scripted fake, `onBound` is a spy.
//
// Run: node apps/desktop/resources/plugins/agent-bot/channels/qq/pairbind.selfcheck.mjs

import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'

import { createPairer } from './pairbind.js'
import { generateBindKey, setFetchForTest } from './pair.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const jsonRes = (json) => ({ status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify(json)) })

function encryptSecret(plain, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv)
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')
}

const server = {
  key: '',
  status: 1,
  createDelayMs: 0,
  createError: null,
  pollError: null,
  polls: 0,
  createCalls: 0,
}

setFetchForTest(async (req) => {
  const url = String(req.url)
  const body = JSON.parse(String(req.body || '{}'))
  if (url.endsWith('/lite/create_bind_task')) {
    server.createCalls++
    server.key = String(body.key || '')
    if (server.createDelayMs) await sleep(server.createDelayMs)
    if (server.createError) return jsonRes(server.createError)
    return jsonRes({ retcode: 0, data: { task_id: 'TASK-1' } })
  }
  if (url.endsWith('/lite/poll_bind_result')) {
    server.polls++
    if (server.pollError) return jsonRes(server.pollError)
    const data =
      server.status === 2
        ? {
            status: 2,
            bot_appid: 'APP-BOUND',
            bot_encrypt_secret: encryptSecret('SEC-BOUND', server.key),
            user_openid: 'SCANNER',
          }
        : { status: server.status }
    return jsonRes({ retcode: 0, data })
  }
  throw new Error(`unexpected url: ${url}`)
})

function fresh({ onBound, ttlMs } = {}) {
  server.status = 1
  server.createDelayMs = 0
  server.createError = null
  server.pollError = null
  const bound = []
  const pairer = createPairer({
    pollMs: () => 5,
    ...(ttlMs ? { ttlMs } : {}),
    onBound: async (outcome) => {
      bound.push(outcome)
      if (onBound) return onBound(outcome)
      return { id: 'b1' }
    },
    log: () => {},
    warn: () => {},
  })
  return { pairer, bound }
}

await check('start → pending QR; completion decrypts and hands off to onBound', async () => {
  const { pairer, bound } = fresh()
  const r = await pairer.start()
  assert.equal(r.taskId, 'TASK-1')
  const qr = r.qr
  assert.ok(qr && qr.size > 0 && Array.isArray(qr.rows) && qr.rows.length === qr.size && qr.rows[0][0] === '1', 'QR ships as a compact matrix (finder corner dark)')
  assert.equal(r.expiresInMs, 300000)
  assert.equal(pairer.poll().status, 'pending')
  assert.equal(Buffer.from(server.key, 'base64').length, 32)

  server.status = 2
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  const snap = pairer.poll()
  assert.equal(snap.status, 'completed')
  assert.equal(snap.botId, 'b1')
  assert.equal(snap.qr, null, 'the QR is dropped once bound')
  assert.equal(bound.length, 1)
  assert.deepEqual(bound[0], { outcome: 'scanned', appId: 'APP-BOUND', appSecret: 'SEC-BOUND', userOpenid: 'SCANNER' })
})

await check('expired: the platform status ends the flow with no bot', async () => {
  const { pairer, bound } = fresh()
  await pairer.start()
  server.status = 3
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'expired')
  assert.equal(bound.length, 0)
})

await check('expiry is reported exactly once (the pair-expired ring source)', async () => {
  const expired = []
  const pairer = createPairer({
    pollMs: () => 5,
    onExpired: (info) => expired.push(info),
    onBound: async () => ({ id: 'b1' }),
    log: () => {},
    warn: () => {},
  })
  server.status = 3
  await pairer.start()
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'expired')
  assert.equal(expired.length, 1, 'the expiry is reported exactly once')
  assert.deepEqual(expired[0], { botId: '' }, 'the target shell rides along')
  server.status = 2
  await pairer.start()
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'completed')
  assert.equal(expired.length, 1, 'a completed scan is not an expiry')
})

await check('a poll retcode error becomes the error status, not a retry loop', async () => {
  const { pairer, bound } = fresh()
  await pairer.start()
  const before = server.polls
  server.pollError = { retcode: 41001, msg: 'revoked' }
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'error')
  assert.match(pairer.poll().error, /41001/)
  assert.equal(pairer.poll().qr, null)
  assert.equal(bound.length, 0)
  assert.equal(server.polls - before, 1, 'a retcode error must not be retried')
})

await check('a superseded start never binds; the second start owns the flow', async () => {
  const { pairer, bound } = fresh()
  server.createDelayMs = 30
  const first = pairer.start() // slow: will be superseded while awaiting
  await sleep(5)
  server.createDelayMs = 0
  const second = await pairer.start()
  const firstResult = await first
  assert.ok(second.qr &&second.qr && second.qr.size > 0 && Array.isArray(second.qr.rows) && second.qr.rows.length === second.qr.size && second.qr.rows[0][0] === '1', 'QR ships as a compact matrix (finder corner dark)')
  assert.equal(firstResult.status, 'pending', 'the superseded start answers with the current snapshot')
  assert.deepEqual(firstResult.qr, second.qr, 'and not with a stale QR')
  server.status = 2
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'completed')
  assert.equal(bound.length, 1, 'exactly one bot is provisioned')
})

await check('a bind-service retcode at start rejects and leaves the state idle', async () => {
  const { pairer } = fresh()
  server.createError = { retcode: 40002, msg: 'busy' }
  await assert.rejects(pairer.start(), /40002.*busy/)
  assert.equal(pairer.poll().status, 'idle')
})

await check('an onBound validation failure surfaces as an error status', async () => {
  // The old 5-bot cap is gone; onBound can still fail on per-item validation
  // (e.g. the app is already in the list) and that must reach the UI.
  const { pairer } = fresh({
    onBound: () => {
      const err = new Error('这个应用已经在列表里了：APP-DUP')
      err.code = 'E_BOT_DUPLICATE'
      throw err
    },
  })
  await pairer.start()
  server.status = 2
  for (let i = 0; i < 200 && pairer.poll().status === 'pending'; i++) await sleep(5)
  assert.equal(pairer.poll().status, 'error')
  assert.match(pairer.poll().error, /已经在列表里/)
})

await check('cancel stops the loop and forgets the task', async () => {
  const { pairer, bound } = fresh()
  await pairer.start()
  assert.equal(pairer.poll().status, 'pending')
  assert.deepEqual(pairer.cancel(), { ok: true })
  assert.equal(pairer.poll().status, 'idle')
  const pollsAtCancel = server.polls
  server.status = 2 // even a completed server status must not resurrect it
  await sleep(80)
  assert.equal(server.polls, pollsAtCancel, 'no polling after cancel')
  assert.equal(bound.length, 0, 'a cancelled flow never provisions a bot')
  assert.equal(pairer.poll().status, 'idle')
})

await check('a cancel while onBound runs is not overwritten by completion', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const { pairer, bound } = fresh({
    onBound: async () => {
      await gate
      return { id: 'b-late' }
    },
  })
  await pairer.start()
  server.status = 2
  for (let i = 0; i < 200 && bound.length === 0; i++) await sleep(5)
  assert.equal(bound.length, 1, 'onBound started')
  pairer.cancel()
  release()
  await sleep(80)
  assert.equal(pairer.poll().status, 'idle', 'a cancelled flow never reports completed')
})

await check('a stale flow cannot overwrite the newer task (first terminal wins)', async () => {
  let release
  const gate = new Promise((r) => {
    release = r
  })
  let boundCalls = 0
  const pairer = createPairer({
    pollMs: () => 5,
    onBound: async () => {
      boundCalls++
      if (boundCalls === 1) await gate
      return { id: `b${boundCalls}` }
    },
    log: () => {},
    warn: () => {},
  })
  // A: the platform completes immediately, but A's onBound is held open.
  server.status = 2
  await pairer.start()
  for (let i = 0; i < 200 && boundCalls === 0; i++) await sleep(5)
  assert.equal(boundCalls, 1, 'A reached onBound')
  // B supersedes A while A is still inside onBound.
  server.status = 1
  const b = await pairer.start()
  assert.ok(b.qr && b.qr.size > 0, 'B owns a fresh QR')
  assert.equal(pairer.poll().status, 'pending')
  release()
  await sleep(80)
  assert.equal(pairer.poll().status, 'pending', 'A’s late completion must not touch B')
  assert.equal(boundCalls, 1, 'A’s outcome was dropped, not provisioned twice')
})

setFetchForTest(null)

console.log(`\npairbind.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
