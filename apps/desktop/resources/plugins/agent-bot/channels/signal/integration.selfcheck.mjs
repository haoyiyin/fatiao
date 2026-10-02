// integration.selfcheck.mjs — whole-channel integration for the agent-bot Signal
// adapter: the REAL pack core deps (agents / bindings / skillPaths / session
// contexts) + the REAL pack extension (persona, 过程消息, appendix) + the
// channel's own runtime, driven by one fake signal-cli transport.
//
// MULTI-ACCOUNT: TWO linked accounts share ONE daemon process, each bound to its
// own agent. The same peer writing to both accounts must land in two different
// agents/sessions, and every reply must leave through the account that received
// it.
//
// What this locks:
//   * an inbound message resolves account → bot → agent → sessionId → skillPaths,
//     and the host sees exactly those args;
//   * the same peer on two accounts yields two isolated rooms/sessions;
//   * the agent persona reaches before_agent_start from the AGENT record, 过程消息
//     comes from the agent record, reuseFatiaoSkills decides the global skill set;
//   * the reply + the artifact.import file are spooled PER ACCOUNT by the real
//     hooks and delivered once by the daemon, each through its own account;
//   * the allowlist is PER ACCOUNT; an unknown number is dropped with no
//     user-visible surface.
//
// Offline: no network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/integration.selfcheck.mjs

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChannelDeps, readEventRing } from '../registry.js'
import { createExtensions, PROGRESS_RULES } from '../../extension.js'
import { updateAgent } from '../../agents.js'
import { agentSkillDir, ensureAgentSkill } from '../../skillpaths.js'
import { setSpawnForTest } from './jsonrpc.js'
import { CHANNEL_APPENDIX } from './hooks.js'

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

const tmpRoots = []
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}

// Two linked accounts + an unrelated number.
const ACC_A = '+491710000010'
const ACC_B = '+491710000020'
const ACC_UNKNOWN = '+491710000099'
const PEER = '+491710000011'
const STRANGER = '+491710000099'
const TITLE_TEXT = '你好，帮我看看这个 🎉'
let TS = 1700000000000
const nextTs = () => ++TS

// ── fake signal-cli transport ──

const FAKES = []

class FakeSignalCli extends EventEmitter {
  constructor(argv) {
    super()
    this.argv = argv
    this.pid = 9000 + FAKES.length
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    // Multi-account: the daemon is spawned WITHOUT -a.
    this.account = argv.includes('-a') ? argv[argv.indexOf('-a') + 1] : ''
    this.frames = []
    this.killed = 0
    this.exited = false
    this.on('exit', () => {
      this.exited = true
    })
    this.delivered = []
    this.attachmentB64 = Buffer.from('MEDIA-BYTES').toString('base64')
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

  reply(id, result) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`, 'utf8'))
  }

  notify(method, params) {
    this.stdout.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`, 'utf8'))
  }

  answer(req) {
    switch (req.method) {
      case 'getAttachment':
        return this.reply(req.id, { data: this.attachmentB64 })
      case 'sendTyping':
        return this.reply(req.id, { results: [] })
      case 'send': {
        this.delivered.push({
          account: req.params?.account,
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

function receiveParams(account, peer, { text = '', attachments = [], timestamp = nextTs() } = {}) {
  return {
    envelope: {
      source: peer,
      sourceNumber: peer,
      sourceUuid: '00000000-0000-4000-8000-000000000001',
      sourceName: 'Ada',
      sourceDevice: 1,
      timestamp,
      dataMessage: { timestamp, message: text, attachments },
    },
    account,
  }
}

async function main() {
  const dataRoot = tmp('sig-integration')
  const packDir = join(dataRoot, 'agent', 'plugins', 'agent-bot')
  const packDataDir = join(packDir, 'data')
  const channelDataDir = join(packDataDir, 'channels', 'signal')
  mkdirSync(channelDataDir, { recursive: true })

  const prevJava = process.env.FATIAO_SIGNAL_JAVA
  const prevCli = process.env.FATIAO_SIGNAL_CLI
  process.env.FATIAO_SIGNAL_JAVA = '/fake/bin/java'
  process.env.FATIAO_SIGNAL_CLI = '/fake/signal-cli'

  setSpawnForTest(fakeSpawn)

  /** host services the pack core calls (no extension needs beyond this list). */
  const runs = []
  const ensures = []
  const hostCalls = []

  const hostCall = async (name, args) => {
    hostCalls.push({ name, args })
    if (name === 'ensureSessionDir') {
      const abs = join(dataRoot, 'sessions', args.sessionId)
      mkdirSync(abs, { recursive: true })
      ensures.push(args)
      return { sessionId: args.sessionId, relativeDir: `sessions/${args.sessionId}`, absolutePath: abs, recreated: false }
    }
    if (name === 'agentRun') {
      runs.push(args)
      // Drive the REAL pack extension for this session the way pi would.
      const fire = extensionFire(args.sessionId)
      const script = scripts.shift() || {}
      if (script.skipHooks !== true) {
        const [res] = await fire('before_agent_start', { systemPrompt: 'PRODUCT PROMPT' })
        args.systemPrompt = res?.systemPrompt || ''
        for (const event of script.toolResults || []) await fire('tool_result', event)
        if (!script.silent) {
          await fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: script.text || '好的' }] } })
        }
        await fire('agent_settled', {})
      }
      return { ok: true }
    }
    if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
    if (name === 'setPluginConfig') return { ok: true }
    return { ok: true }
  }

  const deps = createChannelDeps({
    dataRoot,
    packDir,
    hostCall,
    hostRequire: async (id) => {
      throw new Error(`hostRequire(${id}) unavailable in the test`)
    },
    log: () => {},
    warn: () => {},
  })

  // Lane F: the titler target rides ensureSession's 3rd arg (titler-only, so it
  // never reaches hostCall); capture it at the seam.
  const targets = []
  const nativeEnsure = deps.ensureSession
  deps.ensureSession = (sessionId, firstMessage, target) => {
    targets.push({ sessionId, target })
    return nativeEnsure(sessionId, firstMessage, target)
  }
  const targetFor = (sessionId) => {
    const rec = targets.find((t) => t.sessionId === sessionId)
    return rec && rec.target ? { channel: rec.target.channel, botId: rec.target.botId, agentId: rec.target.agent?.id } : null
  }

  const agentA = deps.addAgent({ name: '小发', persona: '你是小发，说话简短。', replyProgress: 'chat', reuseFatiaoSkills: false })
  const agentB = deps.addAgent({ name: '小号', persona: '你是小号，用另一种语气。', replyProgress: 'chat', reuseFatiaoSkills: false })
  ensureAgentSkill(packDataDir, agentA.id, { slug: 'report-helper', description: '写报告的技能', body: '# report-helper' })
  deps.bind({ agentId: agentA.id, channel: 'signal', botId: 'default' })
  deps.bind({ agentId: agentB.id, channel: 'signal', botId: 's2' })

  const scripts = []
  const extensionFireCache = new Map()
  let signalModule = null

  /** Registers the real pack extension for one session (cached per session). */
  function extensionFire(sessionId) {
    let fire = extensionFireCache.get(sessionId)
    if (fire) return fire
    const handlers = new Map()
    const pi = {
      on: (name, fn) => {
        if (!handlers.has(name)) handlers.set(name, [])
        handlers.get(name).push(fn)
      },
    }
    const api = {
      slug: 'agent-bot',
      sessionId,
      dataDir: packDataDir,
      cwd: dataRoot,
      hostCall,
      require: async (id) => {
        throw new Error(`require(${id}) unavailable in the test`)
      },
      log: () => {},
    }
    createExtensions(api, { packDir, deps, channels: new Map([['signal', signalModule]]) }).agentHooks[0](pi)
    fire = async (name, event) => {
      const out = []
      for (const fn of handlers.get(name) || []) out.push(await fn(event))
      return out
    }
    extensionFireCache.set(sessionId, fire)
    return fire
  }

  // Two linked accounts; the per-account files are what the pairing path writes.
  writeFileSync(
    join(channelDataDir, 'bots.json'),
    JSON.stringify({
      version: 1,
      nextNum: 3,
      bots: [
        { id: 'default', label: '主号', enabled: true, createdAt: 1, account: ACC_A, hasAccount: true },
        { id: 's2', label: '二号', enabled: true, createdAt: 2, account: ACC_B, hasAccount: true },
      ],
    }, null, 2),
  )
  for (const [botId, account] of [['default', ACC_A], ['s2', ACC_B]]) {
    mkdirSync(join(channelDataDir, 'accounts', botId), { recursive: true })
    writeFileSync(
      join(channelDataDir, 'accounts', botId, 'config.json'),
      JSON.stringify({ dmPolicy: 'allowlist', allowedUserIds: PEER }, null, 2),
    )
    void account
  }
  writeFileSync(join(channelDataDir, 'config.json'), JSON.stringify({ enabled: true, chunkDelayMs: 0 }, null, 2))

  signalModule = await import('./index.js')
  const runtime = signalModule.createRuntime(deps)
  await runtime.start()
  const daemon = FAKES.find((c) => c.account === '' && c.alive)
  assertTrue('ONE multi-account daemon serves the two linked accounts (no -a)', Boolean(daemon) && !daemon.argv.includes('-a'))
  assert('only one daemon process was spawned', FAKES.filter((c) => c.account === '' && c.alive).length, 1)

  const service = (method, args) => runtime.service(method, args)

  try {
    // ── inbound resolves account → bot → agent → sessionId → skillPaths ──
    const roomA = deps.roomKeyFor(agentA.id, 'signal', 'default', PEER)
    const roomB = deps.roomKeyFor(agentB.id, 'signal', 's2', PEER)
    const sidA = deps.sessionIdFor(roomA, 'signal')
    const sidB = deps.sessionIdFor(roomB, 'signal')
    const ownSkillDir = agentSkillDir(packDataDir, agentA.id, 'report-helper')
    const report = join(dataRoot, 'sessions', sidA, 'report.md')
    mkdirSync(join(dataRoot, 'sessions', sidA), { recursive: true })
    writeFileSync(report, '# report')

    // The SAME peer writes to both accounts. Account A: reply + artifact handover.
    scripts.push({
      text: `报告在附件里\nMEDIA:${report}`,
      toolResults: [{ toolName: 'artifact_import', isError: false, input: { path: report } }],
    })
    daemon.notify('receive', receiveParams(ACC_A, PEER, { text: TITLE_TEXT }))
    assertTrue('the inbound message on account A starts a run', await waitFor(() => runs.length === 1 && runs[0].systemPrompt))
    const run = runs[0]
    assert('account A resolves to its own room session id', ensures[0].sessionId, sidA)
    assert('the first message becomes the session title', ensures[0].firstMessage, TITLE_TEXT)
    assert('ensureSessionDir is auto-approved', ensures[0].permissionMode, { approvals: 'auto' })
    // Lane F: the ensureSessionDir call carries no target (deps strips it), but
    // the deps.ensureSession seam must have seen this account's titler target.
    assert('the titler target names the receiving account', targetFor(sidA), { channel: 'signal', botId: 'default', agentId: agentA.id })
    assert('agentRun targets the same session', run.sessionId, sidA)
    assert('agentRun gets the message as the goal', run.goal, TITLE_TEXT)
    assert('skillPaths are the bound agent own skills (reuse off)', run.skillPaths, [ownSkillDir])
    const context = deps.sessionContext(sidA)
    assert('the session context names agent A and the legacy bot id', [context.agentId, context.channel, context.botId, context.peerKey], [agentA.id, 'signal', 'default', PEER])

    // Persona + 过程消息 reach before_agent_start from the AGENT record.
    assertTrue('the product prompt survives into the channel session', run.systemPrompt.startsWith('PRODUCT PROMPT'))
    assertTrue('agent A persona reaches the system prompt', run.systemPrompt.includes('你是小发，说话简短。'))
    assertTrue('过程消息 rules come from the agent record (chat)', run.systemPrompt.includes(PROGRESS_RULES.chat))
    assertTrue('the channel appendix comes last', run.systemPrompt.endsWith(CHANNEL_APPENDIX))
    const rawChannelConfig = readFileSync(join(channelDataDir, 'config.json'), 'utf8')
    assertTrue('the channel config carries no persona/account/allowlist', !rawChannelConfig.includes('persona') && !rawChannelConfig.includes('account') && !rawChannelConfig.includes('allowedUserIds'))

    // The SAME peer on account B lands in agent B, in a different session.
    scripts.push({ text: '二号收到' })
    daemon.notify('receive', receiveParams(ACC_B, PEER, { text: '你好二号', timestamp: nextTs() }))
    assertTrue('the same peer on account B starts its own run', await waitFor(() => runs.length === 2 && runs[1].systemPrompt))
    assert('account B resolves to its own room session id', runs[1].sessionId, sidB)
    assertTrue('account B reaches its OWN agent persona', runs[1].systemPrompt.includes('你是小号，用另一种语气。'))
    assertTrue('account B does not inherit account A persona', !runs[1].systemPrompt.includes('你是小发，说话简短。'))
    assertTrue('the two accounts run in different sessions', sidA !== sidB)
    assert('two session contexts are on file', deps.sessionCount('signal'), 2)

    // Changing the agent record changes the next run's prompt (account A).
    updateAgent(packDataDir, agentA.id, { replyProgress: 'off' })
    scripts.push({ text: '第二个回答' })
    daemon.notify('receive', receiveParams(ACC_A, PEER, { text: '再来一次', timestamp: nextTs() }))
    assertTrue('the third run happened', await waitFor(() => runs.length === 3 && runs[2].systemPrompt))
    assertTrue('过程消息 follows the agent record edit (off)', runs[2].systemPrompt.includes(PROGRESS_RULES.off))
    assertTrue('off drops the chat rule', !runs[2].systemPrompt.includes(PROGRESS_RULES.chat))

    // reuseFatiaoSkills decides whether the global set joins.
    const globalSkillDir = join(dataRoot, 'agent', 'skills', 'global-one')
    mkdirSync(globalSkillDir, { recursive: true })
    writeFileSync(join(globalSkillDir, 'SKILL.md'), '---\nname: global-one\ndescription: d\n---\n')
    updateAgent(packDataDir, agentA.id, { reuseFatiaoSkills: true })
    daemon.notify('receive', receiveParams(ACC_A, PEER, { text: '复用全局技能', timestamp: nextTs() }))
    assertTrue('the reuse run happened', await waitFor(() => runs.length === 4 && runs[3].systemPrompt))
    assertTrue('reuse on adds the global skill set', runs[3].skillPaths.includes(globalSkillDir))
    updateAgent(packDataDir, agentA.id, { reuseFatiaoSkills: false })

    // ── the real hooks spooled the reply + file PER ACCOUNT; the drain delivers ──
    await service('sync')
    assertTrue('the account A reply is delivered (MEDIA line stripped)', await waitFor(() => daemon.delivered.some((d) => d.peer === PEER && d.message === '报告在附件里')))
    const replyFrame = daemon.delivered.find((d) => d.message === '报告在附件里')
    assert('the account A reply leaves through account A', replyFrame.account, ACC_A)
    const fileFrames = daemon.framesOf('send').filter((f) => f.params.recipient[0] === PEER && Array.isArray(f.params.attachments) && f.params.attachments[0] === report)
    assert('an artifact.import + MEDIA fallback sends the file exactly once', fileFrames.length, 1)
    assert('the file frame also names account A', fileFrames[0].params.account, ACC_A)
    const bFrame = daemon.delivered.find((d) => d.message === '二号收到')
    assert('the account B reply leaves through account B', bFrame.account, ACC_B)
    assertTrue('every delivered frame named a sending account', daemon.framesOf('send').every((f) => typeof f.params.account === 'string' && f.params.account))

    // ── a stranger is denied FAIL-CLOSED per account, but never silently ──
    const beforeDenied = runs.length
    const myRing = () => readEventRing(packDir).find((e) => e.channel === 'signal' && e.reason === 'not-allowed' && String(e.detail || '').includes(STRANGER))
    scripts.push({ text: '不该出现' })
    daemon.notify('receive', receiveParams(ACC_A, STRANGER, { text: '陌生人说话', timestamp: nextTs() }))
    await waitFor(() => !!myRing())
    assertTrue('the denied drop lands in the ring with the raw sender', !!myRing())
    const deniedStatus = await service('status', {})
    const defaultRow = deniedStatus.bots.find((b) => b.id === 'default')
    const secondRow = deniedStatus.bots.find((b) => b.id === 's2')
    assert('the denied sender is recorded on the account it hit', defaultRow.denied && defaultRow.denied.id, STRANGER)
    assert('the OTHER account has no denied mark', secondRow.denied, null)
    assertTrue('the denied preview is masked', !String(defaultRow.deniedPreview).includes(STRANGER))
    assert('a denied sender never runs the agent', runs.length, beforeDenied)

    const allowed = await service('botsAllowPeer', { botId: 'default' })
    assertTrue('允许 TA writes the sender into the ACCOUNT allowlist', String(readFileSync(join(channelDataDir, 'accounts', 'default', 'config.json'), 'utf8')).includes(STRANGER))
    assertTrue('the other account allowlist is untouched', !String(readFileSync(join(channelDataDir, 'accounts', 's2', 'config.json'), 'utf8')).includes(STRANGER))
    assert('允许 TA clears the denied mark', allowed.status.bots.find((b) => b.id === 'default').denied, null)
    scripts.push({ text: '现在可以了' })
    daemon.notify('receive', receiveParams(ACC_A, STRANGER, { text: '我在了', timestamp: nextTs() }))
    assertTrue('the now-allowed sender reaches the agent', await waitFor(() => runs.length === beforeDenied + 1))

    // ── an unknown number (no bots.json record) is dropped, fail-closed ──
    const beforeUnknown = runs.length
    const sendsBeforeUnknown = daemon.framesOf('send').length
    scripts.push({ text: '不该出现' })
    daemon.notify('receive', receiveParams(ACC_UNKNOWN, PEER, { text: '未纳管账号', timestamp: nextTs() }))
    await sleep(60)
    assert('an unknown account runs nothing', runs.length, beforeUnknown)
    assert('an unknown account is never answered', daemon.framesOf('send').length, sendsBeforeUnknown)
    assertTrue('status exposes no unmanaged surface', !Object.prototype.hasOwnProperty.call(await service('status', {}), 'unmanaged'))

    // ── disabling one account stops routing for it only ──
    await service('botsSetEnabled', { botId: 's2', enabled: false })
    const beforeDisabled = runs.length
    daemon.notify('receive', receiveParams(ACC_B, PEER, { text: '二号停用', timestamp: nextTs() }))
    daemon.notify('receive', receiveParams(ACC_A, PEER, { text: '主号仍在', timestamp: nextTs() }))
    await waitFor(() => runs.length === beforeDisabled + 1)
    assert('the disabled account is dropped', runs.length, beforeDisabled + 1)
    assert('the enabled account still reaches its agent', runs.at(-1).sessionId, sidA)
    assertTrue('the shared daemon is still alive', daemon.alive)

    // ── unbound account drops the message (fail-closed) ──
    const bindings = await import('../../bindings.js')
    assertTrue('both bindings exist before the drop', bindings.readBindings(packDataDir).length === 2)
    bindings.unbind(packDataDir, { channel: 'signal', botId: 'default' })
    const beforeUnbound = runs.length
    scripts.push({ text: '不该出现' })
    daemon.notify('receive', receiveParams(ACC_A, PEER, { text: '没绑智能体', timestamp: nextTs() }))
    await sleep(60)
    assert('an unbound account runs nothing', runs.length, beforeUnbound)
    assertTrue('the other account still exists', existsSync(join(channelDataDir, 'accounts', 's2')))
  } finally {
    runtime.stop()
    setSpawnForTest(null)
    if (prevJava === undefined) delete process.env.FATIAO_SIGNAL_JAVA
    else process.env.FATIAO_SIGNAL_JAVA = prevJava
    if (prevCli === undefined) delete process.env.FATIAO_SIGNAL_CLI
    else process.env.FATIAO_SIGNAL_CLI = prevCli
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
