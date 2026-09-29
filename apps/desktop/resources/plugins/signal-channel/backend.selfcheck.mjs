// backend.selfcheck.mjs — end-to-end offline run of the whole channel:
// pairing → daemon → inbound message → agent run → outbox delivery, plus the
// commands, the allowlist, dedupe, sticky session ids and the lifecycle.
//
// Everything is faked: the signal-cli child process (a scripted JSON-RPC peer),
// the host services (a fake bridge) and the runtime paths (env overrides).
// No network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/signal-channel/backend.selfcheck.mjs

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setSpawnForTest } from './jsonrpc.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { CONFIG_KEYS, DEFAULTS, register } from './backend.js'

let passed = 0
let fails = 0

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (ok) passed++
  else fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (cond) passed++
  else fails++
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const ROOM_PEER = '+491711111111'
const OTHER_PEER = '+491722222222'
const ACCOUNT = '+491700000000'
const LINK_URI = 'sgnl://linkdevice?uuid=KvBEikdZXNfW4SXcNXFB&pub_key=BTKN4MZQxRHxkFQnLkYAAAAA'
const ATTACHMENT_B64 = Buffer.from('JPEGBYTES').toString('base64')

// ── fake signal-cli child ──

const children = []

class FakeChild extends EventEmitter {
  constructor(argv) {
    super()
    this.argv = argv
    this.pid = 1000 + children.length
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.killed = []
    this.frames = []
    this.account = argv.includes('-a') ? argv[argv.indexOf('-a') + 1] : ''
    this.sendErrors = [] // FIFO of JSON-RPC error objects to answer `send` with
    // Payload of the next `getAttachment` answer (overridable per test).
    this.attachmentB64 = ATTACHMENT_B64
    this.stdin = {
      write: (chunk) => {
        for (const line of String(chunk).split('\n')) {
          if (!line.trim()) continue
          const req = JSON.parse(line)
          this.frames.push(req)
          queueMicrotask(() => this.answer(req))
        }
        return true
      },
    }
  }

  kill(sig) {
    this.killed.push(sig)
    return true
  }

  reply(id, result) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, 'utf8'))
  }

  replyError(id, code, message, data) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message, data } })}\n`, 'utf8'))
  }

  notify(method, params) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8'))
  }

  answer(req) {
    switch (req.method) {
      case 'startLink':
        this.reply(req.id, { deviceLinkUri: LINK_URI })
        return
      case 'finishLink':
        this.reply(req.id, { number: ACCOUNT })
        return
      case 'listAccounts':
        this.reply(req.id, [{ number: ACCOUNT }])
        return
      case 'getAttachment':
        this.reply(req.id, { data: this.attachmentB64 })
        return
      case 'sendTyping':
        this.reply(req.id, { results: [] })
        return
      case 'send': {
        const next = this.sendErrors.shift()
        if (next) this.replyError(req.id, next.code, next.message, next.data)
        else this.reply(req.id, { timestamp: Date.now(), results: [] })
        return
      }
      default:
        this.reply(req.id, {})
    }
  }

  /** Requests seen for one method (`send` frames carry the real payload). */
  framesOf(method) {
    return this.frames.filter((f) => f.method === method)
  }
}

function fakeSpawn(command, args) {
  const child = new FakeChild(args)
  children.push(child)
  return child
}

// ── fake host bridge ──

function makeBridge(dataRoot) {
  const services = new Map()
  const tools = new Map()
  const settled = []
  const lifecycle = []
  const hostCalls = []
  const runs = []
  const cancels = []
  const ensured = []
  /** Force the next ensureSessionDir to hand back a different (rebound) id. */
  let rebound = null

  const configFile = join(dataRoot, 'agent', 'plugins', 'signal-channel', 'config.json')

  const bridge = {
    dataRoot,
    registerService: (name, fn) => services.set(name, fn),
    registerTool: (name, fn) => tools.set(name, fn),
    onAgentSettled: (fn) => settled.push(fn),
    onLifecycle: (fn) => lifecycle.push(fn),
    host: {
      call: async (name, args) => {
        hostCalls.push({ name, args })
        if (name === 'ensureSessionDir') {
          const sessionId = rebound && args.sessionId === rebound.from ? rebound.to : args.sessionId
          const abs = join(dataRoot, 'sessions', sessionId)
          mkdirSync(abs, { recursive: true })
          ensured.push({ ...args, sessionId, rebound: sessionId !== args.sessionId })
          return { sessionId, relativeDir: `sessions/${sessionId}`, absolutePath: abs, recreated: false }
        }
        if (name === 'agentRun') {
          runs.push(args)
          return { ok: true }
        }
        if (name === 'agentCancel') {
          cancels.push(args)
          return { ok: true, value: { alreadyIdle: false } }
        }
        if (name === 'setPluginConfig') {
          const current = existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
          const next = { ...current, ...(args?.patch || {}) }
          mkdirSync(join(configFile, '..'), { recursive: true })
          writeFileSync(configFile, JSON.stringify(next, null, 2))
          return { ok: true }
        }
        if (name === 'getPluginConfig') {
          return existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {}
        }
        return { ok: true }
      },
    },
  }

  return {
    bridge,
    services,
    tools,
    hostCalls,
    runs,
    cancels,
    ensured,
    configFile,
    fireSettled: (info) => Promise.all(settled.map((fn) => fn(info))),
    fireLifecycle: (event) => Promise.all(lifecycle.map((fn) => fn(event))),
    setRebound: (pair) => {
      rebound = pair
    },
  }
}

/** An inbound `receive` notification in the documented shape. */
function receiveParams(sender, { text = 'hello', timestamp = Date.now(), attachments = [], group = false, sync = false } = {}) {
  const dataMessage = {
    timestamp,
    message: text,
    attachments,
    ...(group ? { groupInfo: { groupId: 'g1', type: 'DELIVER' } } : {}),
  }
  const envelope = {
    source: sender,
    sourceNumber: sender,
    sourceUuid: '11111111-1111-4111-8111-111111111111',
    sourceName: 'Ada',
    sourceDevice: 1,
    timestamp,
    ...(sync ? { syncMessage: { sentMessage: { destination: sender, message: 'typed on my phone' } } } : { dataMessage }),
  }
  return { envelope, account: ACCOUNT }
}

function signalDir(dataRoot) {
  return join(dataRoot, 'agent', 'plugins', 'signal-channel')
}

async function main() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-signal-be-'))
  const sessionsRoot = join(dataRoot, 'sessions')
  mkdirSync(sessionsRoot, { recursive: true })

  // A fake, already-present runtime: the escape hatches are the documented way to
  // run against your own install, and they make this test hermetic.
  const prevJava = process.env.FATIAO_SIGNAL_JAVA
  const prevCli = process.env.FATIAO_SIGNAL_CLI
  const prevDataRoot = process.env.FATIAO_DATA_ROOT
  process.env.FATIAO_SIGNAL_JAVA = '/fake/bin/java'
  process.env.FATIAO_SIGNAL_CLI = '/fake/signal-cli'
  delete process.env.FATIAO_DATA_ROOT

  setSpawnForTest(fakeSpawn)
  const host = makeBridge(dataRoot)
  const dispose = register(host.bridge)

  try {
    // ── registration surface ──
    assertTrue(
      'registers the PORT A services',
      ['status', 'config', 'personaGet', 'personaSet', 'runtimeInstall', 'runtimeDelete', 'pairStart', 'pairCancel', 'logout', 'sync', 'setDataRoot'].every(
        (n) => host.services.has(n),
      ),
    )
    assertTrue('registers the send-file tool', host.tools.has('send-file'))
    assertTrue('returns a disposer', typeof dispose === 'function')

    // ── the config round-trip the settings page depends on ──
    // The page saves by spreading the backend's own snapshot (status.config) and
    // overlaying the edited field, so every declared option MUST be present in
    // that snapshot — a declared-but-unknown key would be silently dropped on the
    // next save.
    const declared = JSON.parse(readFileSync(join(import.meta.dirname, 'options.json'), 'utf8')).options.map((o) => o.key)
    assertTrue(
      'every declared option has a default and a config reader',
      declared.every((k) => CONFIG_KEYS.has(k) && Object.prototype.hasOwnProperty.call(DEFAULTS, k)),
    )
    assert('the declared option list matches the config keys', declared.slice().sort(), [...CONFIG_KEYS].sort())

    // ── boot ──
    await host.services.get('setDataRoot')({ root: dataRoot })
    let st = await host.services.get('status')()
    assert('fresh install is not linked', st.state, 'logged-out')
    assert('no QR before pairing', st.pairing, null)
    assertTrue('runtime is reported ready via the overrides', st.runtime.ready === true)
    assertTrue('status.config carries every declared option', declared.every((k) => Object.prototype.hasOwnProperty.call(st.config, k)))
    assertTrue('no daemon is spawned without an account', children.length === 0)

    // ── pairing ──
    const paired = await host.services.get('pairStart')()
    assert('pairing reports the waiting state', paired.state, 'waiting-link')
    assertTrue('pairing ships the QR as a compact matrix (finder corner dark)', paired.pairing.qr && paired.pairing.qr.size > 0 && Array.isArray(paired.pairing.qr.rows) && paired.pairing.qr.rows.length === paired.pairing.qr.size && paired.pairing.qr.rows[0][0] === '1')
    assert('pairing exposes the raw link uri', paired.pairing.uri, LINK_URI)
    assertTrue('the QR expires in the future', paired.pairing.expiresAt > Date.now())
    assert('pairing announces the state through status too', (await host.services.get('status')()).state, 'waiting-link')

    const pairChild = children[0]
    assert('pairing spawns signal-cli in multi-account mode (no -a)', pairChild.account, '')
    assertTrue('pairing asks for a link uri', pairChild.framesOf('startLink').length === 1)
    assertTrue('pairing waits for the phone with finishLink', pairChild.framesOf('finishLink').length === 1)
    const finish = pairChild.framesOf('finishLink')[0]
    assert('finishLink passes the uri back', finish.params.deviceLinkUri, LINK_URI)
    assert('finishLink names the device', finish.params.deviceName, 'fatiao')

    await sleep(20)
    const savedConfig = JSON.parse(readFileSync(host.configFile, 'utf8'))
    assert('the linked account is persisted', savedConfig.account, ACCOUNT)
    assertTrue('pairing leaves the channel enabled', savedConfig.enabled !== false)
    assertTrue('the pairing child is stopped', pairChild.killed.length === 1)
    assertTrue('the account is masked in the status payload', (await host.services.get('status')()).maskedAccount !== ACCOUNT)

    // The daemon spawns in single-account mode.
    const daemonChild = children.find((c) => c.account === ACCOUNT)
    assertTrue('a daemon child exists for the account', Boolean(daemonChild))
    st = await host.services.get('status')()
    assert('paired channel reports connected', st.state, 'connected')
    assertTrue('status reports the daemon as running', st.connected === true)

    // ── allowlist is fail-closed until the user adds someone ──
    assertTrue('an empty allowlist is flagged for the UI', st.needsAllowlist === true)

    // Allow the two test peers.
    await host.bridge.host.call('setPluginConfig', { patch: { allowedUserIds: `${ROOM_PEER}\n${OTHER_PEER}` } })
    st = await host.services.get('status')()
    assert('two allowlisted contacts', st.allowlistCount, 2)
    assertTrue('the warning clears once the list is filled', st.needsAllowlist === false)

    // ── inbound: a plain text message ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000001 }))
    await sleep(30)
    assert('one agent run happened', host.runs.length, 1)
    const firstRun = host.runs[0]
    assertTrue('the run targets a channel session id', /^plugin_sess_signal_[0-9a-f]{16}$/.test(firstRun.sessionId))
    assert('the goal is the message text', firstRun.goal, '帮我看下这个')
    assert('runs are auto-approved', firstRun.permissionMode, { approvals: 'auto' })
    assertTrue('no attachments for a text message', firstRun.attachments === undefined)
    assert('the first message becomes the session title', host.ensured[0].firstMessage, '帮我看下这个')
    const sessionFile = join(dataRoot, 'agent', 'plugins', 'signal-channel', 'data', 'sessions', `${firstRun.sessionId}.json`)
    assert('the peer map records the sender', JSON.parse(readFileSync(sessionFile, 'utf8')).peerId, ROOM_PEER)
    assert('the peer name is recorded', JSON.parse(readFileSync(sessionFile, 'utf8')).peerName, 'Ada')

    // ── dedupe ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000001 }))
    await sleep(20)
    assert('the same envelope is delivered once', host.runs.length, 1)

    // A different message with the same text must still get through.
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000002 }))
    await sleep(20)
    assert('a new timestamp is a new message', host.runs.length, 2)
    assert('later messages carry no title', host.ensured[1].firstMessage, undefined)

    // ── ignored envelopes ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '群里的', timestamp: 1700000000010, group: true }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '我手机上发的', timestamp: 1700000000011, sync: true }))
    daemonChild.notify('receive', receiveParams('+491799999999', { text: '陌生人', timestamp: 1700000000012 }))
    daemonChild.notify('receive', { envelope: { timestamp: 1700000000013, receiptMessage: { isDelivery: true } }, account: ACCOUNT })
    await sleep(30)
    assert('group, sync, strangers and receipts never run the agent', host.runs.length, 2)
    assert('a denied stranger creates no session', host.ensured.length, 2)

    // ── inbound: a file-only message from a second peer ──
    daemonChild.notify(
      'receive',
      receiveParams(OTHER_PEER, {
        text: '',
        timestamp: 1700000000020,
        attachments: [{ contentType: 'image/jpeg', filename: 'photo.jpg', id: 'att-1', size: 1024 }],
      }),
    )
    await sleep(40)
    assert('the file message runs the agent', host.runs.length, 3)
    const fileRun = host.runs[2]
    assertTrue('a file-only message is titled with a local timestamp', /^\d{14}$/.test(host.ensured[2].firstMessage))
    assert('the file run carries one attachment', fileRun.attachments.length, 1)
    assert('the attachment is a session-relative upload', fileRun.attachments[0].relPath, 'uploads/photo.jpg')
    assert('the attachment size is reported', fileRun.attachments[0].size, 9)
    const uploadedFile = join(sessionsRoot, fileRun.sessionId, 'uploads', 'photo.jpg')
    assertTrue('the file was written into the session uploads dir', existsSync(uploadedFile))
    assert('the file content came from getAttachment', readFileSync(uploadedFile, 'utf8'), 'JPEGBYTES')
    assertTrue('getAttachment was asked for that id', daemonChild.framesOf('getAttachment').some((f) => f.params.id === 'att-1'))
    assertTrue('getAttachment filters by protocol', daemonChild.framesOf('getAttachment').every((f) => f.method === 'getAttachment'))
    const goalForFile = fileRun.goal
    assertTrue('a delivered file needs no placeholder goal', goalForFile === '' || goalForFile === undefined)

    // ── oversize attachment is refused before it is fetched ──
    const before = daemonChild.framesOf('getAttachment').length
    daemonChild.notify(
      'receive',
      receiveParams(OTHER_PEER, {
        text: '',
        timestamp: 1700000000021,
        attachments: [{ id: 'att-big', filename: 'huge.bin', size: 999 * 1024 * 1024 }],
      }),
    )
    await sleep(30)
    assert('an oversize attachment is not fetched', daemonChild.framesOf('getAttachment').length, before)
    const bigRun = host.runs[3]
    assertTrue('the user is told about the failed attachment', String(bigRun.goal).includes('附件下载失败'))

    // ── sticky session id after a tombstone rebound ──
    const otherSession = host.runs[2].sessionId
    host.setRebound({ from: otherSession, to: 'plugin_sess_signal_aabbccddeeff0011' })
    daemonChild.notify('receive', receiveParams(OTHER_PEER, { text: '还在吗', timestamp: 1700000000030 }))
    await sleep(30)
    assert('the rebound id is used for that message', host.runs[4].sessionId, 'plugin_sess_signal_aabbccddeeff0011')
    const ids = JSON.parse(readFileSync(join(signalDir(dataRoot), 'data', 'session-ids.json'), 'utf8'))
    assertTrue(
      'the rebound id is remembered for the room',
      Object.values(ids).includes('plugin_sess_signal_aabbccddeeff0011'),
    )
    daemonChild.notify('receive', receiveParams(OTHER_PEER, { text: '再问一句', timestamp: 1700000000031 }))
    await sleep(30)
    assert('later messages keep using the rebound id', host.runs[5].sessionId, 'plugin_sess_signal_aabbccddeeff0011')

    // ── a large attachment arrives as one base64 stdout frame ──
    // The frame is bigger than the RPC default stdout cap, so the fetch only
    // works when it asks for a cap of its own (otherwise the bytes are dropped
    // and the request dies on its 120s timeout).
    {
      const bigBytes = 9 * 1024 * 1024
      daemonChild.attachmentB64 = Buffer.alloc(bigBytes, 0x41).toString('base64')
      assertTrue('the base64 frame exceeds the default stdout cap', daemonChild.attachmentB64.length > 8 * 1024 * 1024)
      const runsBeforeLarge = host.runs.length
      daemonChild.notify(
        'receive',
        receiveParams(OTHER_PEER, {
          text: '',
          timestamp: 1700000000035,
          attachments: [{ contentType: 'video/mp4', filename: 'clip.mp4', id: 'att-big-ok', size: bigBytes }],
        }),
      )
      // agentRun lands only after the attachment was fetched, so wait for the run
      // instead of guessing a sleep (a dropped frame would never get here).
      for (let i = 0; i < 80 && host.runs.length === runsBeforeLarge; i++) await sleep(25)
      assert('the large attachment run was dispatched', host.runs.length, runsBeforeLarge + 1)
      const largeRun = host.runs.at(-1)
      assert('the large attachment reaches the agent', largeRun.attachments.length, 1)
      assert('the large attachment keeps its real size', largeRun.attachments[0].size, bigBytes)
      const largeFile = join(sessionsRoot, largeRun.sessionId, 'uploads', 'clip.mp4')
      assertTrue('the large attachment was written into uploads/', existsSync(largeFile))
      assert('the large attachment content is intact', statSync(largeFile).size, bigBytes)
      daemonChild.attachmentB64 = ATTACHMENT_B64
    }

    // ── commands never reach the agent ──
    const runsBefore = host.runs.length
    const sendsBefore = daemonChild.framesOf('send').length
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/help', timestamp: 1700000000040 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/status', timestamp: 1700000000041 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/stop', timestamp: 1700000000042 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/new', timestamp: 1700000000043 }))
    await sleep(60)
    assert('commands do not start runs', host.runs.length, runsBefore)
    const cmdSends = daemonChild.framesOf('send').slice(sendsBefore)
    assert('every command answers', cmdSends.length, 4)
    assertTrue('/help lists the commands', cmdSends[0].params.message.includes('/new') && cmdSends[0].params.message.includes('/stop'))
    assertTrue('/status reports the policy', cmdSends[1].params.message.includes('仅白名单'))
    // The /status line must use the same canonical verbose wording the settings
    // page shows (other channel packs say 详细（每步）); a shortened 详细 drifts.
    assertTrue('/status names the verbose level exactly like the settings page', cmdSends[1].params.message.includes('过程消息：详细（每步）'))
    assertTrue('/stop answers', cmdSends[2].params.message.includes('已停止'))
    assertTrue('/new confirms the new session', cmdSends[3].params.message.includes('新会话'))
    assert('all command replies go to the peer', new Set(cmdSends.map((s) => s.params.recipient[0])), new Set([ROOM_PEER]))
    assertTrue('the room rotated', Number(JSON.parse(readFileSync(join(signalDir(dataRoot), 'data', 'rooms.json'), 'utf8'))[ROOM_PEER]) >= 1)
    assertTrue('/stop asked the host to cancel', host.cancels.length === 1)

    // A reply that cannot be sent is queued for the drain, never dropped.
    daemonChild.sendErrors.push({ code: -1, message: 'Failed to send message: transient' })
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/help', timestamp: 1700000000045 }))
    await sleep(60)
    const queuedReplies = readOutbox(join(signalDir(dataRoot), 'data'))
    assert('a failed command reply is queued, not dropped', queuedReplies.length, 1)
    assertTrue('the queued reply is the /help answer', String(queuedReplies[0].text).includes('/new'))
    assert('the queued reply keeps its peer', queuedReplies[0].peer, ROOM_PEER)
    writeOutbox(join(signalDir(dataRoot), 'data'), [])

    // After /new the session id must be a fresh derivation, not the old one.
    const rotatesTo = host.ensured.length
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '新会话里的消息', timestamp: 1700000000050 }))
    await sleep(30)
    assertTrue('the rotated room gets its own session id', host.ensured.length === rotatesTo + 1)
    assertTrue('the rotated session id differs from the previous one', host.runs.at(-1).sessionId !== firstRun.sessionId)

    // ── outbox delivery ──
    const outboxDir = join(signalDir(dataRoot), 'data')
    daemonChild.sendErrors.length = 0
    writeOutbox(outboxDir, [
      { kind: 'text', peer: ROOM_PEER, text: '来自扩展的回复', ts: Date.now(), attempts: 0 },
      { kind: 'file', peer: ROOM_PEER, path: join(dataRoot, 'sessions', 'x.md'), caption: '报告', ts: Date.now(), attempts: 0 },
    ])
    writeFileSync(join(dataRoot, 'sessions', 'x.md'), '# report')
    assert('two entries are queued', (await host.services.get('status')()).outboxPending, 2)
    await host.fireSettled({ sessionId: firstRun.sessionId, runId: 'r1' })
    await sleep(40)
    const drained = daemonChild.framesOf('send').slice(-2)
    assert('the queued text is delivered', drained[0].params.message, '来自扩展的回复')
    assert('the queued file rides as an attachment', drained[1].params.attachments, [join(dataRoot, 'sessions', 'x.md')])
    assert('the file caption rides in the same message', drained[1].params.message, '报告')
    assert('the queue is empty afterwards', (await host.services.get('status')()).outboxPending, 0)

    // ── outbox: a hard failure drops the entry ──
    // (Checked before the rate-limit case: a rate limit puts the whole drain on
    // cooldown, so it has to be the last thing this test does.)
    writeOutbox(outboxDir, [{ kind: 'text', peer: ROOM_PEER, text: '永远不会成功', ts: Date.now(), attempts: 0 }])
    daemonChild.sendErrors.push({ code: -1, message: 'Failed to send message: unregistered user' })
    await host.fireSettled({})
    await sleep(60)
    let queued = readOutbox(outboxDir)
    assert('a permanently rejected entry is dropped', queued.length, 0)

    // A failure notice sent to the peer must not carry a local path.
    const missing = join(sessionsRoot, 'missing-dir-xyz', 'secret-report.md')
    writeOutbox(outboxDir, [{ kind: 'file', peer: ROOM_PEER, path: missing, caption: '', ts: Date.now(), attempts: 0 }])
    const sendsBeforeMissing = daemonChild.framesOf('send').length
    await host.fireSettled({})
    await sleep(60)
    assert('an unreadable file entry is dropped', readOutbox(outboxDir).length, 0)
    const notices = daemonChild.framesOf('send').slice(sendsBeforeMissing).map((f) => String(f.params.message))
    assertTrue('the peer is told the turn failed', notices.some((m) => m.includes('处理失败')))
    // The raw reason is a Node error carrying the absolute path; the notice the
    // peer receives must contain no path separator at all (and no file name).
    assertTrue('the notice hides the local path', notices.every((m) => !m.includes('/') && !m.includes('\\')))
    assertTrue('the notice hides the file name', notices.every((m) => !m.includes('missing-dir') && !m.includes('secret-report')))

    // ── outbox: a rate limit keeps the entry and does not age it ──
    writeOutbox(outboxDir, [{ kind: 'text', peer: ROOM_PEER, text: '限流时会重试', ts: Date.now(), attempts: 0 }])
    // The real error data shape: `{response: <send result>}` where the send
    // result is `{timestamp, results:[{type,retryAfterSeconds}]}`.
    daemonChild.sendErrors.push({
      code: -5,
      message: 'Failed to send message due to rate limiting',
      data: { response: { timestamp: 1700000000900, results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 300 }] } },
    })
    await host.fireSettled({})
    await sleep(40)
    queued = readOutbox(outboxDir)
    assert('a rate-limited entry stays queued', queued.length, 1)
    assert('a rate limit does not age the entry', queued[0].attempts, 0)
    assertTrue('the entry records why it is waiting', typeof queued[0].lastError === 'string')
    // The server's own hint (300s) must beat our fixed 60s cooldown.
    const limited = JSON.parse(readFileSync(join(signalDir(dataRoot), 'data', 'state.json'), 'utf8')).rateLimitedUntil
    assertTrue('the drain honors the server retryAfter hint', Number(limited) - Date.now() > 120_000)
    daemonChild.sendErrors.length = 0

    // ── the send-file tool ──
    writeFileSync(join(dataRoot, 'sessions', 'x.md'), '# report')
    const tool = host.tools.get('send-file')
    const toolOut = await tool({ path: join(dataRoot, 'sessions', 'x.md') }, { sessionId: firstRun.sessionId })
    assert('the tool reports success', toolOut.status, 'ok')
    assert('the tool reports the file name', toolOut.name, 'x.md')
    let toolErr = null
    try {
      await tool({ path: 'relative.md' }, { sessionId: firstRun.sessionId })
    } catch (e) {
      toolErr = e
    }
    assertTrue('the tool requires an absolute path', /绝对路径/.test(String(toolErr?.message)))
    toolErr = null
    try {
      await tool({ path: join(signalDir(dataRoot), 'config.json') }, { sessionId: firstRun.sessionId })
    } catch (e) {
      toolErr = e
    }
    assertTrue('the tool refuses dataRoot/agent', /拒绝发送/.test(String(toolErr?.message)))
    toolErr = null
    try {
      await tool({ path: join(dataRoot, 'sessions', 'x.md') }, {})
    } catch (e) {
      toolErr = e
    }
    assertTrue('the tool fails closed without a session context', /不是 Signal 会话/.test(String(toolErr?.message)))

    // ── persona service ──
    await host.services.get('personaSet')({ text: '你是小发' })
    assert('persona round-trips', (await host.services.get('personaGet')()).text, '你是小发')
    assert('the full config is served to the UI', (await host.services.get('config')()).account, ACCOUNT)

    // ── disable / enable ──
    await host.fireLifecycle({ type: 'plugin-disabled' })
    st = await host.services.get('status')()
    assertTrue('disabling stops the daemon', children.every((c) => c.killed.length > 0))
    assert('a stopped daemon is not reported as connected', st.connected, false)

    // A disabled channel must ignore inbound frames entirely.
    const runsBeforeDisabled = host.runs.length
    await host.bridge.host.call('setPluginConfig', { patch: { enabled: false } })
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '关掉之后', timestamp: 1700000000060 }))
    await sleep(30)
    assert('a disabled channel ignores messages', host.runs.length, runsBeforeDisabled)
    assert('sync reports the disabled state', (await host.services.get('sync')()).state, 'disabled')
    await host.bridge.host.call('setPluginConfig', { patch: { enabled: true } })

    // ── lifecycle: app-ready restarts, before-quit stops ──
    const beforeRestart = children.length
    await host.fireLifecycle({ type: 'app-ready' })
    assert('app-ready spawns exactly one daemon again', children.length, beforeRestart + 1)
    assertTrue('the new daemon is alive', children.at(-1).account === ACCOUNT && children.at(-1).killed.length === 0)
    await host.fireLifecycle({ type: 'app-ready' })
    assert('app-ready is idempotent while running', children.length, beforeRestart + 1)
    await host.fireLifecycle({ type: 'before-quit' })
    const liveDaemons = children.filter((c) => c.account === ACCOUNT && c.killed.length === 0)
    assert('before-quit kills every daemon', liveDaemons.length, 0)

    // ── re-pairing must release the account lock first ──
    await host.fireLifecycle({ type: 'app-ready' })
    assertTrue('a daemon is running before re-pairing', children.filter((c) => c.account === ACCOUNT && c.killed.length === 0).length === 1)
    const churn = children.length
    const runningDaemon = children.findLast((c) => c.account === ACCOUNT && c.killed.length === 0)
    await host.services.get('pairStart')()
    assertTrue('pairing stops the running daemon (signal-cli locks the account)', runningDaemon.killed.length > 0)
    assertTrue('pairing starts a fresh signal-cli', children.length > churn && children.slice(churn).some((c) => c.account === ''))
    await host.services.get('pairCancel')()
    assertTrue('cancelling the pairing clears the QR', (await host.services.get('status')()).pairing === null)

    // ── unlink ──
    mkdirSync(join(dataRoot, 'signal-channel', 'config'), { recursive: true })
    writeFileSync(join(dataRoot, 'signal-channel', 'config', 'account.db'), 'x')
    await host.fireLifecycle({ type: 'app-ready' })
    const unlinked = await host.services.get('logout')()
    assert('unlink clears the local account', unlinked.account, '')
    assert('unlink reports not signed in', unlinked.state, 'logged-out')
    assert('the config file lost the account', JSON.parse(readFileSync(host.configFile, 'utf8')).account, '')
    assertTrue('the local signal-cli account data was removed', !existsSync(join(dataRoot, 'signal-channel', 'config', 'account.db')))
    assertTrue('the peer map was cleared', readdirSync(join(signalDir(dataRoot), 'data', 'sessions')).length === 0)

    // ── the disposer stops everything ──
    dispose()
    assertTrue('dispose kills the daemon', children.filter((c) => c.account === ACCOUNT && c.killed.length === 0).length === 0)

    // Nothing may outlive the disposer: a leaked child would hold signal-cli's
    // account lock and block the next load.
    assert('no signal-cli child survives the disposer', children.filter((c) => c.killed.length === 0).length, 0)
  } finally {
    setSpawnForTest(null)
    if (prevJava === undefined) delete process.env.FATIAO_SIGNAL_JAVA
    else process.env.FATIAO_SIGNAL_JAVA = prevJava
    if (prevCli === undefined) delete process.env.FATIAO_SIGNAL_CLI
    else process.env.FATIAO_SIGNAL_CLI = prevCli
    if (prevDataRoot === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = prevDataRoot
    try {
      rmSync(dataRoot, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }

  console.log(`\nsignal/backend.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
