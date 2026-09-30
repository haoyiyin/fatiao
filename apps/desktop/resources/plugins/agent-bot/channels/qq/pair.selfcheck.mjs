// qq/pair.selfcheck.mjs — the scan-to-bind protocol, fully offline.
//
// The transport seam from http.js is injected here (via pair.js's
// `setFetchForTest`), so nothing below touches the network. The "server" is a
// scripted fake that mirrors Tencent's documented shapes
// (@tencent-connect/qqbot-connector@1.2.0, package/dist/esm/qqbot-session.js):
// `{retcode, data:{task_id}}` / `{retcode, data:{status, bot_appid,
// bot_encrypt_secret, user_openid}}`, and the secret is a real AES-256-GCM
// vector encrypted locally with the bind key the SDK sent us.
//
// Run: node apps/desktop/resources/plugins/agent-bot/channels/qq/pair.selfcheck.mjs

import assert from 'node:assert/strict'
import { createCipheriv, randomBytes } from 'node:crypto'

import {
  BindStatus,
  buildConnectUrl,
  createBindTask,
  decryptSecret,
  EP_CREATE_BIND_TASK,
  EP_POLL_BIND_RESULT,
  generateBindKey,
  nextBackoff,
  PAIR_BACKOFF_MAX_MS,
  PAIR_HOST,
  PAIR_POLL_MS,
  PAIR_TTL_MS,
  pollBindResult,
  setFetchForTest,
  waitForBind,
} from './pair.js'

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

const jsonRes = (json, status = 200) => ({
  status,
  headers: {},
  ok: status < 400,
  body: Buffer.from(JSON.stringify(json)),
})

/** The platform's encrypt step, reproduced locally to build the decrypt vector. */
function encryptSecret(plain, key) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv)
  const ct = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()])
  return Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')
}

// ── the fake bind service ──

const server = {
  createBodies: [],
  pollBodies: [],
  createReply: () => ({ retcode: 0, data: { task_id: 'TASK-1' } }),
  pollReply: () => ({ retcode: 0, data: { status: BindStatus.PENDING } }),
  transport: null,
}

setFetchForTest(async (req) => {
  const url = String(req.url)
  const body = JSON.parse(String(req.body || '{}'))
  if (url.endsWith('/lite/create_bind_task')) {
    server.createBodies.push(body)
    return jsonRes(server.createReply())
  }
  if (url.endsWith('/lite/poll_bind_result')) {
    server.pollBodies.push(body)
    return jsonRes(server.pollReply())
  }
  throw new Error(`unexpected url in pair selfcheck: ${url}`)
})

// ── pure protocol ──

// The fake transport below matches on path SUFFIX, so a wrong host or a
// prefixed path would still pass every behavioral test: pin the three literals
// against the published SDK (qqbot-connector@1.2.0, qqbot-session.js).
await check('endpoints are exactly the published Tencent SDK ones', () => {
  assert.equal(PAIR_HOST, 'https://q.qq.com')
  assert.equal(EP_CREATE_BIND_TASK, '/lite/create_bind_task')
  assert.equal(EP_POLL_BIND_RESULT, '/lite/poll_bind_result')
})

await check('buildConnectUrl matches Tencent’s connect page shape', () => {
  assert.equal(
    buildConnectUrl('TASK-1'),
    'https://q.qq.com/qqbot/openclaw/connect.html?task_id=TASK-1&source=fatiao&_wv=2',
  )
  assert.ok(buildConnectUrl('a b&c').includes('task_id=a%20b%26c'), 'the task id is URL-encoded')
  assert.equal(
    buildConnectUrl('T', ''),
    'https://q.qq.com/qqbot/openclaw/connect.html?task_id=T&source=&_wv=2',
  )
})

await check('generateBindKey is 32 base64 bytes and unique per call', () => {
  const a = generateBindKey()
  const b = generateBindKey()
  assert.equal(Buffer.from(a, 'base64').length, 32)
  assert.notEqual(a, b)
})

await check('decryptSecret round-trips an AES-256-GCM vector with the platform layout', () => {
  const key = generateBindKey()
  const secret = 'SECRET-abc-123-秘密'
  const blob = encryptSecret(secret, key)
  assert.equal(decryptSecret(blob, key), secret)
  // Wrong key must fail, not return garbage.
  assert.throws(() => decryptSecret(blob, generateBindKey()), /解密失败/)
  // Tampered tag/ciphertext must fail (GCM auth).
  const raw = Buffer.from(blob, 'base64')
  raw[raw.length - 1] ^= 0xff
  assert.throws(() => decryptSecret(raw.toString('base64'), key), /解密失败/)
  assert.throws(() => decryptSecret('AAAA', key), /长度不合法/)
})

await check('createBindTask posts the key and returns the task id', async () => {
  server.createBodies.length = 0
  const res = await createBindTask({ key: 'KEY-X' })
  assert.equal(res.taskId, 'TASK-1')
  assert.deepEqual(server.createBodies, [{ key: 'KEY-X' }])
})

await check('createBindTask surfaces a non-zero retcode with its msg', async () => {
  server.createReply = () => ({ retcode: 40001, msg: 'invalid key' })
  await assert.rejects(createBindTask({ key: 'K' }), (e) => {
    assert.match(e.message, /40001/)
    assert.match(e.message, /invalid key/)
    assert.equal(e.retcode, 40001)
    return true
  })
  server.createReply = () => ({ retcode: 0, data: { task_id: 'TASK-1' } })
})

await check('createBindTask fails loudly on HTTP errors and missing task ids', async () => {
  server.createReply = () => ({ retcode: 0, data: {} })
  await assert.rejects(createBindTask({ key: 'K' }), /没有返回 task_id/)
  server.createReply = () => ({ oops: true })
  // `{oops:true}` has no retcode → undefined !== 0 → retcode error path.
  await assert.rejects(createBindTask({ key: 'K' }), /retcode/)
  server.createReply = () => ({ retcode: 0, data: { task_id: 'TASK-1' } })
})

await check('pollBindResult maps every documented status', async () => {
  const cases = [
    [0, 'NONE'],
    [1, 'PENDING'],
    [2, 'COMPLETED'],
    [3, 'EXPIRED'],
    [undefined, 'NONE'],
  ]
  for (const [status, name] of cases) {
    server.pollReply = () => ({
      retcode: 0,
      data: { status, bot_appid: 'APP-1', bot_encrypt_secret: 'SE', user_openid: 'U1' },
    })
    const r = await pollBindResult({ taskId: 'TASK-1' })
    assert.equal(r.status, name, `status ${status} → ${name}`)
  }
  const r = await pollBindResult({ taskId: 'TASK-1' })
  assert.equal(r.appId, 'APP-1')
  assert.equal(r.encryptSecret, 'SE')
  assert.equal(r.userOpenid, 'U1')
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
})

await check('pollBindResult surfaces retcode errors', async () => {
  server.pollReply = () => ({ retcode: 41000, msg: 'task not found' })
  await assert.rejects(pollBindResult({ taskId: 'T' }), /41000.*task not found/)
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
})

await check('waitForBind polls until COMPLETED and decrypts with the bind key', async () => {
  const key = generateBindKey()
  const secret = 'SEC-From-The-Scan'
  let round = 0
  server.pollReply = () => {
    round++
    if (round < 3) return { retcode: 0, data: { status: BindStatus.PENDING } }
    return {
      retcode: 0,
      data: {
        status: BindStatus.COMPLETED,
        bot_appid: 'APP-PAIRED',
        bot_encrypt_secret: encryptSecret(secret, key),
        user_openid: 'SCANNER',
      },
    }
  }
  const seen = []
  const outcome = await waitForBind({ taskId: 'TASK-1', key, pollMs: 5, onStatus: (s) => seen.push(s) })
  assert.deepEqual(outcome, { outcome: 'scanned', appId: 'APP-PAIRED', appSecret: secret, userOpenid: 'SCANNER' })
  assert.ok(seen.includes('PENDING'), 'pending rounds are reported')
  assert.equal(round, 3)
})

await check('waitForBind returns expired on the platform status', async () => {
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.EXPIRED } })
  const outcome = await waitForBind({ taskId: 'TASK-1', key: generateBindKey(), pollMs: 5 })
  assert.deepEqual(outcome, { outcome: 'expired' })
})

await check('waitForBind returns expired when the local deadline passes', async () => {
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
  const outcome = await waitForBind({ taskId: 'TASK-1', key: generateBindKey(), pollMs: 5, maxWaitMs: 1 })
  assert.deepEqual(outcome, { outcome: 'expired' })
})

await check('a platform retcode during polling is fatal, not retried', async () => {
  const before = server.pollBodies.length
  server.pollReply = () => ({ retcode: 41001, msg: 'revoked' })
  await assert.rejects(waitForBind({ taskId: 'TASK-1', key: generateBindKey(), pollMs: 5 }), /41001.*revoked/)
  assert.equal(server.pollBodies.length - before, 1, 'retcode errors must not be retried')
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
})

await check('transport failures back off and retry instead of killing the QR', async () => {
  const key = generateBindKey()
  let calls = 0
  server.pollReply = () => {
    calls++
    if (calls <= 2) throw new TypeError('fetch failed (ECONNRESET)')
    return { retcode: 0, data: { status: BindStatus.COMPLETED, bot_appid: 'A', bot_encrypt_secret: encryptSecret('S', key), user_openid: '' } }
  }
  const started = Date.now()
  const outcome = await waitForBind({ taskId: 'TASK-1', key, pollMs: 8 })
  const elapsed = Date.now() - started
  assert.equal(outcome.outcome, 'scanned')
  assert.equal(calls, 3)
  // First retry waits 8ms, second waits 16ms — assert a conservative floor.
  assert.ok(elapsed >= 20, `backoff was not applied (elapsed ${elapsed}ms)`)
  assert.equal(nextBackoff(2000), 4000)
  assert.equal(nextBackoff(20000), PAIR_BACKOFF_MAX_MS)
  assert.equal(PAIR_POLL_MS, 2000, 'the real cadence is 2s')
  assert.equal(PAIR_TTL_MS, 300000)
})

await check('waitForBind rejects promptly when cancelled', async () => {
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
  const ctrl = new AbortController()
  const pending = waitForBind({ taskId: 'T', key: generateBindKey(), signal: ctrl.signal, pollMs: 5000 })
  setTimeout(() => ctrl.abort(), 10)
  await assert.rejects(pending, (e) => {
    assert.equal(e.name, 'AbortError')
    return true
  })
  // Already-aborted signal: no request at all.
  const dead = new AbortController()
  dead.abort()
  const before = server.pollBodies.length
  await assert.rejects(
    waitForBind({ taskId: 'T', key: generateBindKey(), signal: dead.signal, pollMs: 5 }),
    (e) => {
      assert.equal(e.name, 'AbortError')
      return true
    },
  )
  assert.equal(server.pollBodies.length, before)
})

// The pack may be disabled (or the page closed) while a QR is on screen: the
// sleep between polls must be cleared on abort, not left armed for up to 30s.
await check('aborting a wait clears the armed poll sleep timer', async () => {
  server.pollReply = () => ({ retcode: 0, data: { status: BindStatus.PENDING } })
  const armedTimers = () => process.getActiveResourcesInfo().filter((t) => t === 'Timeout').length
  const base = armedTimers()
  const ctrl = new AbortController()
  const pending = waitForBind({ taskId: 'T', key: generateBindKey(), signal: ctrl.signal, pollMs: 30_000 })
  // Let the first poll resolve so the 30s sleep is actually armed (setImmediate
  // adds no Timeout of its own).
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(armedTimers() - base, 1, 'exactly one sleep timer is armed')
  ctrl.abort()
  await assert.rejects(pending, (e) => {
    assert.equal(e.name, 'AbortError')
    return true
  })
  assert.equal(armedTimers() - base, 0, 'abort clears the sleep timer (no leak after disable/close)')
})

setFetchForTest(null)

console.log(`\npair.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
