#!/usr/bin/env node
// phone/backend.selfcheck.mjs — the whole tool/service surface behind register().
//
// Drives the REAL backend.js with a stub bridge and the offline mock provider
// (FATIAO_PHONE_PROVIDER=mock), so the model-facing tools, the panel services, the poll
// round and the seat guard are all exercised as they ship — no network, no Twilio account.
//
// The seat guard is the one worth spelling out: the sandbox worker loads this same module
// and the host replays `app-ready` there. A second poller in the worker would double every
// inbound message and get the account rate-limited, so "worker arms no timer" is asserted
// through a second module instance (query-string cache bust) rather than assumed.

import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass += 1; console.log(`PASS  ${name}`) } else { fail += 1; console.log(`FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}
function eq(name, actual, expected) {
  ok(name, actual === expected, `expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-phone-backend-'))
const configDir = join(root, 'agent', 'plugins', 'agent-phone')
mkdirSync(configDir, { recursive: true })

// The fixture has to be a real plugin directory as far as the host is concerned
// (pluginRuntime.ts:863 hands the merged config to pluginsStore.setPluginConfig, which
// stats the dir and reads plugin.json/options.json/tools.json). config.json is written
// by the host itself — it must not be pre-seeded or "empty creds are refused" becomes moot.
for (const packFile of ['plugin.json', 'options.json', 'tools.json', 'backend.js', 'ui/client.js']) {
  const dest = join(configDir, packFile)
  mkdirSync(dirname(dest), { recursive: true })
  copyFileSync(join(import.meta.dirname, packFile), dest)
}

// The REAL host store (src/main/pluginsStore.ts — no electron, only node:path/fs), loaded
// lazily so the rest of the file still runs without touching it. tsx can hand a typeless
// package back as CJS interop (`{ default: exports }`), so unwrap when names are missing.
let hostStorePromise = null
function hostStore() {
  hostStorePromise ||= import('../../../src/main/pluginsStore.ts').then((m) =>
    m.default && typeof m.default.setPluginConfig === 'function' ? m.default : m,
  )
  return hostStorePromise
}

process.env.FATIAO_PHONE_PROVIDER = 'mock'
process.env.FATIAO_DATA_ROOT = root

const backend = await import('./backend.js')
const store = await import('./store.js')

/** A bridge with exactly the members the pack may use, recording what it was handed. */
function makeBridge(seat = 'main') {
  const tools = new Map()
  const services = new Map()
  const lifecycle = []
  const hostCalls = []
  return {
    seat,
    slug: 'agent-phone',
    dataDir: join(root, 'agent', 'plugins', 'agent-phone', 'data'),
    log: (...a) => { if (process.env.PHONE_DEBUG_LOG) console.log('   [pack log]', ...a) },
    registerTool: (n, fn) => tools.set(n, fn),
    registerService: (n, fn) => services.set(n, fn),
    onLifecycle: (fn) => lifecycle.push(fn),
    host: {
      call: async (name, args) => {
        hostCalls.push({ name, args })
        if (name === 'setPluginConfig') {
          // Same shape as the host (pluginRuntime.ts:863): merge the patch into the RAW stored
          // config, then go through the REAL pluginsStore.setPluginConfig. A merge-and-write
          // stand-in would skip the host's options.json guards, i.e. it could never fail —
          // and the guards are exactly what broke the clear button.
          const store = await hostStore()
          const merged = { ...store.readPluginConfig(configDir), ...(args?.patch || {}) }
          // Errors are deliberately not swallowed: the pack's service wrapper turns them into
          // err.saveFailed / err.clearFailed, which is the user-visible half of the contract.
          return { ok: true, value: store.setPluginConfig(root, 'agent-phone', merged) }
        }
        return { ok: true, value: {} }
      },
    },
    require: () => null,
    __tools: tools,
    __services: services,
    __lifecycle: lifecycle,
    __hostCalls: hostCalls,
  }
}

const bridge = makeBridge('main')
const dispose = backend.register(bridge)
const call = (name, args) => bridge.__tools.get(name)(args, undefined)
// The UI reports its locale on every service call. The harness defaults to zh (the
// pack's source language) so the existing zh assertions keep matching, and forces 'en'
// where a test proves the switch. Tools carry no locale of their own — they follow the
// locale the services last reported.
const svc = (name, args) => bridge.__services.get(name)(Object.assign({ locale: 'zh' }, args || {}))

try {
  // ── registration ──
  eq('register: the three declared tools exist', ['sms', 'call', 'numbers'].every((n) => bridge.__tools.has(n)), true)
  ok('register: a disposer is returned', typeof dispose === 'function')
  ok('register: it asks the host for the data root (main seat has none of its own)', bridge.__services.has('setDataRoot'))
  const ready = await svc('setDataRoot', { dataRoot: root })
  eq('setDataRoot: acknowledges', ready.ok, true)

  // Establish the harness locale (zh) in module state before any tool runs.
  await svc('phoneStatus')

  // ── fail-closed before any number is configured ──
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: 'hi' })
    ok('sms send with an empty pool points at the fix, not at Twilio', !res.ok && res.message.includes('还没有任何手机号'), JSON.stringify(res))
  }
  {
    const res = await call('numbers', { action: 'nonsense' })
    ok('an unknown action lists the valid ones', !res.ok && res.message.includes('list / sync / add / update / remove / set-default'), JSON.stringify(res))
  }

  // ── sync + add (the pool is a curated subset of the account) ──
  {
    const res = await call('numbers', { action: 'sync' })
    ok('sync: reachable with the mock provider', res.ok, JSON.stringify(res))
    eq('sync: both account numbers are offered as candidates', res.candidates.length, 2)
    eq('sync: nothing was added silently', res.count, 0)
  }
  {
    const res = await call('numbers', { action: 'add', number: '+15559999999' })
    ok('add: a number the account does not own is refused', !res.ok && res.message.includes('不在这个 Twilio 账号里'), JSON.stringify(res))
  }
  {
    const res = await call('numbers', { action: 'add', number: '+1 (555) 000-1111', label: '客服号' })
    ok('add: an owned number is added (spelling normalized)', res.ok && res.added.phone === '+15550001111', JSON.stringify(res))
    eq('add: the first number becomes the default', res.defaultNumber, '+15550001111')
  }
  {
    const res = await call('numbers', { action: 'add', number: '+15559999999' })
    ok('add: still refuses a stranger number after one success', !res.ok, JSON.stringify(res))
  }
  await call('numbers', { action: 'add', number: '+15550002222', label: '收码号', 'bridge-to': '+8613800138000' })

  // ── send SMS ──
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: '你的快递到了' })
    ok('sms send: accepted', res.ok, JSON.stringify(res))
    eq('sms send: the default number is the sender', res.from, '+15550001111')
    eq('sms send: the human-readable peer is echoed', res.to, '+8613800138000')
    eq('sms send: the mock is queued, not faked as delivered', res.status, 'queued')
  }
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: '好'.repeat(500) })
    ok('sms send: the segment guard refuses an expensive body', !res.ok && res.message.includes('超过设置里允许的 3 段'), JSON.stringify(res))
    ok('sms send: the guard tells the model what to do', res.message.includes('缩短'), res.message)
  }
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: 'x', 'from-number': '+15550002222' })
    ok('sms send: from-number picks a specific number', res.ok && res.from === '+15550002222', JSON.stringify(res))
  }
  {
    const res = await call('sms', { action: 'send', to: 'nope', text: 'x' })
    ok('sms send: a bad recipient is refused with the expected format', !res.ok && res.message.includes('+8613800138000'), JSON.stringify(res))
  }
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: '   ' })
    ok('sms send: an empty body is refused', !res.ok, JSON.stringify(res))
  }
  {
    const res = await call('sms', { action: 'send', to: '+8613800138000', text: 'x', 'from-number': 'n99' })
    ok('sms send: an unknown from-number lists the pool', !res.ok && res.message.includes('+15550001111'), JSON.stringify(res))
  }

  // ── inbound: inject, poll a round by hand, read the inbox ──
  {
    const injected = await svc('phoneMockInject', { to: '+15550002222', from: '+8613900139000', text: '您的验证码是 778899，5 分钟内有效。' })
    ok('mock seam: an inbound message can be injected', injected.ok, JSON.stringify(injected))
    await backend.__fetch.now()
    const res = await call('sms', { action: 'inbox', direction: 'inbound' })
    ok('poll → inbox: the received message is in the book', res.ok && res.count === 1, JSON.stringify(res))
    ok('poll → inbox: it is attributed to the receiving number', res.messages[0].ourNumber === '+15550002222', JSON.stringify(res.messages[0]))
    ok('poll → inbox: the text is intact', res.messages[0].text.includes('778899'), JSON.stringify(res.messages[0]))
    eq('poll → inbox: listing marks it read', (await svc('phoneStatus')).records.unreadInbound, 0)
  }
  {
    // A second poll round must not duplicate the same upstream message.
    await backend.__fetch.now()
    const res = await call('sms', { action: 'inbox', direction: 'inbound' })
    eq('poll: the same upstream sid is never recorded twice', res.count, 1)
  }

  // ── wait-code ──
  {
    const res = await call('sms', { action: 'wait-code', 'from-number': '+15550002222' })
    ok('wait-code: reads the code out of the message already in the book', res.ok && res.code === '778899', JSON.stringify(res))
    eq('wait-code: reports the sender', res.from, '+8613900139000')
  }
  {
    const res = await call('sms', { action: 'wait-code', pattern: '^\\d{6}$', 'timeout-seconds': 5 })
    ok('wait-code: a pattern that cannot match times out with a real explanation', !res.ok && res.message.includes('没有收到匹配'), JSON.stringify(res))
  }
  {
    const res = await call('sms', { action: 'wait-code', pattern: '([', 'timeout-seconds': 5 })
    ok('wait-code: an invalid pattern is refused before waiting', !res.ok && res.message.includes('不是合法正则'), JSON.stringify(res))
  }
  {
    // The slow path: nothing in the book yet, so it polls upstream every 2s until it lands.
    const injected = await svc('phoneMockInject', { to: '+15550002222', from: '+8613900139000', text: 'new code 112233' })
    ok('wait-code: fixture injected', injected.ok)
    const res = await call('sms', { action: 'wait-code', pattern: '\\d{6}', 'timeout-seconds': 8 })
    ok('wait-code: a message arriving during the wait is picked up by polling', res.ok && res.code === '112233', JSON.stringify(res))
  }

  // ── calls ──
  {
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'speak', text: '您好，这里是发条，您的预约确认了。' })
    ok('call dial (speak): placed', res.ok, JSON.stringify(res))
    eq('call dial: the caller ID is the chosen number', res.from, '+15550001111')
    eq('call dial (speak): nothing is dialed first', res.dialedFirst, null)
    ok('call dial: recording defaults to the config (on)', res.record === true, String(res.record))
  }
  {
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'speak', text: 'x', 'from-number': '+15550002222', record: false })
    eq('call dial: recording can be turned off per call', res.record, false)
    eq('call dial: from-number honoured', res.from, '+15550002222')
  }
  {
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'speak' })
    ok('call dial (speak) without text is refused', !res.ok && res.message.includes('speak 模式需要 text'), JSON.stringify(res))
  }
  {
    // connect with no stored "my phone" anywhere → must fail closed, never guess a number.
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'connect' })
    ok('call dial (connect) without a bridge number refuses instead of guessing', !res.ok && res.message.includes('我的手机'), JSON.stringify(res))
  }
  {
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'connect', 'bridge-to': '+8613700137000', text: '正在为您转接' })
    ok('call dial (connect) is placed', res.ok, JSON.stringify(res))
    eq('call dial (connect): the first leg is my own phone', res.dialedFirst, '+8613700137000')
  }
  {
    const res = await call('call', { action: 'dial', to: '+8613800138000', mode: 'connect', 'from-number': '+15550002222' })
    ok('call dial (connect) uses the number\u2019s stored "my phone"', res.ok && res.dialedFirst === '+8613800138000', JSON.stringify(res))
  }
  {
    const res = await call('call', { action: 'list' })
    ok('call list: the calls are listed', res.ok && res.count >= 4, JSON.stringify(res))
    ok('call list: the speak script marks the row', res.calls.some((c) => c.status === 'queued'), JSON.stringify(res.calls[0]))
  }
  {
    const list = await call('call', { action: 'list' })
    const target = list.calls[0].callId
    const res = await call('call', { action: 'hangup', 'call-id': target })
    ok('hangup: accepted', res.ok && res.status === 'completed', JSON.stringify(res))
    const after = await call('call', { action: 'list' })
    eq('hangup: the row reflects the new status', after.calls.find((c) => c.callId === target).status, 'completed')
  }
  {
    const res = await call('call', { action: 'hangup' })
    ok('hangup without an id is refused', !res.ok && res.message.includes('call-id'), JSON.stringify(res))
  }

  // ── panel services ──
  {
    const st = await svc('phoneStatus')
    eq('status: both numbers are in the pool', st.numberCount, 2)
    eq('status: the default number is reported', st.defaultNumber, '+15550001111')
    ok('status: the panel is told when the last check ran, and that nothing runs on a timer',
      !!st.fetch && typeof st.fetch.at === 'number' && st.polling === undefined, JSON.stringify(st.fetch))
    eq('status: the mock mode is visible to the panel', st.mock, true)
    ok('status: no raw secret is exposed', !JSON.stringify(st).includes('fedcba') && !JSON.stringify(st).includes('auth-token'))
  }
  {
    const res = await svc('phoneRecords', { kind: 'sms', limit: 5 })
    ok('records: sms rows come back with a display timestamp', res.ok && res.records[0].when.includes('T'), JSON.stringify(res.records[0]))
    ok('records: records are attributed to a number', res.records.every((r) => !!r.numberId), JSON.stringify(res.records.map((r) => r.numberId)))
  }
  {
    const res = await svc('phoneRecords', { kind: 'call', limit: 5 })
    eq('records: the call tab returns calls only', res.records.every((r) => r.kind === 'call'), true)
    ok('records: a row without a recording reports recordingExists false', res.records.every((r) => r.recordingExists === false))
  }
  {
    const res = await svc('phoneTest')
    ok('test: the connection check runs against the provider', res.ok && res.accountName === 'Mock Account', JSON.stringify(res))
    eq('test: a trial account is called out in the note', res.isTrial, false)
  }
  {
    // The beginner flow: two boxes, save through the host, verify.
    const SID = 'AC0123456789abcdef0123456789abcdef'
    const TOKEN = 'fedcba9876543210fedcba9876543210'
    eq('wizard: the single-box parser is gone', bridge.__services.has('phoneParseCredentials'), false)

    const badSid = await svc('phoneSaveCredentials', { 'account-sid': 'AC123', 'auth-token': TOKEN })
    ok('wizard: a malformed SID is refused and names the box', !badSid.ok && badSid.message.includes('Account SID 格式'), JSON.stringify(badSid))

    const noToken = await svc('phoneSaveCredentials', { 'account-sid': SID, 'auth-token': '' })
    ok('wizard: with nothing stored, an empty Auth Token is refused', !noToken.ok && noToken.message.includes('Auth Token'), JSON.stringify(noToken))

    const before = bridge.__hostCalls.length
    const saved = await svc('phoneSaveCredentials', { 'account-sid': ` ${SID} `, 'auth-token': TOKEN })
    ok('wizard: saving returns a live verification', saved.ok, JSON.stringify(saved))
    const write = bridge.__hostCalls.slice(before).find((c) => c.name === 'setPluginConfig')
    ok('wizard: the credentials are persisted through the host service', !!write, JSON.stringify(bridge.__hostCalls.slice(before)))
    eq('wizard: both declared keys are patched', Object.keys(write.args.patch).join(','), 'account-sid,auth-token')
    eq('wizard: the SID is trimmed before it is stored', write.args.patch['account-sid'], SID)
    eq('wizard: the patch carries the real token, not a mask', write.args.patch['auth-token'], TOKEN)

    const st = await svc('phoneStatus')
    eq('wizard: status hands the page the editable SID', st.accountSid, SID)
    eq('wizard: status tells the page a token exists', st.hasToken, true)
    ok('wizard: the displayed account stays masked', st.account !== SID && st.account.includes('…'), String(st.account))
  }
  {
    // An empty token box means "keep the stored one" — it must not erase the secret.
    const before = bridge.__hostCalls.length
    const res = await svc('phoneSaveCredentials', { 'account-sid': 'AC0123456789abcdef0123456789abcdef', 'auth-token': '   ' })
    ok('wizard: re-saving with an empty token box succeeds', res.ok, JSON.stringify(res))
    const write = bridge.__hostCalls.slice(before).find((c) => c.name === 'setPluginConfig')
    eq('wizard: only the SID is patched, the stored token is untouched', Object.keys(write.args.patch).join(','), 'account-sid')
  }
  {
    const res = await svc('phoneSaveCredentials', { 'account-sid': 'AC0123456789abcdef0123456789abcdef', 'auth-token': 'not-a-token' })
    ok('wizard: a malformed token is refused and names the box', !res.ok && res.message.includes('Auth Token 格式'), JSON.stringify(res))
  }
  {
    // ── 清除配置: the ONE way to take the account back out ──
    // The token box can only replace a value (empty = keep), so without this the
    // stored credentials could never be removed from the card.
    //
    // "Clear" now also wipes this machine's own data — the number pool, the record book,
    // the recording files and the backfill cursor — so the fixture has to be laid down
    // deterministically first (a half-built book would let a broken clear pass by accident).
    const { clearNumbers } = await import('./numbers.js')
    clearNumbers(root)
    await call('numbers', { action: 'add', number: '+15550001111' })
    await call('numbers', { action: 'add', number: '+15550002222' })
    store.clearLog(root)
    store.clearBackfill(root)
    store.upsertRecord(root, { kind: 'sms', numberId: 'n1', ourNumber: '+15550001111', peer: '+8613800138000', direction: 'out', text: '夹具短信', sid: 'SM_CLEAR_A', status: 'delivered' })
    store.upsertRecord(root, { kind: 'call', numberId: 'n2', ourNumber: '+15550002222', peer: '+8613800138000', direction: 'out', text: '', sid: 'CA_CLEAR_B', status: 'completed' })
    store.setLastPollAt(root, 123456)
    const numbersFile = join(root, 'agent', 'plugins', 'agent-phone', 'data', 'numbers.json')
    const logFile = join(root, 'agent', 'plugins', 'agent-phone', 'data', 'log.json')
    const backfillFile = store.backfillFile(root)
    const recordingsDir = store.recordingsDir(root)
    mkdirSync(recordingsDir, { recursive: true })
    writeFileSync(join(recordingsDir, 'CLEAR_A.mp3'), 'a')
    writeFileSync(join(recordingsDir, 'CLEAR_B.mp3'), 'b')
    store.setBackfillState(root, 'n1', { token: 'TK', floorDays: 7, exhausted: false })
    eq('clear fixture: 号码池里恰好 2 行', JSON.parse(readFileSync(numbersFile, 'utf-8')).numbers.length, 2)
    eq('clear fixture: 本机账本里恰好 2 条记录', store.readLog(root).records.length, 2)
    eq('clear fixture: 录音目录里恰好 2 个文件', readdirSync(recordingsDir).length, 2)
    ok('clear fixture: backfill.json 已生成', existsSync(backfillFile), backfillFile)

    const before = bridge.__hostCalls.length
    const cleared = await svc('phoneClearConfig')
    ok('clear: the clear service answers ok and hands back the fresh status', cleared.ok && cleared.status && cleared.status.configured === false, JSON.stringify(cleared))
    const write = bridge.__hostCalls.slice(before).find((c) => c.name === 'setPluginConfig')
    ok('clear: exactly one config write is made', !!write, JSON.stringify(bridge.__hostCalls.slice(before)))
    eq('clear: credentials are emptied in that write', `${write.args.patch['account-sid']}|${write.args.patch['auth-token']}`, '|')
    ok('clear: the knobs return to their declared defaults',
      write.args.patch['log-keep-days'] === 30 && write.args.patch['record-calls'] === true && write.args.patch.voice === 'zh-female',
      JSON.stringify(write.args.patch))
    const st = await svc('phoneStatus')
    eq('clear: the panel now reads as unconfigured', st.configured, false)
    eq('clear: the editable SID box is empty again', st.accountSid, '')
    eq('clear: no token is reported any more', st.hasToken, false)
    ok('clear: status exposes no cleared secret', !JSON.stringify(st).includes('fedcba'), JSON.stringify(st).slice(0, 120))
    // The clear now reaches this machine's own data too — the counts it reports must match
    // what was really on disk, and every local store must come back empty.
    ok('clear: 服务带回本地清除计数 wiped', cleared.ok && !!cleared.wiped, JSON.stringify(cleared))
    eq('clear: wiped.numbers 记下清掉的 2 个号', cleared.wiped.numbers, 2)
    eq('clear: wiped.records 记下清掉的 2 条记录', cleared.wiped.records, 2)
    eq('clear: wiped.recordings 记下清掉的 2 个录音', cleared.wiped.recordings, 2)
    eq('clear: numbers.json 的号码池已清空', JSON.parse(readFileSync(numbersFile, 'utf-8')).numbers.length, 0)
    eq('clear: numbers.json 的 nextNum 复位为 1', JSON.parse(readFileSync(numbersFile, 'utf-8')).nextNum, 1)
    eq('clear: log.json 的记录已清空', JSON.parse(readFileSync(logFile, 'utf-8')).records.length, 0)
    eq('clear: log.json 的 lastPollAt 复位为 0', JSON.parse(readFileSync(logFile, 'utf-8')).lastPollAt, 0)
    ok('clear: 录音目录已清空或不存在', !existsSync(recordingsDir) || readdirSync(recordingsDir).length === 0, existsSync(recordingsDir) ? JSON.stringify(readdirSync(recordingsDir)) : 'missing')
    eq('clear: backfill.json 已删除', existsSync(backfillFile), false)
    // Idempotent: clearing an already-empty machine reports zeroes, never negative or stale counts.
    const clearedAgain = await svc('phoneClearConfig')
    eq('clear: 幂等——本机已空时 wiped.numbers 为 0', clearedAgain.wiped.numbers, 0)
    eq('clear: 幂等——本机已空时 wiped.records 为 0', clearedAgain.wiped.records, 0)
    eq('clear: 幂等——本机已空时 wiped.recordings 为 0', clearedAgain.wiped.recordings, 0)
    // Put a working account back for the rest of the suite.
    await svc('phoneSaveCredentials', { 'account-sid': 'AC0123456789abcdef0123456789abcdef', 'auth-token': 'fedcba9876543210fedcba9876543210' })
    eq('clear: the account can be connected again afterwards', (await svc('phoneStatus')).configured, true)
  }
  {
    // ── clear, against the REAL host port (pluginsStore.setPluginConfig) ──
    // The pack can only ever clear credentials by sending an empty patch, and whether the host
    // accepts an empty credential is decided by the pack's own options.json. Both directions are
    // asserted here: the shipped declaration must clear, and a `required: true` declaration must
    // be refused by the host — the negative control is what proves the host guard is really in
    // play (a merge-and-write stub would pass both).
    const SID = 'AC0123456789abcdef0123456789abcdef'
    const TOKEN = 'fedcba9876543210fedcba9876543210'
    const configFile = join(configDir, 'config.json')
    const storedConfig = () => JSON.parse(readFileSync(configFile, 'utf-8'))

    // Positive: credentials on disk → clear → both credential keys empty on disk.
    eq('clear (real host): the fixture starts with a stored token', storedConfig()['auth-token'], TOKEN)
    const clearedByHost = await svc('phoneClearConfig')
    ok('clear (real host): the host accepts the cleared patch', clearedByHost.ok, JSON.stringify(clearedByHost))
    eq('clear (real host): account-sid is emptied on disk', storedConfig()['account-sid'], '')
    eq('clear (real host): auth-token is emptied on disk', storedConfig()['auth-token'], '')

    // Negative control: same call, but the FIXTURE's options.json marks the credentials required
    // again (never the repo copy — that declaration is the fix under test).
    await svc('phoneSaveCredentials', { 'account-sid': SID, 'auth-token': TOKEN })
    const optionsFile = join(configDir, 'options.json')
    const shippedOptions = readFileSync(optionsFile, 'utf-8')
    const requiredAgain = JSON.parse(shippedOptions)
    for (const opt of requiredAgain.options) {
      if (opt.key === 'account-sid' || opt.key === 'auth-token') opt.required = true
    }
    writeFileSync(optionsFile, JSON.stringify(requiredAgain, null, 2) + '\n', 'utf-8')

    const refused = await svc('phoneClearConfig')
    ok(
      'clear (negative control): a `required: true` credential declaration is refused by the host guard, not silently accepted',
      !refused.ok && String(refused.message).includes('Option account-sid is required'),
      JSON.stringify(refused),
    )

    // Restore the fixture (and the account is still on disk, since the refused write never landed).
    writeFileSync(optionsFile, shippedOptions, 'utf-8')
    const afterRestore = await svc('phoneStatus')
    eq('clear (negative control): the fixture is restored and the account is still connected', afterRestore.configured, true)
    // Both clears above emptied the pool; the panel block that follows assumes n1/n2 are back.
    // Re-seed n1 first (so it becomes the default again) and n2 second, exactly as before.
    await call('numbers', { action: 'add', number: '+15550001111' })
    await call('numbers', { action: 'add', number: '+15550002222' })
  }
  {
    const res = await svc('phoneNumbers', { action: 'set-default', 'number-id': 'n2' })
    ok('panel: set-default works', res.ok && res.defaultNumber === '+15550002222', JSON.stringify(res))
    const upd = await svc('phoneNumbers', { action: 'update', 'number-id': 'n2', enabled: false })
    eq('panel: a number can be disabled', upd.numbers.find((n) => n.id === 'n2').enabled, false)
    const rm = await svc('phoneNumbers', { action: 'remove', 'number-id': 'n2' })
    ok('panel: a number can be removed', rm.ok && rm.count === 1, JSON.stringify(rm))
    eq('panel: removing the default hands the role to the survivor', rm.defaultNumber, '+15550001111')
  }
  {
    const res = await svc('phoneRecording', { sid: '' })
    ok('recording: an empty id is refused', !res.ok, JSON.stringify(res))
  }
  {
    const res = await svc('phoneMarkRead', { ids: [] })
    eq('mark-read: an empty list is a no-op', res.marked, 0)
  }

  // ── checks are on demand: only a tool call or a panel load touches the network ──
  {
    const at1 = (await svc('phoneStatus')).fetch.at
    eq('on demand: reading the status does not check upstream', (await svc('phoneStatus')).fetch.at, at1)
    const rec = await svc('phoneRecords', { kind: 'sms', limit: 1 })
    ok('on demand: loading the records panel does check, and says when', !!rec.checkedAt, JSON.stringify(rec.checkedAt))
    ok('on demand: the check time moved forward', (await svc('phoneStatus')).fetch.at > at1)
    const one = await backend.__fetch.now()
    ok('on demand: one fetch reports what it did and never throws',
      one.ok && typeof one.received === 'number' && typeof one.statusUpdates === 'number', JSON.stringify(one))

    // The source must not contain a timer at all: that is the guarantee the user asked for.
    const src = readFileSync(join(import.meta.dirname, 'backend.js'), 'utf-8')
    // The wait-code sleep is the pack's only timer, and it is created by a tool call that is
    // already waiting — never by load, by the lifecycle or by anything periodic.
    ok('on demand: no setInterval anywhere, and the only setTimeout is the wait-code sleep',
      !/setInterval\s*\(/.test(src) && (src.match(/setTimeout/g) || []).length === 1, String((src.match(/setTimeout/g) || []).length))
  }
  {
    // The config is still re-read per call, so the panel's knobs keep working with no reload.
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      'account-sid': 'AC0123456789abcdef0123456789abcdef',
      'auth-token': 'fedcba9876543210fedcba9876543210',
      'sms-segments-max': 1,
    }), 'utf-8')
    await svc('setDataRoot', { dataRoot: root })
    eq('config: a changed option is picked up without a reload', (await svc('phoneStatus')).config.segmentsMax, 1)
    {
      const send = await call('sms', { action: 'send', to: '+8613800138000', text: 'ok' })
      ok('config: sending still works after the change', send.ok === true, JSON.stringify(send))
    }
  }
  // ── the worker seat: same module, same tools, and still nothing on a timer ──
  {
    const workerBridge = makeBridge('worker')
    const mod2 = await import(`${pathToFileURL(join(import.meta.dirname, 'backend.js')).href}?seat=worker`)
    const workerDispose = mod2.register(workerBridge)
    await workerBridge.__services.get('setDataRoot')({ dataRoot: root })
    await new Promise((r) => setTimeout(r, 30))
    eq('worker seat: the tools are still registered (the worker bridges calls to main)', workerBridge.__tools.size, 3)
    ok('worker seat: registering and app-ready arm nothing, in either seat',
      workerBridge.__lifecycle.every((fn) => fn({ type: 'app-ready' }) === undefined) && mod2.__fetch.state().at === 0,
      JSON.stringify(mod2.__fetch.state()))
    workerDispose()
  }
  {
    const st = await svc('phoneStatus')
    ok('main seat: the status still reads after a second copy of the module was registered',
      !!st.account && typeof st.fetch.at === 'number', JSON.stringify({ account: st.account, fetch: st.fetch }))
  }
  {
    // The record book survives a reload (the pack is a new module instance each time).
    ok('data: the pool and the book are on disk', existsSync(join(root, 'agent', 'plugins', 'agent-phone', 'data', 'numbers.json')) && existsSync(join(root, 'agent', 'plugins', 'agent-phone', 'data', 'log.json')))
    ok('data: no temp file was left behind', !readFileSync(join(root, 'agent', 'plugins', 'agent-phone', 'data', 'numbers.json'), 'utf-8').includes('.tmp'))
  }

  // ── locale: reported by the UI, remembered + persisted, followed by the tools ──
  {
    const enBadSid = await svc('phoneSaveCredentials', { 'account-sid': 'AC123', 'auth-token': 'x', locale: 'en' })
    ok('locale: a validator error switches to English when the UI reports en',
      !enBadSid.ok && enBadSid.message.includes('Account SID') && !enBadSid.message.includes('格式不对'), JSON.stringify(enBadSid))
    // Tools carry no locale: they follow whatever the services last reported.
    const enAction = await call('sms', { action: 'nonsense' })
    ok('locale: tools follow the remembered locale', !enAction.ok && enAction.message.includes('action must be'), JSON.stringify(enAction))

    const zhBadSid = await svc('phoneSaveCredentials', { 'account-sid': 'AC123', 'auth-token': 'x', locale: 'zh' })
    ok('locale: switching back to zh restores the Chinese message',
      !zhBadSid.ok && zhBadSid.message.includes('Account SID 格式'), JSON.stringify(zhBadSid))
    const zhAction = await call('sms', { action: 'nonsense' })
    ok('locale: tools switch back to Chinese too', !zhAction.ok && zhAction.message.includes('action 只能是'), JSON.stringify(zhAction))

    const persisted = join(root, 'agent', 'plugins', 'agent-phone', 'data', 'locale.json')
    ok('locale: the reported locale is persisted under the data dir', existsSync(persisted))
    eq('locale: the persisted value is the last reported one', JSON.parse(readFileSync(persisted, 'utf-8')).locale, 'zh')
  }

  // ── the failure reason follows the app language, never the fetch language ──
  {
    const storeMod = await import('./store.js')
    const sent = await call('sms', { action: 'send', to: '+8613800008000', text: 'reason probe' })
    const sid = sent.ok ? sent.sid : ''
    ok('reason: a probe message exists to attach a failure to', !!sid, JSON.stringify(sent))
    // Twilio's own shape: a code with no upstream text (the real 30034 trial run).
    storeMod.updateRecordBySid(root, 'sms', sid, { status: 'undelivered', errorCode: 30034, errorRaw: '' })

    // The tools carry no locale of their own (the model has none): the panel's last report is
    // the one in force, which is exactly what these two calls flip.
    await svc('phoneStatus', { locale: 'en' })
    const en = await call('sms', { action: 'inbox' })
    const enReason = (en.messages || []).map((m) => m.error).filter(Boolean)[0] || ''
    ok('reason: the tool output explains the failure (never an empty reason)', enReason.length > 0, JSON.stringify(en.messages))
    ok('reason: in en it names A2P 10DLC and carries no Chinese', enReason.includes('10DLC') && !/[\u4e00-\u9fff]/.test(enReason), enReason)
    ok('reason: the upstream code rides along for support', enReason.includes('30034'), enReason)

    await svc('phoneStatus', { locale: 'zh' })
    const zh = await call('sms', { action: 'inbox' })
    const zhReason = (zh.messages || []).map((m) => m.error).filter(Boolean)[0] || ''
    ok('reason: the same stored record explains itself in the other language too',
      zhReason.length > 0 && /[\u4e00-\u9fff]/.test(zhReason) && zhReason !== enReason, zhReason)

    // And the panel gets the same treatment.
    await svc('phoneStatus', { locale: 'en' })
    const panel = await svc('phoneRecords', { kind: 'sms', limit: 5 })
    const row = (panel.records || []).find((r) => r.errorCode === 30034) || null
    ok('reason: the panel row carries the composed reason', !!row && String(row.errorMessage).includes('10DLC'), JSON.stringify(row && row.errorMessage))
    ok('reason: the row also carries a one-line label for the list', !!row && String(row.errorShort || '').length > 0, JSON.stringify(row && row.errorShort))
    ok('reason: the label is shorter than the explanation (a list must not repeat paragraphs)',
      !!row && String(row.errorShort).length < String(row.errorMessage).length / 2, JSON.stringify({ short: row.errorShort, full: (row.errorMessage || '').length }))
    ok('reason: the short label speaks the panel language as well',
      !!row && /[\u4e00-\u9fff]/.test(String(row.errorShort)) === /[\u4e00-\u9fff]/.test(String(row.errorMessage)), JSON.stringify(row && row.errorShort))

    // The book itself must stay language-free.
    const book = readFileSync(join(root, 'agent', 'plugins', 'agent-phone', 'data', 'log.json'), 'utf-8')
    // A code with no table entry still gets a usable label (never a raw key on screen).
    storeMod.updateRecordBySid(root, 'sms', sid, { status: 'undelivered', errorCode: 99999, errorRaw: '' })
    {
      const panel2 = await svc('phoneRecords', { kind: 'sms', limit: 5 })
      const row2 = (panel2.records || []).find((r) => r.errorCode === 99999) || null
      ok('reason: an unknown code falls back to a generic label, not a locale key',
        !!row2 && String(row2.errorShort).length > 0 && !String(row2.errorShort).includes('reason.short'), JSON.stringify(row2 && row2.errorShort))
      storeMod.updateRecordBySid(root, 'sms', sid, { status: 'undelivered', errorCode: 30034, errorRaw: '' })
    }
    ok('reason: nothing pre-translated is persisted in the book',
      !book.includes('10DLC') && !/\u4e00-\u9fff/.test(book.replace(/\u00a0/g, ' ')), book.slice(0, 200))
  }

  // ── the config card's own controls (the card replaces the host's generic options form) ──
  {
    const st = await svc('phoneStatus')
    ok('card: the knobs come with labels, values and bounds',
      Array.isArray(st.options) && st.options.length === 3,
      JSON.stringify(st.options && st.options.map((o) => o.key)))
    const voice = (st.options || []).find((o) => o.key === 'voice')
    ok(
      'card: the voice knob carries the whole catalogue (pick it as language → voice)',
      voice &&
        voice.type === 'string' &&
        voice.catalog &&
        Array.isArray(voice.catalog.languages) &&
        voice.catalog.languages.length >= 15 &&
        voice.catalog.languages.every((l) => l.code && l.label && Array.isArray(l.voices) && l.voices.length >= 1) &&
        voice.catalog.current &&
        /^Polly\.|^Google\./.test(voice.catalog.current.id || '') &&
        typeof voice.value === 'string',
      JSON.stringify(voice && { type: voice.type, langs: voice.catalog && voice.catalog.languages.length, current: voice.catalog && voice.catalog.current }),
    )
    const stEn = await svc('phoneStatus', { locale: 'en' })
    const voiceEn = (stEn.options || []).find((o) => o.key === 'voice')
    ok(
      'card: the catalogue labels follow the panel language',
      voice &&
        voiceEn &&
        /[\u4e00-\u9fff]/.test(voice.catalog.languages[0].label) &&
        !/[\u4e00-\u9fff]/.test(voiceEn.catalog.languages[0].label),
      JSON.stringify([voice.catalog.languages[0].label, voiceEn.catalog.languages[0].label]),
    )
    ok('card: the label arrives in both languages',
      voice && voice.label && voice.labelEn && voice.label !== voice.labelEn, JSON.stringify(voice))
    const keep = (st.options || []).find((o) => o.key === 'log-keep-days')
    ok('card: a number carries the code-side bounds (options.json declares none)',
      keep && keep.min === 1 && keep.max === 3650, JSON.stringify(keep))

    const saved = await svc('phoneSaveOptions', { patch: { 'log-keep-days': 7, voice: 'en-male' } })
    ok('card: saving reports exactly what changed', saved.ok && saved.saved.length === 2, JSON.stringify(saved))
    const after = await svc('phoneStatus')
    eq('card: the new retention is in force', after.config.keepDays, 7)
    eq('card: the new voice is in force', after.config.voice, 'en-male')
    ok('card: saving a knob keeps the credentials (the host merges the patch)',
      after.configured === true && !JSON.stringify(after).includes('fedcba'), JSON.stringify({ configured: after.configured }))

    const bad = await svc('phoneSaveOptions', { patch: { 'auth-token': 'x' } })
    ok('card: a key options.json does not declare is refused', !bad.ok && bad.message.length > 0, JSON.stringify(bad))
    const clamped = await svc('phoneSaveOptions', { patch: { 'log-keep-days': 99999 } })
    eq('card: an out-of-range number is clamped, never stored raw',
      clamped.ok && clamped.options.find((o) => o.key === 'log-keep-days').value, 3650)
    const back = await svc('phoneSaveOptions', { patch: { 'log-keep-days': 30, 'record-calls': true, voice: 'zh-female' } })
    ok('card: the card can put everything back', back.ok && back.options.find((o) => o.key === 'record-calls').value === true, JSON.stringify(back))
  }

  // ── the provider pages (buy a number) ──
  {
    const st = await svc('phoneStatus')
    ok('links: status carries the provider pages before any number exists',
      !!st.links && st.links.provider === 'Mock' && /^https:\/\//.test(st.links.buyNumber), JSON.stringify(st.links))

    // The first bridge has `require: () => null` (no Electron shell), so the service must say
    // so instead of pretending a page opened.
    const noShell = await svc('phoneOpenExternal', { what: 'buyNumber' })
    ok('links: without a system browser it fails readably', !noShell.ok && noShell.message.length > 0, JSON.stringify(noShell))

    const opened = []
    const browserBridge = makeBridge('main')
    browserBridge.require = async () => ({ shell: { openExternal: async (u) => opened.push(u) } })
    const disposeBrowser = backend.register(browserBridge)
    const svc2 = (name, args) => browserBridge.__services.get(name)(Object.assign({ locale: 'zh' }, args || {}))

    const res = await svc2('phoneOpenExternal', { what: 'buyNumber' })
    ok('links: the buy page opens exactly the adapter’s URL',
      res.ok && opened.length === 1 && opened[0] === st.links.buyNumber, JSON.stringify({ res, opened }))

    // A caller (or a model) must not be able to turn this into "open any URL".
    const injected = await svc2('phoneOpenExternal', { what: 'buyNumber', url: 'https://evil.example/' })
    ok('links: a url passed by the caller is ignored',
      injected.ok && opened.length === 2 && opened[1] === st.links.buyNumber && !opened.includes('https://evil.example/'), JSON.stringify(opened))

    const bogus = await svc2('phoneOpenExternal', { what: '../../etc/passwd' })
    ok('links: an unknown page id fails and names it', !bogus.ok && bogus.message.includes('passwd'), JSON.stringify(bogus))

    disposeBrowser()
  }

  // ── history backfill: the book lives on this machine, so a new device fills it from upstream ──
  // ── history backfill: the book lives on this machine, so a new device fills it from upstream ──
  // ── history backfill: the book lives on this machine, so a new device fills it from upstream ──
  {
    console.log('\n— history backfill —')
    const day = 24 * 3600_000
    const now = Date.now()
    writeFileSync(join(configDir, 'config.json'), JSON.stringify({
      'account-sid': 'AC0123456789abcdef0123456789abcdef',
      'auth-token': 'fedcba9876543210fedcba9876543210',
      'log-keep-days': 30,
    }), 'utf-8')

    // A new machine: empty book, empty pool. Bring the account's number in and seed upstream
    // history the incremental poll can never see (everything older than the last day).
    // `FATIAO_DATA_ROOT` wins over the setDataRoot service, so a dedicated device root is made
    // by swapping the env var — that also gives this block its own empty book and pool.
    const prevRoot = process.env.FATIAO_DATA_ROOT
    const device = join(root, 'history-device')
    process.env.FATIAO_DATA_ROOT = device
    // Number sync builds the adapter (first use) without running the walk.
    const synced = await svc('phoneSyncNumbers')
    const candidate = (synced.candidates || [])[0]
    ok('backfill: the account offers a number to add', !!candidate, JSON.stringify(synced))
    const put = await call('numbers', { action: 'add', number: candidate.phone })
    ok('backfill: a fresh machine puts it in the pool', put.ok, JSON.stringify(put))
    const to = put.ok ? put.added.phone : candidate.phone

    const deep = [
      ['三天前的验证码', now - 3 * day],
      ['十天前的验证码', now - 10 * day],
      ['窗口内最老一条', now - 29 * day],
      ['超出保留期的一条', now - 35 * day],
    ]
    for (const [text, at] of deep) {
      const r = await svc('phoneMockInject', { to, from: '+86100009000', text, at })
      ok(`backfill: seed “${text}” upstream`, r.ok && r.injected, JSON.stringify(r))
    }

    const first = await svc('phoneRecords', { kind: 'sms', limit: 100 })
    const texts = (first.records || []).map((r) => r.text)
    ok('backfill: history older than the incremental window is pulled in',
      texts.includes('三天前的验证码') && texts.includes('十天前的验证码'), JSON.stringify(texts.slice(0, 6)))
    ok('backfill: it walks right up to the keep-days edge', texts.includes('窗口内最老一条'), JSON.stringify(texts.slice(0, 6)))
    ok('backfill: nothing past the keep window is kept',
      !texts.includes('超出保留期的一条'), JSON.stringify(texts.slice(0, 6)))
    ok('backfill: the panel is told what was added and the target window',
      first.history && first.history.added === 3 && first.history.targetDays === 30, JSON.stringify(first.history))
    ok('backfill: an old row lands already read — pages of history must not light the unread badge',
      (first.records || []).some((r) => r.text === '三天前的验证码' && r.read === true),
      JSON.stringify((first.records || []).filter((r) => r.text === '三天前的验证码').map((r) => r.read)))
    const fromAt = first.history && first.history.fromAt
    ok('backfill: fromAt names the oldest row the book now holds',
      Number.isFinite(fromAt) && Math.abs(fromAt - (now - 29 * day)) < 2000, new Date(fromAt || 0).toISOString())

    const second = await svc('phoneRecords', { kind: 'sms', limit: 100 })
    ok('backfill: a later check adds nothing it already has',
      second.history && second.history.added === 0, JSON.stringify(second.history))
    ok('backfill: an explored-out walk stays quiet instead of re-asking upstream forever',
      second.history && second.history.done === true, JSON.stringify(second.history))

    const viaTool = await call('sms', { action: 'inbox', limit: 3 })
    ok('backfill: the tool path hands the model the same progress',
      viaTool.ok && viaTool.history && viaTool.history.targetDays === 30, JSON.stringify(viaTool && viaTool.history))

    // ── a machine that has never seen the account fills several pages in one check ──
    {
      const fresh = join(root, 'fresh-device')
      process.env.FATIAO_DATA_ROOT = fresh
      await svc('phoneSyncNumbers')
      // Same account number as the other device: its pool is empty, so add it there too.
      const put2 = await call('numbers', { action: 'add', number: to })
      ok('backfill: the second fresh machine gets the number into its pool', put2.ok, JSON.stringify(put2))
      const seeds = []
      for (let i = 0; i < 1200; i += 1) {
        const seeded = await svc('phoneMockInject', {
          to,
          from: '+86100009001',
          text: `old-${i}`,
          at: now - 2 * day - i * 30 * 60_000,
        })
        seeds.push(seeded.injected)
      }
      const one = await svc('phoneRecords', { kind: 'sms', limit: 100 })
      ok('backfill: a fresh device takes several pages in its first check',
        one.history && one.history.added >= 900 && one.history.done === false, JSON.stringify(one.history))
      const two = await svc('phoneRecords', { kind: 'sms', limit: 100 })
      ok('backfill: after that it steps exactly one page per check',
        two.history && two.history.added >= 190 && two.history.added <= 200, JSON.stringify(two.history))

      // Keep refreshing the way a person would; the walk must converge and stay duplicate-free.
      let guard = 0
      let last = two
      while (guard < 40 && last.history && last.history.done === false) {
        last = await svc('phoneRecords', { kind: 'sms', limit: 100 })
        guard += 1
      }
      ok('backfill: repeated checks converge on the whole window', last.history && last.history.done === true, JSON.stringify(last.history))
      ok('backfill: the deepest seeded row arrives (the walk really walked)',
        !!store.findRecordBySid(fresh, 'sms', seeds[seeds.length - 1]), String(seeds[seeds.length - 1]))
      ok('backfill: a slightly newer seeded row is in the book too',
        !!store.findRecordBySid(fresh, 'sms', seeds[0]), String(seeds[0]))
      const bookSids = store.readLog(fresh).records.map((r) => r.sid)
      ok('backfill: no duplicates were created by the walk',
        new Set(bookSids).size === bookSids.length, JSON.stringify({ rows: bookSids.length, unique: new Set(bookSids).size }))
      process.env.FATIAO_DATA_ROOT = prevRoot
    }
  }


  dispose()
} finally {
  rmSync(root, { recursive: true, force: true })
}

console.log(`\nbackend.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
