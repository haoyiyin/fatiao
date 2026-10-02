// index.selfcheck.mjs — end-to-end offline run of the multi-account Signal
// adapter: TWO accounts in ONE shared signal-cli process, driven by one scripted
// JSON-RPC peer.
//
// What this locks (frozen multi-account shape):
//   * ONE daemon for N accounts, launched WITHOUT `-a` (multi-account mode);
//   * inbound is routed by the notification's `account` → botId → that bot's
//     agent / roomKey / session, with per-account dedupe and allowlist;
//   * outbound ALWAYS carries the sender `account`;
//   * an unknown number is dropped (fail-closed) and there is NO user-visible
//     `unmanaged` surface at all;
//   * enabling/disabling or logging out ONE account leaves the others running;
//   * a failed pairing cannot corrupt an already-linked account;
//   * the legacy id `default` still resolves.
//
// NEGATIVE CONTROLS (mutant guards — each would fail on a single-account mutant):
//   * "single -a daemon": the shared argv must never contain `-a`;
//   * "shared dedupe key": the SAME envelope id arriving on two accounts must be
//     delivered twice — a botId-less dedupe key would swallow the second;
//   * "send without account": outbound refuses (see outbound.selfcheck), the drain
//     drops an outbox entry that carries no botId, and every wire `send` here
//     names its account.
//
// Everything is faked: the signal-cli child, the pack-core deps, the data dirs.
// No network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/index.selfcheck.mjs

import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { setSpawnForTest } from './jsonrpc.js'
import { readOutbox, writeOutbox } from './outbox.js'
import { BOT_ID } from './inbound.js'
import { CONFIG_KEYS, createRuntime } from './index.js'
import { readBots } from './bots.js'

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
async function waitFor(cond, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    if (cond()) return true
    if (Date.now() > end) return false
    await sleep(10)
  }
}

// Two linked accounts + one draft + an unknown number.
const ACC_LEGACY = '+491710000010'
const ACC_SECOND = '+491710000020'
const ACC_NEW = '+491710000030'
const ACC_UNKNOWN = '+491710000099'
const PEER = '+491710000011'
const PEER2 = '+491710000012'
const LINK_URI = 'sgnl://linkdevice?uuid=KvBEikdZXNfW4SXcNXFB&pub_key=BTKN4MZQxRHxkFQnLkYAAAAA'
const ATTACHMENT_B64 = Buffer.from('JPEGBYTES').toString('base64')

function derivedSessionId(roomKey) {
  const hash = createHash('sha1').update(String(roomKey), 'utf8').digest('hex')
  return `plugin_sess_bot_${hash.slice(0, 16)}`
}

// ── fake signal-cli child (scripted JSON-RPC peer) ──

const children = []
/** Controls the NEXT pairing child (finishLink outcome). */
let pairOutcome = { defer: false, fail: false, number: ACC_NEW }

class FakeChild extends EventEmitter {
  constructor(argv) {
    super()
    this.argv = argv
    this.pid = 1000 + children.length
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.killed = []
    this.frames = []
    // In multi-account mode the daemon is ALWAYS spawned without -a.
    this.account = argv.includes('-a') ? argv[argv.indexOf('-a') + 1] : ''
    this.sendErrors = []
    this.deferFinish = pairOutcome.defer
    this.failFinish = pairOutcome.fail
    this.linkNumber = pairOutcome.number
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
    switch (req.method) {
      case 'startLink':
        this.reply(req.id, { deviceLinkUri: LINK_URI })
        return
      case 'finishLink':
        if (this.deferFinish) {
          this.deferred.push(req)
          return
        }
        if (this.failFinish) {
          this.replyError(req.id, -1, 'link rejected by the phone')
          return
        }
        this.reply(req.id, { number: this.linkNumber })
        return
      case 'listAccounts':
        this.reply(req.id, [{ number: ACC_LEGACY }, { number: ACC_SECOND }])
        return
      case 'deleteLocalAccountData':
        this.reply(req.id, {})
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
}

function fakeSpawn(command, args) {
  const child = new FakeChild(args)
  children.push(child)
  return child
}

function liveDaemons() {
  return children.filter((c) => c.account === '' && c.killed.length === 0)
}

// ── fake pack-core deps ──

function makeDeps({ dataRoot, packDir }) {
  const agents = new Map()
  const bindings = new Map() // `${channel}:${botId}` -> agentId
  const sticky = new Map()
  const rotations = new Map()
  const contexts = new Map()
  const calls = { ensure: [], runs: [], cancels: [], events: [] }
  const logs = []
  const packConfig = { enabled: true }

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
    ensureSession: async (sessionId, firstMessage, target) => {
      const abs = join(dataRoot, 'sessions', sessionId)
      mkdirSync(abs, { recursive: true })
      calls.ensure.push({ sessionId, firstMessage, target })
      return { sessionId, relativeDir: `sessions/${sessionId}`, absolutePath: abs, recreated: false }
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

  return { deps, calls, logs, agents, bindings, packConfig }
}

/** An inbound `receive` notification carrying the RECEIVING account. */
function receiveParams(account, sender, { text = 'hello', timestamp = Date.now(), attachments = [], group = false, sync = false } = {}) {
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
  return { envelope, account }
}

async function main() {
  const dataRoot = mkdtempSync(join(tmpdir(), 'fatiao-signal-ma-'))
  const packDir = join(dataRoot, 'agent', 'plugins', 'agent-bot')
  const channelDir = join(packDir, 'data', 'channels', 'signal')
  mkdirSync(join(dataRoot, 'sessions'), { recursive: true })
  mkdirSync(channelDir, { recursive: true })

  const prevJava = process.env.FATIAO_SIGNAL_JAVA
  const prevCli = process.env.FATIAO_SIGNAL_CLI
  process.env.FATIAO_SIGNAL_JAVA = '/fake/bin/java'
  process.env.FATIAO_SIGNAL_CLI = '/fake/signal-cli'

  // Two linked accounts, both enabled.
  writeFileSync(
    join(channelDir, 'bots.json'),
    JSON.stringify({
      version: 1,
      nextNum: 3,
      bots: [
        { id: BOT_ID, label: '主号', enabled: true, createdAt: 1, account: ACC_LEGACY, hasAccount: true },
        { id: 's2', label: '二号', enabled: true, createdAt: 2, account: ACC_SECOND, hasAccount: true },
      ],
    }, null, 2),
  )
  // Per-account allowlists (the same peer is allowed on BOTH on purpose).
  for (const id of [BOT_ID, 's2']) {
    mkdirSync(join(channelDir, 'accounts', id), { recursive: true })
    writeFileSync(
      join(channelDir, 'accounts', id, 'config.json'),
      JSON.stringify({ dmPolicy: 'allowlist', allowedUserIds: `${PEER}\n${PEER2}` }, null, 2),
    )
  }
  writeFileSync(join(channelDir, 'config.json'), JSON.stringify({ enabled: true, chunkDelayMs: 0 }, null, 2))

  setSpawnForTest(fakeSpawn)
  const host = makeDeps({ dataRoot, packDir })
  const runtime = createRuntime(host.deps)
  const agentA = host.deps.addAgent({ name: '小发', persona: 'A', replyProgress: 'chat' })
  const agentB = host.deps.addAgent({ name: '小号', persona: 'B', replyProgress: 'chat' })
  host.deps.bind({ agentId: agentA.id, channel: 'signal', botId: BOT_ID })
  host.deps.bind({ agentId: agentB.id, channel: 'signal', botId: 's2' })

  const service = (method, args) => runtime.service(method, args)

  try {
    // ── PORT A surface ──
    const capsModule = await import('./index.js')
    assertTrue('caps declare multi-account', capsModule.caps.multiAccount === true && capsModule.caps.bots === true && capsModule.caps.pair === true)
    const st0 = await service('status')
    assert('status is part of the PORT A surface', st0.slug, 'signal')
    assert('there is no hard cap (0 = unlimited)', st0.maxBots, 0)
    assert('both accounts are reported', st0.botCount, 2)
    assert('botsList exposes both account ids', (await service('botsList')).bots.map((b) => b.id).sort(), [BOT_ID, 's2'].sort())
    assertTrue('the channel config keeps only channel-wide keys', !CONFIG_KEYS.has('account') && !CONFIG_KEYS.has('allowedUserIds') && CONFIG_KEYS.has('enabled') && CONFIG_KEYS.has('chunkChars'))
    assertTrue('unknown channel methods throw', (() => {
      try {
        service('nope', {})
        return false
      } catch (e) {
        return /unknown channel method/.test(String(e?.message || ''))
      }
    })())
    // runtimeDelete must refuse while any account record exists.
    assertTrue('runtimeDelete is refused while accounts exist', await (async () => {
      try {
        await service('runtimeDelete')
        return false
      } catch (e) {
        return e?.code === 'E_ACCOUNTS_EXIST'
      }
    })())
    assertTrue('allowlistText returns the per-account list', String((await service('allowlistText', { botId: BOT_ID })).text).includes(PEER))

    // ── ONE shared daemon, no `-a` ──
    await runtime.start()
    assert('start() spawns exactly one daemon for two accounts', children.length, 1)
    const daemonChild = children[0]
    assertTrue('the daemon runs in multi-account mode (no -a)', !daemonChild.argv.includes('-a'))
    assert('the daemon account is empty (multi-account seat)', daemonChild.account, '')
    assert('the daemon reports connected', (await service('status')).state, 'connected')
    await runtime.start()
    assert('start() is idempotent while running', children.length, 1)

    // ── inbound routing: account → botId → agent/roomKey/session ──
    const roomA = host.deps.roomKeyFor(agentA.id, 'signal', BOT_ID, PEER)
    const roomB = host.deps.roomKeyFor(agentB.id, 'signal', 's2', PEER)
    const sidA = host.deps.sessionIdFor(roomA)
    const sidB = host.deps.sessionIdFor(roomB)
    // SAME peer and SAME envelope id on BOTH accounts: the dedupe key is per
    // account, so both must be delivered (mutant guard: shared dedupe key).
    daemonChild.notify('receive', receiveParams(ACC_LEGACY, PEER, { text: '给主号', timestamp: 1700000000001 }))
    daemonChild.notify('receive', receiveParams(ACC_SECOND, PEER, { text: '给二号', timestamp: 1700000000001 }))
    await waitFor(() => host.calls.runs.length === 2)
    assert('the same envelope id on two accounts yields two runs', host.calls.runs.length, 2)
    const runA = host.calls.runs.find((r) => r.sessionId === sidA)
    const runB = host.calls.runs.find((r) => r.sessionId === sidB)
    assert('account A routed to its own agent/room/session', [runA.agent.id, runA.room.botId, runA.room.agentId], [agentA.id, BOT_ID, agentA.id])
    assert('account B routed to its own agent/room/session', [runB.agent.id, runB.room.botId, runB.room.agentId], [agentB.id, 's2', agentB.id])
    assertTrue('the two rooms (same peer) are distinct', roomA !== roomB)
    assertTrue('the two sessions (same peer) are distinct', sidA !== sidB)
    // Lane F: each ensureSession call carries this account's own titler target.
    const targetA = host.calls.ensure.find((e) => e.sessionId === sidA).target
    const targetB = host.calls.ensure.find((e) => e.sessionId === sidB).target
    assert('account A target bot id', targetA.botId, BOT_ID)
    assert('account B target bot id', targetB.botId, 's2')
    assert('target channel id', targetA.channel, 'signal')
    assert('account A target agent', targetA.agent.id, agentA.id)
    assertTrue('the two goals are not crossed', runA.goal === '给主号' && runB.goal === '给二号')

    // dedupe still works PER account.
    daemonChild.notify('receive', receiveParams(ACC_LEGACY, PEER, { text: '给主号', timestamp: 1700000000001 }))
    await sleep(30)
    assert('a repeat on the same account is deduped', host.calls.runs.length, 2)

    // ── per-account state isolation ──
    const stateA = JSON.parse(readFileSync(join(channelDir, 'accounts', BOT_ID, 'state.json'), 'utf8'))
    const stateB = JSON.parse(readFileSync(join(channelDir, 'accounts', 's2', 'state.json'), 'utf8'))
    assertTrue('account A recorded its own inbound', Number(stateA.lastInboundAt) > 0)
    assertTrue('account B recorded its own inbound', Number(stateB.lastInboundAt) > 0)
    const deliveredA = JSON.parse(readFileSync(join(channelDir, 'accounts', BOT_ID, 'delivered.json'), 'utf8')).ids
    const deliveredB = JSON.parse(readFileSync(join(channelDir, 'accounts', 's2', 'delivered.json'), 'utf8')).ids
    assertTrue('delivered ids are per-account files', deliveredA.length === 1 && deliveredB.length === 1)

    // ── outbound carries the RIGHT account ──
    // A pack-answered command to account B must leave through account B.
    daemonChild.notify('receive', receiveParams(ACC_SECOND, PEER2, { text: '/help', timestamp: 1700000000002 }))
    await waitFor(() => daemonChild.framesOf('send').some((f) => String(f.params?.message || '').includes('/new')))
    const helpFrame = daemonChild.framesOf('send').find((f) => String(f.params?.message || '').includes('/new'))
    assert('the command reply names account B', helpFrame.params.account, ACC_SECOND)
    assertTrue('the command reply targets the B peer', helpFrame.params.recipient[0] === PEER2)
    const typingFrames = daemonChild.framesOf('sendTyping')
    assertTrue('typing frames always name an account', typingFrames.length > 0 && typingFrames.every((f) => typeof f.params.account === 'string' && f.params.account))

    // Outbox drain: each entry is delivered through ITS account.
    daemonChild.sendErrors.length = 0
    writeOutbox(channelDir, [
      { kind: 'text', botId: BOT_ID, peer: PEER, text: 'from legacy', ts: Date.now(), attempts: 0 },
      { kind: 'text', botId: 's2', peer: PEER, text: 'from s2', ts: Date.now(), attempts: 0 },
    ])
    await service('sync')
    await waitFor(() => daemonChild.framesOf('send').some((f) => f.params?.message === 'from s2'))
    const legacyFrame = daemonChild.framesOf('send').find((f) => f.params?.message === 'from legacy')
    const secondFrame = daemonChild.framesOf('send').find((f) => f.params?.message === 'from s2')
    assert('the legacy entry is sent as account A', legacyFrame.params.account, ACC_LEGACY)
    assert('the s2 entry is sent as account B', secondFrame.params.account, ACC_SECOND)

    // NEGATIVE CONTROL: an outbox entry with no botId is refused, never sent.
    writeOutbox(channelDir, [{ kind: 'text', peer: PEER, text: 'no account at all', ts: Date.now(), attempts: 0 }])
    const beforeNoAcc = daemonChild.framesOf('send').length
    await service('sync')
    await sleep(40)
    assert('an entry without botId is not sent', daemonChild.framesOf('send').length, beforeNoAcc)
    assert('the account-less entry is dropped from the queue', readOutbox(channelDir).length, 0)

    // NEGATIVE CONTROL: every wire send names an account.
    assertTrue('every outgoing send named an account', daemonChild.framesOf('send').every((f) => typeof f.params.account === 'string' && f.params.account))

    // ── unknown number: dropped, no user-visible surface ──
    const runsBeforeUnknown = host.calls.runs.length
    const sendsBeforeUnknown = daemonChild.framesOf('send').length
    daemonChild.notify('receive', receiveParams(ACC_UNKNOWN, PEER, { text: '陌生人账号', timestamp: 1700000000003 }))
    await sleep(40)
    assert('an unmanaged account runs nothing', host.calls.runs.length, runsBeforeUnknown)
    assert('an unmanaged account is never answered', daemonChild.framesOf('send').length, sendsBeforeUnknown)
    const stUnknown = await service('status')
    assertTrue('status exposes no unmanaged surface', !Object.prototype.hasOwnProperty.call(stUnknown, 'unmanaged'))
    assertTrue('the unknown number is logged internally once', host.logs.filter((l) => l.includes('unmanaged account')).length === 1)
    daemonChild.notify('receive', receiveParams(ACC_UNKNOWN, PEER, { text: '再试一次', timestamp: 1700000000006 }))
    await sleep(40)
    assertTrue('a repeat from the unknown number is not logged again', host.logs.filter((l) => l.includes('unmanaged account')).length === 1)

    // ── enable/disable one account leaves the other running ──
    await service('botsSetEnabled', { botId: 's2', enabled: false })
    const runsBeforeDisabled = host.calls.runs.length
    daemonChild.notify('receive', receiveParams(ACC_SECOND, PEER, { text: '停用了', timestamp: 1700000000004 }))
    daemonChild.notify('receive', receiveParams(ACC_LEGACY, PEER, { text: '主号还在', timestamp: 1700000000005 }))
    await waitFor(() => host.calls.runs.length === runsBeforeDisabled + 1)
    assert('a disabled account is dropped', host.calls.runs.length, runsBeforeDisabled + 1)
    assert('the enabled account still runs', host.calls.runs.at(-1).sessionId, sidA)
    assert('the shared daemon stays up for the other account', liveDaemons().length, 1)
    assertTrue('the disabled account is reported disabled', (await service('status')).bots.find((b) => b.id === 's2').state === 'disabled')
    await service('botsSetEnabled', { botId: 's2', enabled: true })

    // ── pairing: a FAILED link cannot corrupt linked accounts ──
    pairOutcome = { defer: false, fail: true, number: ACC_NEW }
    const draftFail = await service('botsAdd', { label: '坏配对' })
    const draftFailId = draftFail.botId
    await waitFor(() => Number(JSON.parse(readFileSync(join(channelDir, 'accounts', draftFailId, 'state.json'), 'utf8')).lastErrorAt) > 0)
    await waitFor(() => liveDaemons().length === 1)
    const afterFail = readBots(channelDir).bots
    const legacyAfter = afterFail.find((b) => b.id === BOT_ID)
    const secondAfter = afterFail.find((b) => b.id === 's2')
    assert('a failed pairing did not touch the legacy account', [legacyAfter.account, legacyAfter.hasAccount, legacyAfter.enabled], [ACC_LEGACY, true, true])
    assert('a failed pairing did not touch the second account', [secondAfter.account, secondAfter.hasAccount, secondAfter.enabled], [ACC_SECOND, true, true])
    assertTrue('the failed draft stays as an unlinked record', afterFail.some((b) => b.id === draftFailId && b.hasAccount === false))
    assertTrue('the draft carries the pairing error', Boolean(JSON.parse(readFileSync(join(channelDir, 'accounts', draftFailId, 'state.json'), 'utf8')).lastError))
    assertTrue('the shared daemon was restored for the linked accounts', liveDaemons().length === 1)
    assertTrue('the linked accounts keep their session contexts', host.deps.sessionCount('signal', BOT_ID) >= 1 && host.deps.sessionCount('signal', 's2') >= 1)
    pairOutcome = { defer: false, fail: false, number: ACC_NEW }

    // ── pairing: two drafts must not clobber each other; cancel is scoped ──
    pairOutcome = { defer: true, fail: false, number: ACC_NEW }
    const draftOne = await service('botsAdd', { label: '甲' })
    const draftTwo = await service('botsAdd', { label: '乙' })
    assertTrue('two drafts exist independently', draftOne.botId !== draftTwo.botId && readBots(channelDir).bots.some((b) => b.id === draftOne.botId) && readBots(channelDir).bots.some((b) => b.id === draftTwo.botId))
    const pairStateOne = JSON.parse(readFileSync(join(channelDir, 'accounts', draftOne.botId, 'state.json'), 'utf8')).pair
    assertTrue('the first draft keeps its QR while the second was refused', pairStateOne?.uri === LINK_URI)
    const pairStateTwo = JSON.parse(readFileSync(join(channelDir, 'accounts', draftTwo.botId, 'state.json'), 'utf8')).pair
    assert('the refused draft has no QR of its own', pairStateTwo, null)
    // pairCancel REMOVES an unlinked draft completely (record + private store dir)
    // — a cancelled pairing must leave nothing behind.
    const cancelled = await service('pairCancel', { botId: draftOne.botId })
    assertTrue('cancel removed the draft record', !readBots(channelDir).bots.some((b) => b.id === draftOne.botId))
    assertTrue('cancel deleted the draft store dir', !existsSync(join(channelDir, 'accounts', draftOne.botId)))
    assertTrue('the status payload reflects the removal', !cancelled.bots.some((b) => b.id === draftOne.botId))
    assertTrue('the other draft is untouched by the cancel', readBots(channelDir).bots.some((b) => b.id === draftTwo.botId) && existsSync(join(channelDir, 'accounts', draftTwo.botId)))
    assertTrue('the daemon came back after cancel', await waitFor(() => liveDaemons().length === 1))
    pairOutcome = { defer: false, fail: false, number: ACC_NEW }

    // ── DEDUPE BY PHONE NUMBER: re-linking a linked account ADOPTS its record ──
    pairOutcome = { defer: false, fail: false, number: ACC_SECOND }
    const dupDraft = await service('botsAdd', { label: '重复号' })
    const dupDraftId = dupDraft.botId
    assertTrue('the duplicate got a fresh draft id first', dupDraftId !== 's2')
    await waitFor(() => !readBots(channelDir).bots.some((b) => b.id === dupDraftId), 4000)
    assert('dedupe: exactly one record owns the phone number', readBots(channelDir).bots.filter((b) => b.account === ACC_SECOND).map((b) => b.id), ['s2'])
    assertTrue('the duplicate draft was retired (record gone)', !readBots(channelDir).bots.some((b) => b.id === dupDraftId))
    assertTrue('the duplicate draft store dir is gone', !existsSync(join(channelDir, 'accounts', dupDraftId)))
    const pr = await service('pairingResult')
    assert('the adapter hands back the EXISTING botId', [pr.botId, pr.draftId, pr.adopted], ['s2', dupDraftId, true])
    assertTrue('the resolved pairing is also on status()', (await service('status')).pairing?.botId === 's2')
    // The create flow adopts that existing id and bind() MOVES the account: one
    // owner, and the previous agent holds no binding for it (offline).
    const agentC = host.deps.addAgent({ name: '接管者', persona: 'C', replyProgress: 'chat' })
    host.deps.bind({ agentId: agentC.id, channel: 'signal', botId: 's2' })
    assertTrue('the account now belongs to the new agent', runtime.agentIdForBot('s2') === agentC.id)
    assertTrue('the old agent holds no binding for it', !host.deps.listBindings().some((b) => b.agentId === agentB.id && b.botId === 's2'))
    assert('exactly one binding owns the account', host.deps.listBindings().filter((b) => b.botId === 's2').length, 1)
    assertTrue('the adopted record stays enabled', readBots(channelDir).bots.find((b) => b.id === 's2').enabled === true)
    pairOutcome = { defer: false, fail: false, number: ACC_NEW }

    // ── legacy id still resolves ──
    assertTrue('the legacy id default resolves through the binding', runtime.agentIdForBot(BOT_ID) === agentA.id)
    assertTrue('the legacy id is still listed', (await service('botsList')).bots.some((b) => b.id === BOT_ID))

    // ── logout one account leaves the other running ──
    const outS2 = await service('logout', { botId: 's2' })
    assert('logout removed the s2 record', outS2.bots.some((b) => b.id === 's2'), false)
    assertTrue('logout removed the s2 private dir', !existsSync(join(channelDir, 'accounts', 's2')))
    assert('logout cleared the s2 session contexts', host.deps.sessionCount('signal', 's2'), 0)
    assertTrue('the legacy account is untouched by the s2 logout', readBots(channelDir).bots.some((b) => b.id === BOT_ID && b.account === ACC_LEGACY))
    assert('the daemon stays up for the remaining account', liveDaemons().length, 1)
    assertTrue('the daemon is still alive', liveDaemons().length === 1)

    // ── logout the last account stops the shared daemon ──
    const outAll = await service('logout', { botId: BOT_ID })
    assert('logout removed the last linked account', outAll.bots.filter((b) => b.hasAccount).length, 0)
    assert('the daemon is stopped when no account remains', liveDaemons().length, 0)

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
