// index.selfcheck.mjs — end-to-end offline run of the whole channel adapter:
// pairing → daemon → inbound message → deps.runAgent → outbox delivery, plus the
// commands, the allowlist, dedupe, sticky session ids and the lifecycle.
//
// Ported from the standalone pack's backend.selfcheck; the wiring is now
// createRuntime(deps) instead of register(bridge). Everything is faked: the
// signal-cli child process (a scripted JSON-RPC peer), the pack-core deps (a
// fake object with the same contract) and the runtime paths (env overrides).
// No network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/index.selfcheck.mjs

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setSpawnForTest } from './jsonrpc.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { BOT_ID } from './inbound.js'
import { CONFIG_KEYS, DEFAULTS, createRuntime } from './index.js'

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

function derivedSessionId(roomKey) {
  const hash = createHash('sha1').update(String(roomKey), 'utf8').digest('hex')
  return `plugin_sess_bot_${hash.slice(0, 16)}`
}

// ── fake signal-cli child (same scripted peer as the old pack test) ──

const children = []
/** Set before pairing so finishLink stays pending until the test flushes it. */
let deferFinishLink = false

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
    this.sendErrors = []
    this.deferFinish = deferFinishLink
    this.deferred = []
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
    if (req.method === 'finishLink' && this.deferFinish) {
      this.deferred.push(req)
      return
    }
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

  framesOf(method) {
    return this.frames.filter((f) => f.method === method)
  }

  flushDeferred() {
    const list = this.deferred.splice(0)
    const prev = this.deferFinish
    this.deferFinish = false
    for (const req of list) this.answer(req)
    this.deferFinish = prev
  }
}

function fakeSpawn(command, args) {
  const child = new FakeChild(args)
  children.push(child)
  return child
}

// ── fake pack-core deps (CONTRACT.md §deps, in-memory) ──

function makeDeps({ dataRoot, packDir }) {
  const agents = new Map()
  const bindings = new Map() // `${channel}:${botId}` -> agentId
  const sticky = new Map()
  const rotations = new Map()
  const contexts = new Map()
  const calls = { ensure: [], runs: [], cancels: [], events: [] }
  const logs = []
  const packConfig = { enabled: true }
  let rebound = null

  const deps = {
    dataRoot,
    packDir,
    dataDir: (channel) => join(packDir, 'data', 'channels', String(channel)),
    log: (line) => logs.push(String(line)),
    warn: (line) => logs.push(`warn: ${String(line)}`),
    hostRequire: async () => {
      throw new Error('hostRequire unavailable')
    },
    readConfig: () => ({ ...packConfig }),
    writeConfig: async () => {},
    listAgents: () => [...agents.values()],
    getAgent: (agentId) => agents.get(String(agentId)) || null,
    addAgent: (input) => {
      const agent = { id: `a${agents.size + 1}`, name: '', persona: '', reuseFatiaoSkills: false, replyProgress: 'verbose', ...input }
      agents.set(agent.id, agent)
      return agent
    },
    listBindings: () => [...bindings.entries()].map(([key, agentId]) => {
      const [channel, botId] = key.split(':')
      return { agentId, channel, botId }
    }),
    bind: ({ agentId, channel, botId }) => bindings.set(`${channel}:${botId}`, String(agentId)),
    unbind: ({ channel, botId }) => bindings.delete(`${channel}:${botId}`),
    unbindAgent: () => {},
    resolveAgentForBot: (channel, botId) => {
      const id = bindings.get(`${channel}:${botId}`)
      return id ? agents.get(id) || null : null
    },
    roomKeyFor: (agentId, channel, botId, peerKey) => [agentId, channel, botId, peerKey].join('|'),
    sessionIdFor: (roomKey) => {
      const n = rotations.get(roomKey) || 0
      return sticky.get(roomKey) || derivedSessionId(n > 0 ? `${roomKey}#${n}` : roomKey)
    },
    rememberSessionId: (roomKey, sessionId) => sticky.set(roomKey, sessionId),
    rotateRoom: (roomKey) => {
      const n = (rotations.get(roomKey) || 0) + 1
      rotations.set(roomKey, n)
      sticky.delete(roomKey)
      return derivedSessionId(`${roomKey}#${n}`)
    },
    rememberSession: (record) => contexts.set(record.sessionId, { ...record }),
    sessionContext: (sessionId) => contexts.get(String(sessionId)) || null,
    sessionCount: (channel, botId) => [...contexts.values()].filter((r) => r.channel === channel && (!botId || r.botId === botId)).length,
    clearSessionContexts: ({ channel, botId }) => {
      let removed = 0
      for (const [sid, rec] of contexts) {
        if (rec.channel === channel && (!botId || rec.botId === botId)) {
          contexts.delete(sid)
          removed++
        }
      }
      return removed
    },
    ensureSession: async (sessionId, firstMessage) => {
      const sid = rebound && sessionId === rebound.from ? rebound.to : sessionId
      const abs = join(dataRoot, 'sessions', sid)
      mkdirSync(abs, { recursive: true })
      calls.ensure.push({ sessionId: sid, firstMessage, rebound: sid !== sessionId })
      return { sessionId: sid, relativeDir: `sessions/${sid}`, absolutePath: abs, recreated: false }
    },
    runAgent: async (args) => {
      if (args.room) contexts.set(args.sessionId, { sessionId: args.sessionId, ...args.room })
      calls.runs.push(args)
      return { ok: true }
    },
    cancelAgent: async (args) => {
      calls.cancels.push(args)
      return { ok: true, value: { alreadyIdle: false } }
    },
    progressLevelFor: (agent) => agent?.replyProgress || 'verbose',
    onInbound: (event) => calls.events.push(event),
  }

  return {
    deps,
    calls,
    logs,
    agents,
    bindings,
    packConfig,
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

function channelDir(packDir) {
  return join(packDir, 'data', 'channels', 'signal')
}

async function main() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-signal-be-'))
  const packDir = join(dataRoot, 'agent', 'plugins', 'agent-bot')
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  mkdirSync(packDir, { recursive: true })

  // A fake, already-present runtime: the escape hatches are the documented way to
  // run against your own install, and they make this test hermetic.
  const prevJava = process.env.FATIAO_SIGNAL_JAVA
  const prevCli = process.env.FATIAO_SIGNAL_CLI
  process.env.FATIAO_SIGNAL_JAVA = '/fake/bin/java'
  process.env.FATIAO_SIGNAL_CLI = '/fake/signal-cli'

  setSpawnForTest(fakeSpawn)
  const host = makeDeps({ dataRoot, packDir })
  const runtime = createRuntime(host.deps)
  const agent = host.deps.addAgent({ name: '小发', persona: '你是小发', replyProgress: 'chat' })
  host.deps.bind({ agentId: agent.id, channel: 'signal', botId: BOT_ID })

  try {
    // ── registration surface (read-only probing: pairStart/runtimeInstall have
    // side effects and are exercised by the flows below) ──
    assert('status is part of the PORT A surface', (await runtime.service('status')).slug, 'signal')
    assertTrue('globalGet returns the channel config', typeof (await runtime.service('globalGet')).enabled === 'boolean')
    assertTrue('config aliases globalGet', eq(await runtime.service('config'), await runtime.service('globalGet')))
    assert('botsList exposes the single virtual bot', (await runtime.service('botsList')).bots.map((b) => b.id), [BOT_ID])
    assertTrue(
      'unknown channel methods throw',
      (() => {
        try {
          runtime.service('nope', {})
          return false
        } catch (e) {
          return /unknown channel method/.test(String(e?.message || ''))
        }
      })(),
    )
    assert('pairCancel is safe before pairing', (await runtime.service('pairCancel')).slug, 'signal')
    assertTrue('exposes the send-file tool', typeof runtime.tools['send-file'] === 'function')
    assertTrue('agentIdForBot resolves through the binding', runtime.agentIdForBot(BOT_ID) === agent.id)
    assertTrue('an unbound channel resolves to null', runtime.agentIdForBot('nope') === null)

    // ── persona / 过程消息 are gone from the channel config ──
    assertTrue('the channel config has no per-bot persona field', !CONFIG_KEYS.has('persona'))
    assertTrue('the channel config has no per-pack replyProgress field', !CONFIG_KEYS.has('replyProgress'))
    assertTrue('the channel config has no botAgent field', !CONFIG_KEYS.has('botAgent'))
    assertTrue(
      'the remaining channel keys are account-level only',
      ['enabled', 'account', 'dmPolicy', 'allowedUserIds', 'chunkChars', 'chunkDelayMs', 'maxFileMB', 'javaPath', 'cliPath'].every((k) => CONFIG_KEYS.has(k) && Object.prototype.hasOwnProperty.call(DEFAULTS, k)),
    )

    // ── boot: the channel is OFF by default (explicit opt-in) ──
    await runtime.start()
    assert('fresh install is off', (await runtime.service('status')).state, 'disabled')
    assertTrue('no daemon is spawned while disabled', children.length === 0)
    assertTrue('status exposes exactly the single virtual bot', (await runtime.service('status')).bots.map((b) => b.id).join(',') === BOT_ID)

    // Turn the channel on: still no account ⇒ nothing may spawn.
    await runtime.service('globalSet', { enabled: true })
    assert('an enabled but unlinked channel is logged-out', (await runtime.service('status')).state, 'logged-out')
    assertTrue('no daemon without an account', children.length === 0)
    assertTrue('require-runtime is not signalled when overrides are ready', (await runtime.service('status')).runtime.ready === true)

    // ── pairing (finishLink is held so the waiting state is observable) ──
    deferFinishLink = true
    const paired = await runtime.service('pairStart')
    assert('pairing reports the waiting state', paired.state, 'waiting-link')
    assertTrue('pairing ships the QR as a compact matrix (finder corner dark)', paired.pairing.qr && paired.pairing.qr.size > 0 && Array.isArray(paired.pairing.qr.rows) && paired.pairing.qr.rows.length === paired.pairing.qr.size && paired.pairing.qr.rows[0][0] === '1')
    assert('pairing exposes the raw link uri', paired.pairing.uri, LINK_URI)
    assertTrue('the QR expires in the future', paired.pairing.expiresAt > Date.now())
    assert('pairing announces the state through status too', (await runtime.service('status')).state, 'waiting-link')

    const pairChild = children[0]
    assertTrue('finishLink is still pending while waiting for the phone', pairChild.deferred.length === 1)
    pairChild.flushDeferred()
    deferFinishLink = false
    assert('pairing spawns signal-cli in multi-account mode (no -a)', pairChild.account, '')
    assertTrue('pairing asks for a link uri', pairChild.framesOf('startLink').length === 1)
    assertTrue('pairing waits for the phone with finishLink', pairChild.framesOf('finishLink').length === 1)
    const finish = pairChild.framesOf('finishLink')[0]
    assert('finishLink passes the uri back', finish.params.deviceLinkUri, LINK_URI)
    assert('finishLink names the device', finish.params.deviceName, 'fatiao')

    await sleep(20)
    const savedConfig = JSON.parse(readFileSync(join(channelDir(packDir), 'config.json'), 'utf8'))
    assert('the linked account is persisted', savedConfig.account, ACCOUNT)
    assertTrue('pairing leaves the channel enabled', savedConfig.enabled === true)
    assertTrue('the pairing child is stopped', pairChild.killed.length === 1)
    assertTrue('the account is masked in the status payload', (await runtime.service('status')).maskedAccount !== ACCOUNT)

    // The daemon spawns in single-account mode.
    const daemonChild = children.find((c) => c.account === ACCOUNT)
    assertTrue('a daemon child exists for the account', Boolean(daemonChild))
    const st = await runtime.service('status')
    assert('paired channel reports connected', st.state, 'connected')
    assertTrue('status reports the daemon as running', st.connected === true)
    assert('the virtual bot reports the bound agent', st.bots[0].agentId, agent.id)

    // ── allowlist is fail-closed until the user adds someone ──
    assertTrue('an empty allowlist is flagged for the UI', st.needsAllowlist === true)
    // v7: no channel is ever asked to send the first message — the adapter has
    // no proactive-send hook at all.
    assertTrue('no proactive-send hook exists on the signal adapter', typeof runtime.onboardingPeer === 'undefined')

    await runtime.service('globalSet', { allowedUserIds: `${ROOM_PEER}\n${OTHER_PEER}` })
    const st2 = await runtime.service('status')
    assert('two allowlisted contacts', st2.allowlistCount, 2)
    assertTrue('the warning clears once the list is filled', st2.needsAllowlist === false)

    const roomKey = host.deps.roomKeyFor(agent.id, 'signal', BOT_ID, ROOM_PEER)
    const expectedSid = host.deps.sessionIdFor(roomKey)

    // ── inbound: a plain text message ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000001 }))
    await sleep(30)
    assert('one agent run happened', host.calls.runs.length, 1)
    const firstRun = host.calls.runs[0]
    assert('the run targets the room-derived session id', firstRun.sessionId, expectedSid)
    assert('the goal is the message text', firstRun.goal, '帮我看下这个')
    assert('the run carries the bound agent record', firstRun.agent.id, agent.id)
    assert('the room is scoped to the agent and the fixed bot id', [firstRun.room.agentId, firstRun.room.channel, firstRun.room.botId, firstRun.room.peerKey], [agent.id, 'signal', BOT_ID, ROOM_PEER])
    assert('the first message becomes the session title', host.calls.ensure[0].firstMessage, '帮我看下这个')
    assert('the session context records the sender', host.deps.sessionContext(expectedSid).peerKey, ROOM_PEER)
    assertTrue('the inbound event reached the diagnostics ring', host.calls.events.some((e) => e.kind === 'inbound' && e.peerKey === ROOM_PEER))

    // ── dedupe ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000001 }))
    await sleep(20)
    assert('the same envelope is delivered once', host.calls.runs.length, 1)

    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '帮我看下这个', timestamp: 1700000000002 }))
    await sleep(20)
    assert('a new timestamp is a new message', host.calls.runs.length, 2)
    assert('later messages carry no title', host.calls.ensure[1].firstMessage, undefined)

    // ── ignored envelopes ──
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '群里的', timestamp: 1700000000010, group: true }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '我手机上发的', timestamp: 1700000000011, sync: true }))
    daemonChild.notify('receive', receiveParams('+491799999999', { text: '陌生人', timestamp: 1700000000012 }))
    daemonChild.notify('receive', { envelope: { timestamp: 1700000000013, receiptMessage: { isDelivery: true } }, account: ACCOUNT })
    await sleep(30)
    assert('group, sync, strangers and receipts never run the agent', host.calls.runs.length, 2)
    assert('a denied stranger creates no session', host.calls.ensure.length, 2)

    // ── unbound account drops the message (fail-closed) ──
    host.deps.unbind({ channel: 'signal', botId: BOT_ID })
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '没绑智能体', timestamp: 1700000000015 }))
    await sleep(20)
    assert('an unbound account runs nothing', host.calls.runs.length, 2)
    host.deps.bind({ agentId: agent.id, channel: 'signal', botId: BOT_ID })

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
    assert('the file message runs the agent', host.calls.runs.length, 3)
    const fileRun = host.calls.runs[2]
    assertTrue('a file-only message is titled with a local timestamp', /^\d{14}$/.test(host.calls.ensure[2].firstMessage))
    assert('the file run carries one attachment', fileRun.attachments.length, 1)
    assert('the attachment is a session-relative upload', fileRun.attachments[0].relPath, 'uploads/photo.jpg')
    assert('the attachment size is reported', fileRun.attachments[0].size, 9)
    const uploadedFile = join(dataRoot, 'sessions', fileRun.sessionId, 'uploads', 'photo.jpg')
    assertTrue('the file was written into the session uploads dir', existsSync(uploadedFile))
    assert('the file content came from getAttachment', readFileSync(uploadedFile, 'utf8'), 'JPEGBYTES')
    assertTrue('getAttachment was asked for that id', daemonChild.framesOf('getAttachment').some((f) => f.params.id === 'att-1'))
    assertTrue('a delivered file needs no placeholder goal', fileRun.goal === '' || fileRun.goal === undefined)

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
    assertTrue('the user is told about the failed attachment', String(host.calls.runs[3].goal).includes('附件下载失败'))

    // ── sticky session id after a tombstone rebound ──
    const otherRoomKey = host.deps.roomKeyFor(agent.id, 'signal', BOT_ID, OTHER_PEER)
    const otherSession = host.calls.runs[2].sessionId
    host.setRebound({ from: otherSession, to: 'plugin_sess_bot_aabbccddeeff0011' })
    daemonChild.notify('receive', receiveParams(OTHER_PEER, { text: '还在吗', timestamp: 1700000000030 }))
    await sleep(30)
    assert('the rebound id is used for that message', host.calls.runs[4].sessionId, 'plugin_sess_bot_aabbccddeeff0011')
    assert('later messages keep using the rebound id', host.deps.sessionIdFor(otherRoomKey), 'plugin_sess_bot_aabbccddeeff0011')
    host.setRebound(null)

    // ── a large attachment arrives as one base64 stdout frame ──
    {
      const bigBytes = 9 * 1024 * 1024
      daemonChild.attachmentB64 = Buffer.alloc(bigBytes, 0x41).toString('base64')
      assertTrue('the base64 frame exceeds the default stdout cap', daemonChild.attachmentB64.length > 8 * 1024 * 1024)
      const runsBeforeLarge = host.calls.runs.length
      daemonChild.notify(
        'receive',
        receiveParams(OTHER_PEER, {
          text: '',
          timestamp: 1700000000035,
          attachments: [{ contentType: 'video/mp4', filename: 'clip.mp4', id: 'att-big-ok', size: bigBytes }],
        }),
      )
      for (let i = 0; i < 80 && host.calls.runs.length === runsBeforeLarge; i++) await sleep(25)
      assert('the large attachment run was dispatched', host.calls.runs.length, runsBeforeLarge + 1)
      const largeRun = host.calls.runs.at(-1)
      assert('the large attachment reaches the agent', largeRun.attachments.length, 1)
      assert('the large attachment keeps its real size', largeRun.attachments[0].size, bigBytes)
      const largeFile = join(dataRoot, 'sessions', largeRun.sessionId, 'uploads', 'clip.mp4')
      assertTrue('the large attachment was written into uploads/', existsSync(largeFile))
      assert('the large attachment content is intact', statSync(largeFile).size, bigBytes)
      daemonChild.attachmentB64 = ATTACHMENT_B64
    }

    // ── commands never reach the agent ──
    const runsBefore = host.calls.runs.length
    const sendsBefore = daemonChild.framesOf('send').length
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/help', timestamp: 1700000000040 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/status', timestamp: 1700000000041 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/stop', timestamp: 1700000000042 }))
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/new', timestamp: 1700000000043 }))
    await sleep(60)
    assert('commands do not start runs', host.calls.runs.length, runsBefore)
    const cmdSends = daemonChild.framesOf('send').slice(sendsBefore)
    assert('every command answers', cmdSends.length, 4)
    assertTrue('/help lists the commands', cmdSends[0].params.message.includes('/new') && cmdSends[0].params.message.includes('/stop'))
    assertTrue('/status reports the policy', cmdSends[1].params.message.includes('仅白名单'))
    // /status must read 过程消息 from the AGENT record (chat here, not the old
    // per-pack verbose default).
    assertTrue('/status names the level from the agent record', cmdSends[1].params.message.includes('过程消息：只发进度'))
    assertTrue('/stop answers', cmdSends[2].params.message.includes('已停止'))
    assertTrue('/new confirms the new session', cmdSends[3].params.message.includes('新会话'))
    assert('all command replies go to the peer', new Set(cmdSends.map((s) => s.params.recipient[0])), new Set([ROOM_PEER]))
    assertTrue('/stop asked the core to cancel', host.calls.cancels.length === 1)

    // A reply that cannot be sent is queued for the drain, never dropped.
    daemonChild.sendErrors.push({ code: -1, message: 'Failed to send message: transient' })
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '/help', timestamp: 1700000000045 }))
    await sleep(60)
    const queuedReplies = readOutbox(channelDir(packDir))
    assert('a failed command reply is queued, not dropped', queuedReplies.length, 1)
    assertTrue('the queued reply is the /help answer', String(queuedReplies[0].text).includes('/new'))
    assert('the queued reply keeps its peer', queuedReplies[0].peer, ROOM_PEER)
    writeOutbox(channelDir(packDir), [])

    // After /new the session id must be a fresh derivation, not the old one.
    const rotatesTo = host.calls.ensure.length
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '新会话里的消息', timestamp: 1700000000050 }))
    await sleep(30)
    assertTrue('the rotated room gets its own session id', host.calls.ensure.length === rotatesTo + 1)
    assertTrue('the rotated session id differs from the previous one', host.calls.runs.at(-1).sessionId !== firstRun.sessionId)

    // ── outbox delivery ──
    const outboxDir = channelDir(packDir)
    daemonChild.sendErrors.length = 0
    writeOutbox(outboxDir, [
      { kind: 'text', peer: ROOM_PEER, text: '来自扩展的回复', ts: Date.now(), attempts: 0 },
      { kind: 'file', peer: ROOM_PEER, path: join(dataRoot, 'sessions', 'x.md'), caption: '报告', ts: Date.now(), attempts: 0 },
    ])
    writeFileSync(join(dataRoot, 'sessions', 'x.md'), '# report')
    assert('two entries are queued', (await runtime.service('status')).outboxPending, 2)
    await runtime.service('sync')
    await sleep(40)
    const drained = daemonChild.framesOf('send').slice(-2)
    assert('the queued text is delivered', drained[0].params.message, '来自扩展的回复')
    assert('the queued file rides as an attachment', drained[1].params.attachments, [join(dataRoot, 'sessions', 'x.md')])
    assert('the file caption rides in the same message', drained[1].params.message, '报告')
    assert('the queue is empty afterwards', (await runtime.service('status')).outboxPending, 0)

    // ── outbox: a hard failure drops the entry ──
    // (Checked before the rate-limit case: a rate limit puts the whole drain on
    // cooldown, so it has to be the last thing this test does.)
    writeOutbox(outboxDir, [{ kind: 'text', peer: ROOM_PEER, text: '永远不会成功', ts: Date.now(), attempts: 0 }])
    daemonChild.sendErrors.push({ code: -1, message: 'Failed to send message: unregistered user' })
    await runtime.service('sync')
    await sleep(60)
    let queued = readOutbox(outboxDir)
    assert('a permanently rejected entry is dropped', queued.length, 0)

    // A failure notice sent to the peer must not carry a local path.
    const missing = join(dataRoot, 'sessions', 'missing-dir-xyz', 'secret-report.md')
    writeOutbox(outboxDir, [{ kind: 'file', peer: ROOM_PEER, path: missing, caption: '', ts: Date.now(), attempts: 0 }])
    const sendsBeforeMissing = daemonChild.framesOf('send').length
    await runtime.service('sync')
    await sleep(60)
    assert('an unreadable file entry is dropped', readOutbox(outboxDir).length, 0)
    const notices = daemonChild.framesOf('send').slice(sendsBeforeMissing).map((f) => String(f.params.message))
    assertTrue('the peer is told the turn failed', notices.some((m) => m.includes('处理失败')))
    assertTrue('the notice hides the local path', notices.every((m) => !m.includes('/') && !m.includes('\\')))
    assertTrue('the notice hides the file name', notices.every((m) => !m.includes('missing-dir') && !m.includes('secret-report')))

    // ── outbox: a rate limit keeps the entry and does not age it ──
    writeOutbox(outboxDir, [{ kind: 'text', peer: ROOM_PEER, text: '限流时会重试', ts: Date.now(), attempts: 0 }])
    daemonChild.sendErrors.push({
      code: -5,
      message: 'Failed to send message due to rate limiting',
      data: { response: { timestamp: 1700000000900, results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 300 }] } },
    })
    await runtime.service('sync')
    await sleep(40)
    queued = readOutbox(outboxDir)
    assert('a rate-limited entry stays queued', queued.length, 1)
    assert('a rate limit does not age the entry', queued[0].attempts, 0)
    assertTrue('the entry records why it is waiting', typeof queued[0].lastError === 'string')
    const limited = JSON.parse(readFileSync(join(outboxDir, 'state.json'), 'utf8')).rateLimitedUntil
    assertTrue('the drain honors the server retryAfter hint', Number(limited) - Date.now() > 120_000)
    daemonChild.sendErrors.length = 0

    // ── the send-file tool ──
    writeFileSync(join(dataRoot, 'sessions', 'x.md'), '# report')
    const tool = runtime.tools['send-file']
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
      await tool({ path: join(channelDir(packDir), 'config.json') }, { sessionId: firstRun.sessionId })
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

    // ── disable / enable ──
    await runtime.service('globalSet', { enabled: false })
    assert('a stopped daemon is not reported as connected', (await runtime.service('status')).connected, false)
    const runsBeforeDisabled = host.calls.runs.length
    daemonChild.notify('receive', receiveParams(ROOM_PEER, { text: '关掉之后', timestamp: 1700000000060 }))
    await sleep(30)
    assert('a disabled channel ignores messages', host.calls.runs.length, runsBeforeDisabled)
    assert('sync reports the disabled state', (await runtime.service('sync')).state, 'disabled')

    // The pack-level gateway switch also stops everything.
    await runtime.service('globalSet', { enabled: true })
    host.packConfig.enabled = false
    assert('the gateway switch disables the channel', (await runtime.service('status')).state, 'disabled')
    host.packConfig.enabled = true

    // ── lifecycle: start() reconnects, stop() kills ──
    runtime.stop()
    const beforeRestart = children.length
    await runtime.start()
    assert('start() spawns exactly one daemon again', children.length, beforeRestart + 1)
    assertTrue('the new daemon is alive', children.at(-1).account === ACCOUNT && children.at(-1).killed.length === 0)
    await runtime.start()
    assert('start() is idempotent while running', children.length, beforeRestart + 1)
    runtime.stop()
    const liveDaemons = children.filter((c) => c.account === ACCOUNT && c.killed.length === 0)
    assert('stop() kills every daemon', liveDaemons.length, 0)

    // ── re-pairing must release the account lock first ──
    await runtime.start()
    assertTrue('a daemon is running before re-pairing', children.filter((c) => c.account === ACCOUNT && c.killed.length === 0).length === 1)
    const churn = children.length
    const runningDaemon = children.findLast((c) => c.account === ACCOUNT && c.killed.length === 0)
    await runtime.service('pairStart')
    assertTrue('pairing stops the running daemon (signal-cli locks the account)', runningDaemon.killed.length > 0)
    assertTrue('pairing starts a fresh signal-cli', children.length > churn && children.slice(churn).some((c) => c.account === ''))
    await runtime.service('pairCancel')
    assertTrue('cancelling the pairing clears the QR', (await runtime.service('status')).pairing === null)

    // ── unlink ──
    mkdirSync(join(dataRoot, 'signal-channel', 'config'), { recursive: true })
    writeFileSync(join(dataRoot, 'signal-channel', 'config', 'account.db'), 'x')
    await runtime.start()
    const unlinked = await runtime.service('logout')
    assert('unlink clears the local account', unlinked.account, '')
    assert('unlink reports not signed in', unlinked.state, 'logged-out')
    assert('the config file lost the account', JSON.parse(readFileSync(join(channelDir(packDir), 'config.json'), 'utf8')).account, '')
    assertTrue('the local signal-cli account data was removed', !existsSync(join(dataRoot, 'signal-channel', 'config', 'account.db')))
    assertTrue('the delivered id file was removed by unlink', !existsSync(join(channelDir(packDir), 'delivered.json')))
    assert('the session contexts were cleared', host.deps.sessionCount('signal', BOT_ID), 0)

    // ── stop() is safe twice (contract) ──
    runtime.stop()
    runtime.stop()
    assertTrue('stop() is idempotent', children.filter((c) => c.killed.length === 0).length === 0)
  } finally {
    setSpawnForTest(null)
    if (prevJava === undefined) delete process.env.FATIAO_SIGNAL_JAVA
    else process.env.FATIAO_SIGNAL_JAVA = prevJava
    if (prevCli === undefined) delete process.env.FATIAO_SIGNAL_CLI
    else process.env.FATIAO_SIGNAL_CLI = prevCli
    for (const dir of [dataRoot, packDir]) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    }
  }

  console.log(`\nsignal/index.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
