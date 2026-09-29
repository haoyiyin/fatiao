// integration.selfcheck.mjs — whole-channel integration test for the Signal pack.
//
// One fake signal-cli transport (setSpawnForTest) drives the whole path the way
// the real server would: cold start → pairing → daemon → inbound text/media →
// the REAL agent-seat hooks (createPiExtensions) → outbox → backend drain →
// `send` frames on the same transport. Covers adversarial delivery, the
// retry/rate-limit lane and the lifecycle (disposer, re-register).
//
// Offline: no network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/signal-channel/integration.selfcheck.mjs

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { register } from './backend.js'
import { qrMatrixText } from './qr.js'
import { setSpawnForTest } from './jsonrpc.js'
import { enqueueOutbox, readOutbox } from './outbox.js'
import { createPiExtensions } from './pi-extension.js'
import { sessionIdForPeer } from './sessionmap.js'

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

// A monotonic clock offset lets the test jump past the drain cooldown without
// touching real time. Never decrease it: dedupe windows and idle checks all
// compare differences, so a constant offset is invisible to the pack.
const realDateNow = Date.now
let clockOffsetMs = 0
Date.now = () => realDateNow() + clockOffsetMs
const advanceClock = (ms) => {
  clockOffsetMs += ms
}
async function waitFor(cond, ms = 3000) {
  const end = Date.now() + ms
  for (;;) {
    if (cond()) return true
    if (Date.now() > end) return false
    await sleep(10)
  }
}
const tmpRoots = []
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}

// ── timer tracking (the disposer must clear every timer it created) ──
// Entries record kind/ms and whether the owner called unref(): an unref'd
// timeout (the SIGTERM→SIGKILL grace) cannot hold the process and is allowed to
// outlive a dispose, a repeating interval or a non-unref'd timeout is not.

const liveTimers = new Map()
const realSetTimeout = globalThis.setTimeout
const realClearTimeout = globalThis.clearTimeout
const realSetInterval = globalThis.setInterval
const realClearInterval = globalThis.clearInterval
function trackTimer(handle, ms, kind) {
  const entry = { ms: Number(ms) || 0, kind, unref: false }
  if (typeof handle?.unref === 'function') {
    const origUnref = handle.unref.bind(handle)
    handle.unref = () => {
      entry.unref = true
      return origUnref()
    }
  }
  liveTimers.set(handle, entry)
  return handle
}
function installTimerTracking() {
  globalThis.setTimeout = (fn, ms, ...rest) => {
    if (typeof fn !== 'function') return realSetTimeout(fn, ms, ...rest)
    let handle
    const wrapped = (...args) => {
      liveTimers.delete(handle)
      return fn(...args)
    }
    handle = realSetTimeout(wrapped, ms, ...rest)
    return trackTimer(handle, ms, 'timeout')
  }
  globalThis.clearTimeout = (h) => {
    liveTimers.delete(h)
    return realClearTimeout(h)
  }
  globalThis.setInterval = (fn, ms, ...rest) => trackTimer(realSetInterval(fn, ms, ...rest), ms, 'interval')
  globalThis.clearInterval = (h) => {
    liveTimers.delete(h)
    return realClearInterval(h)
  }
}
function restoreTimerTracking() {
  globalThis.setTimeout = realSetTimeout
  globalThis.clearTimeout = realClearTimeout
  globalThis.setInterval = realSetInterval
  globalThis.clearInterval = realClearInterval
}

// ── the fake signal-cli transport ──

const ACCOUNT = '+491700000000'
const LINK_URI = 'sgnl://linkdevice?uuid=KvBEikdZXNfW4SXcNXFB&pub_key=BTKN4MZQxRHxkFQnLkYAAAAA'
const PEER_A = '+491711111111'
const PEER_B = '+491722222222'
const PEER_C = '+491733333333'
const PEER_D = '+491744444444'
const ATTACHMENT_B64 = Buffer.from('OGG-ATTACHMENT-BYTES').toString('base64')
const FAKES = []

let TS = 1700000000000
const nextTs = () => ++TS

class FakeSignalCli extends EventEmitter {
  constructor(argv) {
    super()
    this.argv = argv
    this.pid = 9000 + FAKES.length
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.account = argv.includes('-a') ? argv[argv.indexOf('-a') + 1] : ''
    this.frames = []
    this.killed = 0
    this.exited = false
    this.on('exit', () => {
      this.exited = true
    })
    this.delivered = [] // successful `send` requests
    this.sendFailures = [] // [{at?: number, error:{code,message,data}}]
    this.sendRequests = 0
    this.deferred = []
    this.deferMethods = new Set()
    this.splitNext = 0
    this.duplicateNext = false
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

  raw(text) {
    this.stdout.emit('data', Buffer.from(text, 'utf8'))
  }

  /** Writes one JSON line; splitNext/duplicateNext apply to this frame. */
  writeLine(line) {
    const split = this.splitNext
    this.splitNext = 0
    const dup = this.duplicateNext
    this.duplicateNext = false
    const once = () => {
      if (split > 1) {
        for (let i = 0; i < split; i++) {
          this.raw(line.slice(Math.floor((line.length * i) / split), Math.floor((line.length * (i + 1)) / split)))
        }
        this.raw('\n')
      } else {
        this.raw(`${line}\n`)
      }
    }
    once()
    if (dup) once()
  }

  reply(id, result) {
    this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }

  replyError(id, error) {
    this.writeLine(JSON.stringify({ jsonrpc: '2.0', id, error }))
  }

  notify(method, params, { split = 0 } = {}) {
    const prev = this.splitNext
    if (split > 0) this.splitNext = split
    this.writeLine(JSON.stringify({ jsonrpc: '2.0', method, params }))
    this.splitNext = prev
  }

  answer(req) {
    if (this.deferMethods.has(req.method)) {
      this.deferred.push(req)
      return
    }
    this.respond(req)
  }

  respond(req) {
    switch (req.method) {
      case 'startLink':
        return this.reply(req.id, { deviceLinkUri: LINK_URI })
      case 'finishLink':
        return this.reply(req.id, { number: ACCOUNT })
      case 'listAccounts':
        return this.reply(req.id, [{ number: ACCOUNT }])
      case 'getAttachment':
        return this.reply(req.id, { data: this.attachmentB64 })
      case 'sendTyping':
        return this.reply(req.id, { results: [] })
      case 'send': {
        this.sendRequests++
        const hit = this.sendFailures.findIndex((f) => f.at === undefined || f.at === this.sendRequests)
        if (hit >= 0) {
          const [fail] = this.sendFailures.splice(hit, 1)
          return this.replyError(req.id, fail.error)
        }
        this.delivered.push({
          peer: req.params?.recipient?.[0],
          message: req.params?.message,
          attachments: req.params?.attachments,
        })
        return this.reply(req.id, { timestamp: Date.now(), results: [] })
      }
      default:
        return this.reply(req.id, {})
    }
  }

  /** Answers held requests in the requested order (id pairing must survive). */
  flushDeferred(order = 'reverse') {
    const list = this.deferred.splice(0)
    if (order === 'reverse') list.reverse()
    for (const req of list) this.respond(req)
  }

  kill() {
    this.killed++
    return true
  }

  framesOf(method) {
    return this.frames.filter((f) => f.method === method)
  }

  get alive() {
    return this.killed === 0 && !this.exited
  }
}

function fakeSpawn(command, args) {
  const child = new FakeSignalCli(args)
  FAKES.push(child)
  return child
}

const liveDaemons = (account = ACCOUNT) => FAKES.filter((c) => c.account === account && c.alive)
const liveDaemon = (account = ACCOUNT) => liveDaemons(account)[0] || null

// ── inbound envelope factory ──

const uuid = (peer) => `00000000-0000-4000-8000-${String(peer).replace(/\D/g, '').padStart(12, '0').slice(-12)}`

function receiveParams(peer, { text = '', attachments = [], timestamp = nextTs(), name = 'Ada' } = {}) {
  return {
    envelope: {
      source: peer,
      sourceNumber: peer,
      sourceUuid: uuid(peer),
      sourceName: name,
      sourceDevice: 1,
      timestamp,
      dataMessage: { timestamp, message: text, attachments },
    },
    account: ACCOUNT,
  }
}

// ── fake host: services + the REAL pi-extension wired to the same dataDir ──

function makeHost(dataRoot) {
  const services = new Map()
  const tools = new Map()
  const runs = []
  const ensures = []
  const settledFns = []
  const lifecycleFns = []
  const scripts = []
  const extensions = new Map()

  const packDir = join(dataRoot, 'agent', 'plugins', 'signal-channel')
  const dataDir = join(packDir, 'data')
  const configFile = join(packDir, 'config.json')
  const readConfig = () => (existsSync(configFile) ? JSON.parse(readFileSync(configFile, 'utf8')) : {})

  function extensionFire(sessionId) {
    let fire = extensions.get(sessionId)
    if (fire) return fire
    const handlers = new Map()
    const pi = {
      on: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(fn)
      },
    }
    const api = {
      slug: 'signal-channel',
      sessionId,
      dataDir,
      hostCall: async (name, args) => hostCall(name, args),
      log: () => {},
    }
    createPiExtensions(api).agentHooks[0](pi)
    fire = async (name, event) => {
      const out = []
      for (const fn of handlers.get(name) || []) out.push(await fn(event))
      return out
    }
    extensions.set(sessionId, fire)
    return fire
  }

  async function runSettled(info = {}) {
    for (const fn of settledFns) await fn(info)
  }

  async function hostCall(name, args) {
    if (name === 'ensureSessionDir') {
      const sessionId = args.sessionId
      const abs = join(dataRoot, 'sessions', sessionId)
      mkdirSync(abs, { recursive: true })
      ensures.push({ ...args, sessionId })
      return { sessionId, relativeDir: `sessions/${sessionId}`, absolutePath: abs, recreated: false }
    }
    if (name === 'agentRun') {
      const script = scripts.shift() || { text: '好的' }
      const fire = extensionFire(args.sessionId)
      const record = { args, script, prompt: '' }
      runs.push(record)
      const promptResults = await fire('before_agent_start', { systemPrompt: 'PRODUCT PROMPT' })
      record.prompt = String(promptResults[0]?.systemPrompt || '')
      for (const event of script.toolResults || []) await fire('tool_result', event)
      await fire('message_end', {
        message: { role: 'assistant', content: [{ type: 'text', text: script.text }] },
      })
      const finish = async (resolve) => {
        await fire('agent_settled', {})
        await runSettled({ sessionId: args.sessionId })
        resolve({ ok: true })
      }
      if (script.hold) {
        return new Promise((resolve) => {
          record.release = () => finish(resolve)
        })
      }
      await finish(() => {})
      return { ok: true }
    }
    if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
    if (name === 'getPluginConfig') return readConfig()
    if (name === 'setPluginConfig') {
      const next = { ...readConfig(), ...(args?.patch || {}) }
      mkdirSync(packDir, { recursive: true })
      writeFileSync(configFile, JSON.stringify(next, null, 2))
      return { ok: true }
    }
    return { ok: true }
  }

  const bridge = {
    dataRoot,
    registerService: (name, fn) => services.set(name, fn),
    registerTool: (name, fn) => tools.set(name, fn),
    onAgentSettled: (fn) => settledFns.push(fn),
    onLifecycle: (fn) => lifecycleFns.push(fn),
    host: { call: hostCall },
  }

  return {
    bridge,
    services,
    tools,
    runs,
    ensures,
    scripts,
    dataDir,
    configFile,
    readConfig,
    hostCall,
    fireSettled: (info) => runSettled(info),
    fireLifecycle: (event) => Promise.all(lifecycleFns.map((fn) => fn(event))),
    /** Drive one inbound message the way the daemon's stdin handler does. */
    deliver: (child, peer, opts) => {
      const params = receiveParams(peer, opts)
      child.notify('receive', params)
      return params
    },
  }
}

// ── the test ──

async function main() {
  installTimerTracking()
  const dataRoot = tmp('signal-integration')
  const sessionRoot = join(dataRoot, 'sessions')
  mkdirSync(sessionRoot, { recursive: true })

  const prevJava = process.env.FATIAO_SIGNAL_JAVA
  const prevCli = process.env.FATIAO_SIGNAL_CLI
  const prevDataRoot = process.env.FATIAO_DATA_ROOT
  process.env.FATIAO_SIGNAL_JAVA = '/fake/bin/java'
  process.env.FATIAO_SIGNAL_CLI = '/fake/signal-cli'
  delete process.env.FATIAO_DATA_ROOT

  setSpawnForTest(fakeSpawn)
  const host = makeHost(dataRoot)
  const dispose = register(host.bridge)
  let dispose2 = null

  try {
    // ── 0. single-account surface: there is no bot list ──
    assertTrue('no bots.js module in the pack (single account by design)', !existsSync(join(import.meta.dirname, 'bots.js')))
    assertTrue('no bots.* PORT A services', [...host.services.keys()].every((n) => !n.startsWith('bots.')))
    const declaredOptions = JSON.parse(readFileSync(join(import.meta.dirname, 'options.json'), 'utf8')).options
    assertTrue('no option carries a bot array/object', declaredOptions.every((o) => o.type !== 'array' && o.type !== 'object'))
    const fresh = await host.services.get('status')()
    assertTrue('status exposes no bot list', !('bots' in fresh) && !('botList' in fresh))
    assertTrue('returns a disposer', typeof dispose === 'function')

    // ── 1. cold start → pair → connect ──
    await host.services.get('setDataRoot')({ root: dataRoot })
    assert('fresh install is not linked', (await host.services.get('status')()).state, 'logged-out')
    assertTrue('pairing is impossible before a runtime/account', FAKES.length === 0)

    const paired = await host.services.get('pairStart')()
    assert('pairing waits for the phone', paired.state, 'waiting-link')
    assertTrue('the QR is rendered from the link uri as a compact matrix', eq(paired.pairing.qr, qrMatrixText(LINK_URI)))
    const pairChild = FAKES[0]
    assert('the pairing transport runs in multi-account mode', pairChild.account, '')
    assertTrue('startLink + finishLink are both on the pairing transport', pairChild.framesOf('startLink').length === 1 && pairChild.framesOf('finishLink').length === 1)

    assertTrue('the daemon connects after the phone confirms', await waitFor(() => liveDaemon() !== null))
    const daemon = liveDaemon()
    assert('the transport uses the linked account as its credentials', daemon.account, ACCOUNT)
    assert('the account is persisted to config', host.readConfig().account, ACCOUNT)
    const st0 = await host.services.get('status')()
    assert('status reports the connection', st0.state, 'connected')
    assertTrue('the account is masked for the UI', st0.maskedAccount !== ACCOUNT)
    assertTrue('exactly one connection for the account', liveDaemons().length === 1)
    assertTrue('the pairing transport was released', pairChild.killed > 0)

    // ── 2. allowlist is fail-closed until a contact is added ──
    host.deliver(daemon, PEER_A, { text: '陌生人先说话' })
    await sleep(40)
    assert('an empty allowlist denies the message (no run, no session)', host.runs.length + host.ensures.length, 0)
    await host.bridge.host.call('setPluginConfig', { patch: { allowedUserIds: `${PEER_A}\n${PEER_B}\n${PEER_C}\n${PEER_D}`, persona: '你是小发', replyProgress: 'off', chunkDelayMs: 0 } })
    assert('the allowlist is loaded', (await host.services.get('status')()).allowlistCount, 4)

    // ── 3. inbound text → ensureSessionDir → agentRun → real hooks → send ──
    host.scripts.push({ text: '收到，马上处理。' })
    host.deliver(daemon, PEER_A, { text: '你好，帮我看看这个 🎉' })
    assertTrue('the message starts a run', await waitFor(() => host.runs.length === 1))
    const expectedSidA = sessionIdForPeer(PEER_A)
    assert('ensureSessionDir gets the deterministic session id', host.ensures[0].sessionId, expectedSidA)
    assert('the first message becomes the session title', host.ensures[0].firstMessage, '你好，帮我看看这个 🎉')
    assert('the run is auto-approved', host.ensures[0].permissionMode, { approvals: 'auto' })
    assert('agentRun targets the same session', host.runs[0].args.sessionId, expectedSidA)
    assert('agentRun gets the message as the goal (unicode intact)', host.runs[0].args.goal, '你好，帮我看看这个 🎉')
    assert('agentRun is auto-approved', host.runs[0].args.permissionMode, { approvals: 'auto' })
    assertTrue('a text message carries no attachments', host.runs[0].args.attachments === undefined)
    assertTrue('the product prompt survives into the channel session', host.runs[0].prompt.startsWith('PRODUCT PROMPT'))
    assertTrue('the persona is appended for channel sessions', host.runs[0].prompt.includes('你是小发'))

    assertTrue('the reply is delivered', await waitFor(() => daemon.delivered.some((d) => d.peer === PEER_A)))
    const replyA = daemon.delivered.find((d) => d.peer === PEER_A)
    assert('the reply goes to the peer that wrote', replyA.peer, PEER_A)
    assert('the reply text is the agent answer', replyA.message, '收到，马上处理。')
    assert('the reply rides the linked-account transport', daemon.account, ACCOUNT)
    assert('the reply is sent exactly once', daemon.delivered.filter((d) => d.peer === PEER_A).length, 1)
    assert('no send ever went to the pairing transport', pairChild.framesOf('send').length, 0)
    assertTrue('typing is announced to the same peer', daemon.framesOf('sendTyping').some((f) => f.params.recipient[0] === PEER_A))

    // ── 4. adversarial delivery ──

    // 4a. the same envelope twice
    const runsBeforeDup = host.runs.length
    const dupEnvelope = receiveParams(PEER_A, { text: '重复投递', timestamp: nextTs() })
    daemon.notify('receive', dupEnvelope)
    daemon.notify('receive', dupEnvelope)
    await sleep(50)
    assert('a redelivered envelope runs once', host.runs.length - runsBeforeDup, 1)

    // 4b. identical text, new timestamp = a new message
    host.scripts.push({ text: 'ok' })
    host.deliver(daemon, PEER_A, { text: '重复投递' })
    assertTrue('a new timestamp is a new message', await waitFor(() => host.runs.length === runsBeforeDup + 2))
    assertTrue('later messages carry no title', host.ensures.at(-1).firstMessage === undefined)

    // 4c. a frame split across stdout chunks is reassembled
    const runsBeforeSplit = host.runs.length
    host.scripts.push({ text: '分片也没问题' })
    daemon.notify('receive', receiveParams(PEER_B, { text: '这条帧被切成三段' }), { split: 3 })
    assertTrue('a split frame is reassembled', await waitFor(() => host.runs.length === runsBeforeSplit + 1))
    assert('the split frame keeps its text', host.runs.at(-1).args.goal, '这条帧被切成三段')

    // 4d. two notifications coalesced into one stdout chunk
    const runsBeforeCoalesce = host.runs.length
    host.scripts.push({ text: '1' }, { text: '2' })
    const frame = (p) => `${JSON.stringify({ jsonrpc: '2.0', method: 'receive', params: p })}\n`
    daemon.raw(frame(receiveParams(PEER_B, { text: '合并帧一' })) + frame(receiveParams(PEER_B, { text: '合并帧二' })))
    assertTrue('coalesced frames both dispatch', await waitFor(() => host.runs.length === runsBeforeCoalesce + 2))

    // 4e. malformed frames and unknown response ids must not kill the loop
    const runsBeforeMalformed = host.runs.length
    daemon.raw('this is not json at all\n')
    daemon.raw('{"jsonrpc":"2.0","id":"99999","result":{}}\n')
    host.scripts.push({ text: '还能跑' })
    host.deliver(daemon, PEER_B, { text: '坏帧之后' })
    assertTrue('the loop survives malformed frames', await waitFor(() => host.runs.length === runsBeforeMalformed + 1))
    assertTrue('the transport is still alive', daemon.alive)

    // 4f. a message while a run is in flight: serialized, in order, reply once each
    const sendsBeforeFlight = daemon.delivered.length
    const runsBeforeFlight = host.runs.length
    host.scripts.push({ text: '第一个回复', hold: true }, { text: '第二个回复' })
    host.deliver(daemon, PEER_A, { text: '第一问' })
    assertTrue('the first run started', await waitFor(() => host.runs.length === runsBeforeFlight + 1))
    assertTrue('the held run is armed', await waitFor(() => typeof host.runs.at(-1).release === 'function'))
    host.deliver(daemon, PEER_A, { text: '第二问' })
    await sleep(80)
    assert('a second run waits for the in-flight one', host.runs.length, runsBeforeFlight + 1)
    // duplicate the `send` RESPONSE frame: the second copy must be ignored
    daemon.duplicateNext = true
    host.runs.at(-1).release()
    assertTrue('the queued message runs after the first', await waitFor(() => host.runs.length === runsBeforeFlight + 2))
    await sleep(40)
    const flightReplies = daemon.delivered.slice(sendsBeforeFlight).filter((d) => d.peer === PEER_A).map((d) => d.message)
    assert('in-flight replies keep their order and are not duplicated', flightReplies, ['第一个回复', '第二个回复'])

    // 4g. out-of-order responses (a deferred send answered after a later request)
    daemon.deferMethods.add('sendTyping')
    daemon.deferMethods.add('send')
    host.scripts.push({ text: '乱序响应也没事' })
    host.deliver(daemon, PEER_C, { text: '乱序测试' })
    assertTrue('requests pile up while deferred', await waitFor(() => daemon.deferred.length >= 2))
    daemon.flushDeferred('reverse')
    daemon.deferMethods.clear()
    assertTrue('the reply still arrives after out-of-order answers', await waitFor(() => daemon.delivered.some((d) => d.message === '乱序响应也没事')))
    assert('the out-of-order reply has one message', daemon.delivered.filter((d) => d.message === '乱序响应也没事').length, 1)

    // 4h. a long unicode reply is chunked in order with no loss
    // The reply is drained chunk by chunk, so waiting for the first one is a
    // race (observed 1/20 runs): wait until the whole text has been reconstructed.
    const longReply = `开头🎉${'长句子很长的内容。'.repeat(400)}结尾✅`
    const sendsBeforeLong = daemon.framesOf('send').length
    const longChunks = () =>
      daemon
        .framesOf('send')
        .slice(sendsBeforeLong)
        .filter((f) => f.params.recipient[0] === PEER_B && String(f.params.message || '').length > 0)
    host.scripts.push({ text: longReply })
    host.deliver(daemon, PEER_B, { text: '给我一段长回答' })
    assertTrue(
      'the long reply arrives complete',
      await waitFor(() => longChunks().map((f) => f.params.message).join('') === longReply),
    )
    const chunks = longChunks()
    assertTrue('the long reply was split into chunks', chunks.length >= 2)
    assert('every chunk stays within the configured size', chunks.every((f) => f.params.message.length <= 1800), true)
    assert('chunks concatenate back to the reply without loss', chunks.map((f) => f.params.message).join(''), longReply)

    // 4i. a file-only first message: wall-clock title, uploads/, attachments, reply file
    daemon.attachmentB64 = Buffer.from('OggS-voice-bytes').toString('base64')
    const deliverable = join(sessionRoot, sessionIdForPeer(PEER_D), 'report.md')
    mkdirSync(join(sessionRoot, sessionIdForPeer(PEER_D)), { recursive: true })
    writeFileSync(deliverable, '# report')
    host.scripts.push({
      text: `报告在附件里\nMEDIA:${deliverable}`,
      toolResults: [{ toolName: 'artifact_import', isError: false, input: { path: deliverable } }],
    })
    const runsBeforeVoice = host.runs.length
    host.deliver(daemon, PEER_D, {
      text: '',
      attachments: [{ id: 'att-voice', filename: '', contentType: 'audio/ogg', size: 14 }],
    })
    assertTrue('the file-only message runs the agent', await waitFor(() => host.runs.length === runsBeforeVoice + 1))
    const voiceRun = host.runs.at(-1)
    assertTrue('a file-only first message is titled with the local clock', /^\d{14}$/.test(String(host.ensures.at(-1).firstMessage)))
    assert('the downloaded voice file has a plausible fallback name', voiceRun.args.attachments[0].relPath, 'uploads/audio-1.m4a')
    assert('the attachment carries the host-facing name', voiceRun.args.attachments[0].name, 'audio-1.m4a')
    assert('the attachment shape is exactly {name, relPath, size}', Object.keys(voiceRun.args.attachments[0]).sort(), ['name', 'relPath', 'size'])
    assert('the attachment size is the real byte count', voiceRun.args.attachments[0].size, 16)
    assertTrue('the file lands in the session uploads dir', existsSync(join(sessionRoot, voiceRun.args.sessionId, 'uploads', 'audio-1.m4a')))
    assertTrue('the file content came from getAttachment', readFileSync(join(sessionRoot, voiceRun.args.sessionId, 'uploads', 'audio-1.m4a'), 'utf8') === 'OggS-voice-bytes')

    const fileFrames = () =>
      daemon
        .framesOf('send')
        .filter((f) => f.params.recipient[0] === PEER_D && Array.isArray(f.params.attachments) && f.params.attachments[0] === deliverable)
    assertTrue('the reply file is delivered', await waitFor(() => fileFrames().length >= 1))
    assert('an artifact.import + MEDIA fallback sends the file exactly once', fileFrames().length, 1)
    assert('the file send keeps the peer', fileFrames()[0].params.recipient, [PEER_D])
    daemon.attachmentB64 = ATTACHMENT_B64

    // ── 5. retry lane: throttle, permanent errors, exactly-once recovery ──
    assert('all replies were drained before the retry phase', readOutbox(host.dataDir).length, 0)
    const RATE_LIMIT_ERROR = {
      code: -5,
      message: 'Failed to send message due to rate limiting',
      data: { response: { timestamp: 0, results: [{ type: 'RATE_LIMIT_FAILURE', retryAfterSeconds: 1 }] } },
    }

    enqueueOutbox(host.dataDir, { kind: 'text', peer: PEER_A, text: '限流第一条' })
    enqueueOutbox(host.dataDir, { kind: 'text', peer: PEER_A, text: '限流第二条' })
    const sendBase = daemon.sendRequests
    daemon.sendFailures.push({ at: sendBase + 1, error: RATE_LIMIT_ERROR })
    await host.fireSettled({})
    await sleep(50)
    assert('a throttle attempt hit the wire once', daemon.sendRequests - sendBase, 1)
    assert('a throttled entry is not aged', readOutbox(host.dataDir)[0].attempts, 0)
    assert('a throttled entry stays queued', readOutbox(host.dataDir).length, 2)
    const cooled = daemon.sendRequests
    await host.fireSettled({})
    await sleep(50)
    assert('the drain honors the rate-limit cooldown', daemon.sendRequests, cooled)

    {
      // Jump past the 60s drain cooldown; the offset stays for the rest of the
      // test so later drains see a monotonic clock too.
      advanceClock(120_000)
      await host.fireSettled({})
    }
    await sleep(50)
    assert('recovery sends the queue in order', daemon.delivered.slice(-2).map((d) => d.message), ['限流第一条', '限流第二条'])
    assert('recovery leaves nothing queued', readOutbox(host.dataDir).length, 0)

    // a permanent error is attempted once, reported, and dropped
    enqueueOutbox(host.dataDir, { kind: 'text', peer: PEER_A, text: '永久失败的消息' })
    daemon.sendFailures.push({ error: { code: -1, message: 'Failed to send message: unregistered user' } })
    const beforePermanent = daemon.sendRequests
    await host.fireSettled({})
    await sleep(50)
    assert('a permanent failure attempts once + one notice', daemon.sendRequests - beforePermanent, 2)
    assert('a permanently rejected entry is dropped', readOutbox(host.dataDir).length, 0)
    assertTrue('the peer is told the turn failed', daemon.delivered.some((d) => String(d.message).includes('处理失败')))
    const afterPermanent = daemon.sendRequests
    await host.fireSettled({})
    await sleep(50)
    assert('a dropped entry is never retried', daemon.sendRequests, afterPermanent)

    // two identical entries queued in the same millisecond must stay two entries
    const frozen = Date.now() + 5000
    const savedNow = Date.now
    Date.now = () => frozen
    enqueueOutbox(host.dataDir, { kind: 'text', peer: PEER_A, text: '同毫秒重复' })
    enqueueOutbox(host.dataDir, { kind: 'text', peer: PEER_A, text: '同毫秒重复' })
    Date.now = savedNow
    assert('the two entries share a timestamp', readOutbox(host.dataDir)[0].ts, readOutbox(host.dataDir)[1].ts)
    const sameBase = daemon.sendRequests
    daemon.sendFailures.push({ at: sameBase + 2, error: RATE_LIMIT_ERROR })
    await host.fireSettled({})
    await sleep(50)
    assert('the not-yet-sent twin survives a sibling success', readOutbox(host.dataDir).length, 1)
    advanceClock(120_000)
    await host.fireSettled({})
    await sleep(50)
    assert('both twins are delivered exactly once', daemon.delivered.filter((d) => d.message === '同毫秒重复').length, 2)
    assert('the queue is empty after recovery', readOutbox(host.dataDir).length, 0)

    // ── 6. lifecycle: crash, dispose, re-register ──
    const crashed = liveDaemon()
    assertTrue('a daemon is live before the crash test', Boolean(crashed))
    crashed.emit('exit', 1, null)
    await sleep(50)
    assertTrue('a crashed daemon schedules a restart (2s backoff)', [...liveTimers.values()].some((t) => t.ms === 2000))
    assertTrue('the crash is recorded for the UI', String((await host.services.get('status')()).lastError).includes('signal-cli'))

    dispose()
    assertTrue('dispose stops every transport', FAKES.every((c) => c.killed > 0 || c.exited === true))
    assertTrue('dispose clears the pending restart timer', ![...liveTimers.values()].some((t) => t.ms === 2000))
    // The daemon-ready probe is a 1.5s fire-and-forget sleep: let it expire so
    // the timer gate only sees timers the lifecycle actually owns.
    await sleep(1700)
    const afterDispose = [...liveTimers.values()]
    assertTrue('dispose stops the drain interval', afterDispose.every((t) => t.kind !== 'interval'))
    assertTrue(
      'dispose leaves only unref\'d grace timers',
      afterDispose.every((t) => t.kind === 'timeout' && t.unref),
    )

    // re-register: a fresh bridge on the same dataRoot must reconnect and work
    const host2 = makeHost(dataRoot)
    dispose2 = register(host2.bridge)
    assertTrue('re-register provides the services again', host2.services.has('status') && host2.tools.has('send-file'))
    await host2.services.get('setDataRoot')({ root: dataRoot })
    assertTrue('the daemon reconnects for the linked account', await waitFor(() => liveDaemon() !== null && liveDaemon().account === ACCOUNT))
    const daemon2 = liveDaemon()
    host2.scripts.push({ text: '重连后的回复' })
    host2.deliver(daemon2, PEER_A, { text: '重连以后还在吗' })
    assertTrue('the re-registered backend processes messages', await waitFor(() => host2.runs.length === 1))
    const reDelivered = await waitFor(() => daemon2.delivered.some((d) => d.message === '重连后的回复'))
    assertTrue('the re-registered reply is delivered', reDelivered)
    assert('the re-registered reply goes to the peer', daemon2.delivered.at(-1).peer, PEER_A)

    // the host lifecycle drives the same connection
    await host2.fireLifecycle({ type: 'before-quit' })
    assert('before-quit stops the reconnected daemon', liveDaemons().length, 0)
    await host2.fireLifecycle({ type: 'app-ready' })
    assertTrue('app-ready reconnects it', await waitFor(() => liveDaemon() !== null))
    await host2.fireLifecycle({ type: 'before-quit' })

    dispose2()
    dispose2 = null
    assertTrue('the second disposer stops the transport too', FAKES.every((c) => c.killed > 0 || c.exited === true))
    // The daemon-ready probe is a 1.5s fire-and-forget sleep: let it expire so
    // the timer gate below only sees timers the lifecycle actually owns.
    await sleep(1700)
    const afterDispose2 = [...liveTimers.values()]
    assertTrue('the second disposer stops the drain interval', afterDispose2.every((t) => t.kind !== 'interval'))
    assertTrue('the second disposer leaves only unref\'d grace timers', afterDispose2.every((t) => t.kind === 'timeout' && t.unref))
  } finally {
    try {
      if (dispose2) dispose2()
    } catch {
      /* best-effort */
    }
    setSpawnForTest(null)
    restoreTimerTracking()
    if (prevJava === undefined) delete process.env.FATIAO_SIGNAL_JAVA
    else process.env.FATIAO_SIGNAL_JAVA = prevJava
    if (prevCli === undefined) delete process.env.FATIAO_SIGNAL_CLI
    else process.env.FATIAO_SIGNAL_CLI = prevCli
    if (prevDataRoot === undefined) delete process.env.FATIAO_DATA_ROOT
    else process.env.FATIAO_DATA_ROOT = prevDataRoot
    for (const dir of tmpRoots) {
      try {
        rmSync(dir, { recursive: true, force: true })
      } catch {
        /* best-effort */
      }
    }
  }

  console.log(`\nsignal/integration.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
