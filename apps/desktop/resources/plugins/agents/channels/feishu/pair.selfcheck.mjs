// feishu/pair.selfcheck.mjs — the scan-to-create device-authorization flow.
//
// Fully offline: the pack's http.js transport seam is replaced with a scripted
// fake that answers begin/poll, and pair.js's sleep seam is replaced so the
// protocol cadence is observable without waiting (asserted sleeps prove the
// interval + slow_down handling, which is exactly what must not regress).
//
// Protocol refs (see pair.js header): node-sdk scene/registration/*, cli
// internal/auth/app_registration.go.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

import { setTransportForTest } from './http.js'
import {
  PAIR_BEGIN_HOST,
  PAIR_ENDPOINT,
  PAIR_SWITCH_HOST,
  createPairing,
  fallbackUrlFor,
  qrUrlFor,
  setPairSleepForTest,
} from './pair.js'

// The brand the fixture requests; the platform's tenant_brand is compared to it.
const BRAND = 'feishu'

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

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}

const BEGIN = {
  device_code: 'dev-code-1',
  user_code: 'uc-123',
  verification_uri: 'https://accounts.feishu.cn/page/launcher',
  verification_uri_complete: 'https://accounts.feishu.cn/page/launcher?user_code=uc-123',
  interval: 5,
  expires_in: 600,
}

const requests = []
let sleeps = []

function fakeResponse(obj, status = 200) {
  return { status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) }
}

/** Install a scripted transport; `polls` is consumed one entry per poll request. */
function script({ begin = BEGIN, beginStatus = 200, polls = [], failPollTimes = 0 } = {}) {
  requests.length = 0
  sleeps = []
  let pollIndex = 0
  let failures = failPollTimes
  setTransportForTest(async (req) => {
    requests.push({ method: req.method, url: req.url, headers: req.headers, body: String(req.body) })
    const fields = new URLSearchParams(String(req.body))
    if (fields.get('action') === 'begin') return fakeResponse(begin, beginStatus)
    assert.equal(fields.get('action'), 'poll', 'only begin/poll hit the registration endpoint')
    if (failures > 0) {
      failures--
      throw new Error('fetch failed (ECONNRESET)')
    }
    const next = polls[Math.min(pollIndex, polls.length - 1)]
    pollIndex++
    return fakeResponse(typeof next === 'function' ? next() : next)
  })
}

const beginBody = () => new URLSearchParams(requests[0].body)
const pollRequests = () => requests.filter((r) => new URLSearchParams(r.body).get('action') === 'poll')
const waitFor = async (cond, label) => {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await new Promise((r) => setImmediate(r))
  }
  throw new Error(`timeout waiting for ${label}`)
}

setPairSleepForTest(async (ms) => {
  sleeps.push(ms)
})

// ── static shapes (no loop) ──

// Brand-dependent hosts were previously only reachable through canonicalizing
// equality (which collapses them to @HOST@/@ACCOUNTS@): a wrong switch host
// applied uniformly, or a swap that still derived from a constant, kept every
// behavioral test green. Pin the two literal facts the CLI encodes:
// begin ALWAYS bootstraps on the Feishu accounts host, and the lark tenant
// report switches to the Lark accounts host.
await check('the accounts hosts are exactly the CLI/SDK ones', () => {
  assert.equal(PAIR_BEGIN_HOST, 'https://accounts.feishu.cn', 'begin host (both brands)')
  assert.equal(PAIR_SWITCH_HOST, 'https://accounts.larksuite.com', 'lark switch host')
  assert.equal(PAIR_ENDPOINT, '/oauth/v1/app/registration')
})

await check('begin posts the CLI/SDK form to the Feishu accounts host', async () => {
  script({ polls: [{ error: 'access_denied' }] })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await p.start()
  eq(requests[0].method, 'POST', 'begin is a POST')
  eq(requests[0].url, `${PAIR_BEGIN_HOST}${PAIR_ENDPOINT}`, 'begin endpoint')
  eq(requests[0].headers['Content-Type'], 'application/x-www-form-urlencoded', 'form encoded')
  const body = beginBody()
  eq(body.get('action'), 'begin', 'action')
  eq(body.get('archetype'), 'PersonalAgent', 'archetype (cli)')
  eq(body.get('auth_method'), 'client_secret', 'auth_method')
  eq(body.get('request_user_info'), 'open_id tenant_brand', 'request_user_info (cli superset of the SDK)')
  p.cancel()
})

await check('the QR URL carries the SDK params and NO addons param', async () => {
  script({ polls: [{ error: 'access_denied' }] })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  const snap = await p.start()
  const url = new URL(snap.verificationUrl)
  // `/page/cli` on the brand host, NOT the server's legacy /page/launcher:
  // Lark rejects the launcher path with 链接已失效 (hermes-agent #100048).
  eq(url.origin + url.pathname, 'https://open.feishu.cn/page/cli', 'rebuilt as /page/cli on the open host')
  eq(url.searchParams.get('user_code'), 'uc-123', 'user code survives')
  eq(url.searchParams.get('from'), 'fatiao', 'from=fatiao (our attribution)')
  assert.match(url.searchParams.get('source'), /^node-sdk\//, 'source=node-sdk/<src>')
  eq(url.searchParams.get('tp'), 'fatiao', 'tp=fatiao')
  eq(url.searchParams.get('createOnly'), 'true', 'createOnly hides the existing-app entry')
  // hermes-agent parity: the PersonalAgent default template already carries the
  // bot checklist, so the confirmation URL must NOT send `addons` (the mode is a
  // sensitive setting addons could not carry anyway).
  eq(url.searchParams.has('addons'), false, 'no addons param — the archetype template owns the checklist')
  eq(Boolean(snap.qr && snap.qr.size > 0 && snap.qr.rows.length === snap.qr.size), true, 'QR rendered as a compact matrix')
  eq(snap.userCode, 'uc-123', 'user code exposed to the UI')
  eq(snap.expiresAt - snap.startedAt, 600_000, 'expiry from the begin response')
  assert.ok(snap.expiresAt > Date.now(), 'expiry is in the future')
  p.cancel()
})

await check('the addons encoder is gone from the source (no gzip/base64url helpers left)', () => {
  const src = readFileSync(new URL('./pair.js', import.meta.url), 'utf8')
  assert.equal(/searchParams\.set\(\s*['"]addons/.test(src), false, 'the URL builder must not set addons')
  assert.equal(/gzipSync/.test(src), false, 'no gzip encoder left (node:zlib is not even imported)')
  assert.equal(/pairAddons|encodeAddons|node:zlib/.test(src), false, 'the addons helpers/import are deleted, not just unused')
})

await check('the CLI-style fallback link is built from the open host', () => {
  eq(fallbackUrlFor('https://open.feishu.cn', 'uc-9'), 'https://open.feishu.cn/page/cli?user_code=uc-9', 'fallback link')
  eq(fallbackUrlFor('https://open.feishu.cn', 'a b'), 'https://open.feishu.cn/page/cli?user_code=a%20b', 'user code escaped')
})

await check('qrUrlFor falls back to the server URL when no host/user_code is available', () => {
  const server = 'https://accounts.feishu.cn/page/launcher?user_code=uc-server'
  const url = new URL(qrUrlFor({ verification_uri_complete: server }, { openHost: '', source: 'src' }))
  eq(url.origin + url.pathname, 'https://accounts.feishu.cn/page/launcher', 'server URL kept as the fallback')
  eq(url.searchParams.get('user_code'), 'uc-server', 'user code survives')
  eq(url.searchParams.get('source'), 'node-sdk/src', 'source passed through')
  // A brand host WITHOUT a user_code is still not usable — the server URL wins.
  const url2 = new URL(qrUrlFor({ verification_uri_complete: server }, { openHost: 'https://open.larksuite.com' }))
  eq(url2.origin + url2.pathname, 'https://accounts.feishu.cn/page/launcher', 'no user_code -> server URL')
  // And a response that carries neither must fail loudly, not emit a broken QR.
  let threw = ''
  try { qrUrlFor({}, { openHost: 'https://open.feishu.cn' }) } catch (e) { threw = String(e && e.message || e) }
  assert.ok(threw.includes('no verification URL'), 'a response without any URL throws')
})

// ── the loop ──

await check('authorization_pending → slow_down → completed, with the protocol cadence', async () => {
  script({
    polls: [
      { error: 'authorization_pending' },
      { error: 'slow_down' },
      { client_id: 'cli_new', client_secret: 'sec_new', user_info: { open_id: 'ou_u', tenant_brand: BRAND } },
    ],
  })
  const got = []
  const p = createPairing({
    openHost: 'https://open.feishu.cn',
    expectedBrand: BRAND,
    onSuccess: async (r) => {
      got.push(r)
      return { botId: 'b1', botLabel: '机器人' }
    },
  })
  await p.start()
  await waitFor(() => p.snapshot().status === 'completed', 'completed')
  eq(got.length, 1, 'credentials handed to onSuccess once')
  eq(got[0].clientId, 'cli_new', 'client_id')
  eq(got[0].clientSecret, 'sec_new', 'client_secret')
  eq(got[0].brand, BRAND, 'brand from user_info')
  eq(sleeps, [5000, 10000], '5s pending wait, then slow_down lifts the interval to 10s')
  const body = new URLSearchParams(pollRequests()[0].body)
  eq(body.get('device_code'), 'dev-code-1', 'device code travels on every poll')
  eq(pollRequests()[0].url, `${PAIR_BEGIN_HOST}${PAIR_ENDPOINT}`, 'polls stay on the accounts host')
  eq(p.snapshot().mismatch, false, 'same brand, no warning')
  eq(p.snapshot().botId, 'b1', 'created bot id surfaced')
})

await check('a lark tenant switches the polled domain once, immediately', async () => {
  script({
    polls: [
      { error: 'authorization_pending', user_info: { tenant_brand: 'lark' } },
      { client_id: 'cli_l', client_secret: 'sec_l', user_info: { open_id: 'ou_l', tenant_brand: 'lark' } },
    ],
  })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await p.start()
  await waitFor(() => p.snapshot().status === 'completed', 'completed')
  eq(pollRequests().map((r) => new URL(r.url).origin), [PAIR_BEGIN_HOST, PAIR_SWITCH_HOST], 'switched to the lark accounts host')
  eq(sleeps, [], 'the switch itself consumed no interval wait')
  eq(p.snapshot().brand, 'lark', 'reported brand')
  if (BRAND === 'feishu') eq(p.snapshot().mismatch, true, 'other-brand app warns but is still saved')
})

await check('access_denied is terminal and is NOT an expiry', async () => {
  script({ polls: [{ error: 'access_denied', error_description: 'user said no' }] })
  const expired = []
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND, onExpired: (info) => expired.push(info) })
  await p.start()
  await waitFor(() => p.snapshot().status === 'denied', 'denied')
  eq(pollRequests().length, 1, 'no further polls')
  eq(sleeps, [], 'terminal on the first poll')
  eq(expired, [], 'a denial is not an expiry — the ring must not claim pair-expired')
})

await check('expired_token and invalid_grant are terminal and report the expiry', async () => {
  for (const error of ['expired_token', 'invalid_grant']) {
    script({ polls: [{ error }] })
    const expired = []
    const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND, onExpired: (info) => expired.push(info) })
    await p.start()
    await waitFor(() => p.snapshot().status === 'expired', `expired (${error})`)
    eq(pollRequests().length, 1, `${error}: one poll`)
    eq(expired.length, 1, `${error}: the expiry is reported exactly once`)
    eq(expired[0].userCode, 'uc-123', 'the public user code rides along for the status page')
  }
})

await check('an unknown error stops the loop with the platform text', async () => {
  script({ polls: [{ error: 'invalid_request', error_description: 'bad archetype' }] })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await p.start()
  await waitFor(() => p.snapshot().status === 'error', 'error')
  eq(p.snapshot().message, 'bad archetype', 'raw description kept')
  eq(pollRequests().length, 1, 'terminal')
})

await check('a transient transport failure retries instead of killing the session', async () => {
  script({
    failPollTimes: 1,
    polls: [{ client_id: 'cli_r', client_secret: 'sec_r', user_info: { tenant_brand: 'feishu' } }],
  })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await p.start()
  await waitFor(() => p.snapshot().status === 'completed', 'completed after retry')
  eq(pollRequests().length, 2, 'failed poll was retried')
  eq(sleeps, [6000], 'back-off step applied to the interval')
})

await check('cancel stops the loop and keeps polling nothing further', async () => {
  let pairing = null
  script({
    polls: [
      () => {
        pairing.cancel()
        return { error: 'authorization_pending' }
      },
    ],
  })
  pairing = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await pairing.start()
  await waitFor(() => pairing.snapshot().status === 'cancelled', 'cancelled')
  await new Promise((r) => setTimeout(r, 20))
  eq(pollRequests().length, 1, 'no poll after cancel')
  eq(sleeps, [], 'no wait either')
})

await check('a cancel during the credential handoff stays terminal', async () => {
  script({ polls: [{ client_id: 'cli_c', client_secret: 'sec_c', user_info: { tenant_brand: BRAND } }] })
  let pairing = null
  let handedOff = false
  pairing = createPairing({
    openHost: 'https://open.feishu.cn',
    expectedBrand: BRAND,
    onSuccess: async () => {
      pairing.cancel()
      // A real timer: the loop resumes on the microtask queue, so this returns
      // only after setTerminal('completed') would have run in the unguarded code.
      await new Promise((r) => setTimeout(r, 20))
      handedOff = true
      return { botId: 'b9', botLabel: 'late' }
    },
  })
  await pairing.start()
  for (let i = 0; i < 100 && !handedOff; i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(handedOff, 'the credential handoff ran')
  await new Promise((r) => setTimeout(r, 30))
  eq(pairing.snapshot().status, 'cancelled', 'cancel wins: completion must not overwrite it')
})

await check('expire_in wins over the legacy expires_in spelling (CLI parity)', async () => {
  script({ begin: { ...BEGIN, expire_in: 900, expires_in: 600 }, polls: [{ error: 'access_denied' }] })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  const snap = await p.start()
  eq(snap.expiresAt - snap.startedAt, 900_000, 'the protocol field (expire_in) is preferred')
  p.cancel()
})

await check('the local deadline also reports the expiry (pair-expired source)', async () => {
  script({ begin: { ...BEGIN, expire_in: 0.0001 }, polls: [{ error: 'authorization_pending' }] })
  const expired = []
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND, onExpired: (info) => expired.push(info) })
  await p.start()
  await waitFor(() => p.snapshot().status === 'expired', 'expired by deadline')
  eq(expired.length, 1, 'the deadline expiry is reported once')
  eq(pollRequests().length, 0, 'no poll after the deadline')
})

await check('cancel during the interval wait clears the armed sleep timer', async () => {
  // Real timers for this one check: a fake sleep cannot prove the timer is gone.
  setPairSleepForTest(null)
  const armedTimers = () => process.getActiveResourcesInfo().filter((t) => t === 'Timeout').length
  const base = armedTimers()
  script({ polls: [{ error: 'authorization_pending' }] })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  await p.start()
  await waitFor(() => pollRequests().length === 1, 'first poll')
  // Let the loop's continuation run so the interval timer is really armed.
  await new Promise((r) => setImmediate(r))
  assert.equal(armedTimers() - base, 1, 'the loop arms exactly one sleep timer')
  p.cancel()
  assert.equal(armedTimers() - base, 0, 'cancel clears the sleep timer (no leak after page close/disable)')
  setPairSleepForTest(async (ms) => {
    sleeps.push(ms)
  })
})

await check('a begin failure rejects start and lands in the error state', async () => {
  script({ beginStatus: 400, begin: { error: 'invalid_request', error_description: 'nope' } })
  const p = createPairing({ openHost: 'https://open.feishu.cn', expectedBrand: BRAND })
  let err = null
  await p.start().catch((e) => {
    err = e
  })
  assert.ok(err, 'start rejects')
  eq(err.message, 'nope', 'platform description')
  eq(p.snapshot().status, 'error', 'snapshot reports error')
  eq(p.snapshot().qr, null, 'no QR for a failed begin')
})

// ── teardown ──

setPairSleepForTest(null)
setTransportForTest(null)

console.log(`\npair.selfcheck: ${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
