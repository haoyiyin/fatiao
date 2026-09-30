// integration.selfcheck.mjs — whole-channel integration for the agent-bot Signal
// adapter: the REAL pack core deps (agents / bindings / skillPaths / session
// contexts) + the REAL pack pi-extension (persona, 过程消息, appendix) + the
// channel's own runtime, driven by one fake signal-cli transport.
//
// What this locks (the new wiring):
//   * an inbound message resolves bot → agent → sessionId → skillPaths, and the
//     host sees exactly those args;
//   * the agent persona reaches before_agent_start (the old per-bot persona is
//     gone), 过程消息 comes from the agent record, and reuseFatiaoSkills decides
//     whether the global skill set joins the run;
//   * the reply + the artifact.import file are spooled by the real hooks and
//     delivered once by the backend drain.
//
// Offline: no network, no real signal-cli, no credentials.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/integration.selfcheck.mjs

import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createChannelDeps, readEventRing } from '../registry.js'
import { createPiExtensions, PROGRESS_RULES } from '../../pi-extension.js'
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

const ACCOUNT = '+491700000000'
const PEER = '+491711111111'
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

function receiveParams(peer, { text = '', attachments = [], timestamp = nextTs() } = {}) {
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
    account: ACCOUNT,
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
      // Drive the REAL pack pi-extension for this session the way pi would.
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

  const agent = deps.addAgent({ name: '小发', persona: '你是小发，说话简短。', replyProgress: 'chat', reuseFatiaoSkills: false })
  ensureAgentSkill(packDataDir, agent.id, { slug: 'report-helper', description: '写报告的技能', body: '# report-helper' })
  deps.bind({ agentId: agent.id, channel: 'signal', botId: 'default' })

  const scripts = []
  const extensionFireCache = new Map()
  let signalModule = null

  /** Registers the real pack pi-extension for one session (cached per session). */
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
    createPiExtensions(api, { packDir, deps, channels: new Map([['signal', signalModule]]) }).agentHooks[0](pi)
    fire = async (name, event) => {
      const out = []
      for (const fn of handlers.get(name) || []) out.push(await fn(event))
      return out
    }
    extensionFireCache.set(sessionId, fire)
    return fire
  }

  // A paired account with the tests' allowlist already on disk (the migration /
  // pairing path writes this same file).
  writeFileSync(
    join(channelDataDir, 'config.json'),
    JSON.stringify({ enabled: true, account: ACCOUNT, allowedUserIds: PEER, chunkDelayMs: 0 }, null, 2),
  )

  signalModule = await import('./index.js')
  const runtime = signalModule.createRuntime(deps)
  await runtime.start()
  const daemon = FAKES.find((c) => c.account === ACCOUNT && c.alive)
  assertTrue('the daemon is connected for the linked account', Boolean(daemon))

  try {
    // ── inbound resolves bot → agent → sessionId → skillPaths ──
    const roomKey = deps.roomKeyFor(agent.id, 'signal', 'default', PEER)
    const expectedSid = deps.sessionIdFor(roomKey, 'signal')
    const ownSkillDir = agentSkillDir(packDataDir, agent.id, 'report-helper')
    const report = join(dataRoot, 'sessions', expectedSid, 'report.md')
    mkdirSync(join(dataRoot, 'sessions', expectedSid), { recursive: true })
    writeFileSync(report, '# report')

    // Both delivery paths in one run: the artifact.import handover AND the MEDIA:
    // fallback line name the same file — it must go out exactly once.
    scripts.push({
      text: `报告在附件里\nMEDIA:${report}`,
      toolResults: [{ toolName: 'artifact_import', isError: false, input: { path: report } }],
    })
    daemon.notify('receive', receiveParams(PEER, { text: TITLE_TEXT }))
    assertTrue('the inbound message starts a run', await waitFor(() => runs.length === 1 && runs[0].systemPrompt))
    const run = runs[0]
    assert('ensureSessionDir gets the agent-scoped room session id', ensures[0].sessionId, expectedSid)
    assert('the first message becomes the session title', ensures[0].firstMessage, TITLE_TEXT)
    assert('ensureSessionDir is auto-approved', ensures[0].permissionMode, { approvals: 'auto' })
    assert('agentRun targets the same session', run.sessionId, expectedSid)
    assert('agentRun gets the message as the goal', run.goal, TITLE_TEXT)
    assert('agentRun is auto-approved', run.permissionMode, { approvals: 'auto' })
    assert('skillPaths are the bound agent own skills (reuse off)', run.skillPaths, [ownSkillDir])
    const context = deps.sessionContext(expectedSid)
    assert('the session context names the agent and the fixed bot id', [context.agentId, context.channel, context.botId, context.peerKey], [agent.id, 'signal', 'default', PEER])

    // ── persona + 过程消息 reach before_agent_start from the AGENT record ──
    assertTrue('the product prompt survives into the channel session', run.systemPrompt.startsWith('PRODUCT PROMPT'))
    assertTrue('the agent persona reaches the system prompt', run.systemPrompt.includes('你是小发，说话简短。'))
    assertTrue('过程消息 rules come from the agent record (chat)', run.systemPrompt.includes(PROGRESS_RULES.chat))
    assertTrue('the verbose rule is not smuggled in', !run.systemPrompt.includes(PROGRESS_RULES.verbose))
    assertTrue('the channel appendix comes last', run.systemPrompt.endsWith(CHANNEL_APPENDIX))
    const rawChannelConfig = readFileSync(join(channelDataDir, 'config.json'), 'utf8')
    assertTrue('the channel config carries no persona (old per-bot field deleted)', !rawChannelConfig.includes('persona'))

    // Changing the agent record changes the next run's prompt.
    updateAgent(packDataDir, agent.id, { replyProgress: 'off' })
    scripts.push({ text: '第二个回答' })
    daemon.notify('receive', receiveParams(PEER, { text: '再来一次', timestamp: nextTs() }))
    assertTrue('the second run happened', await waitFor(() => runs.length === 2 && runs[1].systemPrompt))
    assertTrue('过程消息 follows the agent record edit (off)', runs[1].systemPrompt.includes(PROGRESS_RULES.off))
    assertTrue('off drops the chat rule', !runs[1].systemPrompt.includes(PROGRESS_RULES.chat))

    // ── reuseFatiaoSkills decides whether the global set joins ──
    const globalSkillDir = join(dataRoot, 'agent', 'skills', 'global-one')
    mkdirSync(globalSkillDir, { recursive: true })
    writeFileSync(join(globalSkillDir, 'SKILL.md'), '---\nname: global-one\ndescription: d\n---\n')
    updateAgent(packDataDir, agent.id, { reuseFatiaoSkills: true })
    daemon.notify('receive', receiveParams(PEER, { text: '复用全局技能', timestamp: nextTs() }))
    assertTrue('the reuse run happened', await waitFor(() => runs.length === 3 && runs[2].systemPrompt))
    assertTrue('reuse on adds the global skill set', runs[2].skillPaths.includes(globalSkillDir))
    assertTrue('reuse on keeps the agent own skills', runs[2].skillPaths.includes(ownSkillDir))
    updateAgent(packDataDir, agent.id, { reuseFatiaoSkills: false })
    daemon.notify('receive', receiveParams(PEER, { text: '只用自己的技能', timestamp: nextTs() }))
    assertTrue('the non-reuse run happened', await waitFor(() => runs.length === 4 && runs[3].systemPrompt))
    assertTrue('reuse off drops the global skill set again', !runs[3].skillPaths.includes(globalSkillDir))

    // ── the real hooks spooled the reply + file; the backend drain delivers ──
    await runtime.service('sync')
    assertTrue('the final reply is delivered (MEDIA line stripped)', await waitFor(() => daemon.delivered.some((d) => d.peer === PEER && d.message === '报告在附件里')))
    const fileFrames = daemon.framesOf('send').filter((f) => f.params.recipient[0] === PEER && Array.isArray(f.params.attachments) && f.params.attachments[0] === report)
    assert('an artifact.import + MEDIA fallback sends the file exactly once', fileFrames.length, 1)
    assertTrue('typing is announced to the peer', daemon.framesOf('sendTyping').some((f) => f.params.recipient[0] === PEER))

    // ── a stranger is denied FAIL-CLOSED, but never silently (v8.1) ──
    // The allowlist is the only thing between the account and every sender: an
    // entry that is not in it must NOT mute the bot without a trace.
    const STRANGER = '+491799999999'
    const service = (method, args) => runtime.service(method, args)
    writeFileSync(
      join(channelDataDir, 'config.json'),
      JSON.stringify({ enabled: true, account: ACCOUNT, dmPolicy: 'allowlist', allowedUserIds: PEER, chunkDelayMs: 0 }, null, 2),
    )
    const beforeDenied = runs.length
    const myRing = () => readEventRing(packDir).find((e) => e.channel === 'signal' && e.reason === 'not-allowed' && String(e.detail || '').includes(STRANGER))
    scripts.push({ text: '不该出现' })
    daemon.notify('receive', receiveParams(STRANGER, { text: '陌生人说话', timestamp: nextTs() }))
    await waitFor(() => !!myRing())
    assertTrue('the denied drop lands in the ring with the raw sender', !!myRing())
    const deniedStatus = await service('status', {})
    assert('the denied sender is on the account state', deniedStatus.bots[0].denied && deniedStatus.bots[0].denied.id, STRANGER)
    assertTrue('the denied preview is masked', !String(deniedStatus.bots[0].deniedPreview).includes(STRANGER))
    assert('a denied sender never runs the agent', runs.length, beforeDenied)

    const allowed = await service('botsAllowPeer', { botId: 'default' })
    assertTrue('允许 TA writes the sender into the allowlist', String(allowed.status.config.allowedUserIds).includes(STRANGER))
    assert('允许 TA clears the denied mark', allowed.status.bots[0].denied, null)
    scripts.push({ text: '现在可以了' })
    daemon.notify('receive', receiveParams(STRANGER, { text: '我在了', timestamp: nextTs() }))
    await waitFor(() => runs.length === beforeDenied + 1)
    assert('the now-allowed sender reaches the agent', runs.length, beforeDenied + 1)

    // ── unbound account drops the message (fail-closed) ──
    const bindings = await import('../../bindings.js')
    assertTrue('the binding exists before the drop', bindings.readBindings(packDataDir).length === 1)
    bindings.unbind(packDataDir, { channel: 'signal', botId: 'default' })
    const beforeUnbound = runs.length
    scripts.push({ text: '不该出现' })
    daemon.notify('receive', receiveParams(PEER, { text: '没绑智能体', timestamp: nextTs() }))
    await sleep(50)
    assert('an unbound account runs nothing', runs.length, beforeUnbound)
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
