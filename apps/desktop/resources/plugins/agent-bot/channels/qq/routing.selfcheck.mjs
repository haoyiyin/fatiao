// routing.selfcheck.mjs — the agent-routing invariants of this port.
//
// The five standalone packs routed a bot → session with a per-bot persona and a
// pack-level 过程消息 setting. agent-bot routes bot → AGENT → session and keeps
// persona / 过程消息 on the agent record. This suite pins exactly that:
//   1. inbound resolves bot → owning agent → roomKey → sessionId, and the run
//      carries the agent's own skillPaths (computed by the pack core);
//   2. the agent persona reaches before_agent_start, and a legacy per-bot
//      `persona` field in bots.json contributes NOTHING;
//   3. 过程消息 comes from the agent record — a stale channel-level
//      `replyProgress` key is ignored.
//
// Pure node: fake WebSocket gateway, scripted HTTP transport, stub hostCall.
// The resolution assertion is mutation-proved in the port report: changing the
// agent id in the roomKey (e.g. `bot.id` instead of `agent.id`) turns it red.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PROGRESS_RULES, createExtensions } from '../../extension.js'
import { addAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createChannelDeps } from '../registry.js'
import { createRuntime, promptAppendix } from './index.js'
import { addBot } from './bots.js'
import { setTransportForTest } from './http.js'
import { setWsFactoryForTest } from './qqbot.js'

let pass = 0
let fail = 0
async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log('ok -', name)
  } catch (e) {
    fail++
    console.error('FAIL -', name + ':', e && e.message ? e.message : e)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(cond, timeoutMs = 3000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`)
    await sleep(10)
  }
}

const root = mkdtempSync(join(tmpdir(), 'fatiao-qq-routing-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'qq')
const sessionCwd = join(root, 'session-cwd')
mkdirSync(dataDir, { recursive: true })
mkdirSync(sessionCwd, { recursive: true })
writeFileSync(join(packDir, 'config.json'), JSON.stringify({ enabled: true }))
// A STALE channel-level replyProgress must be ignored (it moved to the agent).
writeFileSync(join(dataDir, 'config.json'), JSON.stringify({ enabled: true, baseUrl: 'https://api.bot.qq.com', replyProgress: 'verbose' }))

// ── fake platform ──

setTransportForTest(async (req) => {
  const url = String(req.url)
  if (url.endsWith('/app/getAppAccessToken')) {
    const appId = (() => {
      try {
        return JSON.parse(String(req.body)).appId
      } catch {
        return 'X'
      }
    })()
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ access_token: `TOK-${appId}`, expires_in: '7200' })) }
  }
  if (url.endsWith('/gateway')) {
    return { status: 200, headers: {}, ok: true, body: Buffer.from(JSON.stringify({ url: 'wss://gw.example/websocket' })) }
  }
  return { status: 200, headers: {}, ok: true, body: Buffer.from('{}') }
})

const sockets = []
class FakeSocket {
  constructor(url) {
    this.url = url
    this.sent = []
    this.closed = false
    sockets.push(this)
  }
  send(raw) {
    this.sent.push(typeof raw === 'string' ? JSON.parse(raw) : raw)
  }
  close() {
    this.closed = true
  }
  hello() {
    this.onopen?.({})
    this.onmessage?.({ data: JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }) })
  }
  dispatch(type, data) {
    this.onmessage?.({ data: JSON.stringify({ op: 0, s: 1, t: type, d: data }) })
  }
  identify() {
    return this.sent.find((f) => f.op === 2)
  }
}
setWsFactoryForTest((url) => new FakeSocket(url))

// ── fixtures: two agents, one bot each ──

const agentA = addAgent(packData, { name: '甲助手', persona: '你是甲，回答要引用甲的知识。', replyProgress: 'chat', reuseFatiaoSkills: false })
const agentB = addAgent(packData, { name: '乙助手', persona: '你是乙。', replyProgress: 'verbose', reuseFatiaoSkills: false })
// The agent's own skill tree (the only writable skill area).
const skillDir = join(packData, 'agents', agentA.id, 'skills', 'demo')
mkdirSync(skillDir, { recursive: true })
writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: demo\ndescription: routing fixture\n---\nbody\n')

const botA = addBot(dataDir, { label: 'A', appId: 'APP-A', appSecret: 'SEC-A', dmPolicy: 'open' })
const botB = addBot(dataDir, { label: 'B', appId: 'APP-B', appSecret: 'SEC-B', dmPolicy: 'open' })
// Legacy per-bot persona: the port must ignore it (it lives on the agent now).
{
  const file = join(dataDir, 'bots.json')
  const doc = JSON.parse(readFileSync(file, 'utf8'))
  for (const b of doc.bots) b.persona = '旧机器人身份，不该出现'
  writeFileSync(file, JSON.stringify(doc, null, 2))
}
bind(packData, { agentId: agentA.id, channel: 'qq', botId: botA.id })
bind(packData, { agentId: agentB.id, channel: 'qq', botId: botB.id })

// ── stub hostCall + runtime ──

const hostCalls = []
const hostCall = async (name, args) => {
  hostCalls.push({ name, args })
  if (name === 'ensureSessionDir') {
    const abs = join(sessionCwd, String(args?.sessionId))
    mkdirSync(abs, { recursive: true })
    return { sessionId: args.sessionId, absolutePath: abs, relativeDir: `x/${args.sessionId}` }
  }
  if (name === 'agentRun') return { ok: true, value: { sessionId: args.sessionId } }
  if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
  return { ok: true }
}
const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall,
  hostRequire: async () => ({ shell: { openExternal: async () => {} } }),
  log: () => {},
  warn: () => {},
})
// Lane F: capture the titler target the pipeline passes as ensureSession's 3rd arg.
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const runtime = createRuntime(deps)
runtime.start()

const c2c = (over = {}) => ({
  id: over.id || 'MSG-1',
  author: { id: 'A', user_openid: over.peer || 'PEER-1', bot: false },
  content: over.content ?? '你好',
  message_type: 0,
  message_scene: { source: 'default', ext: [`msg_idx=${over.idx || 'IDX-1'}`] },
  timestamp: '2026-07-21T10:00:00+08:00',
})

const sleepOk = async (ms) => new Promise((r) => setTimeout(r, ms))

// ── 1. inbound → agent → sessionId + skillPaths ──

await check('inbound routes to the bot owner agent: right sessionId + skillPaths', async () => {
  await waitFor(() => sockets.length >= 2, 3000, 'sockets')
  for (const s of sockets) s.hello()
  hostCalls.length = 0
  sockets.find((s) => s.identify()?.d?.token === 'QQBot TOK-APP-A').dispatch('C2C_MESSAGE_CREATE', c2c())
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'agentRun')
  const run = hostCalls.find((c) => c.name === 'agentRun')
  const expectedRoomKey = deps.roomKeyFor(agentA.id, 'qq', botA.id, 'u:PEER-1')
  assert.equal(
    run.args.sessionId,
    deps.sessionIdFor(expectedRoomKey, 'qq'),
    'the session id derives from <agentId>|qq|<botId>|<peerKey> — NOT from the bot alone',
  )
  assert.match(run.args.sessionId, /^plugin_sess_bot_[0-9a-f]{16}$/)
  assert.deepEqual(
    run.args.skillPaths,
    [skillDir],
    'the run carries the agent’s own skill dirs (computed by the pack core)',
  )
  assert.deepEqual(run.args.permissionMode, { approvals: 'auto' })
  assert.equal(run.args.goal, '你好')
  const ensure = hostCalls.find((c) => c.name === 'ensureSessionDir')
  assert.equal(ensure.args.sessionId, run.args.sessionId)
  assert.equal(ensure.args.firstMessage, '你好')
  const target = ensureTargets.find((e) => e.sessionId === ensure.args.sessionId).target
  assert.equal(target.botId, botA.id, 'target carries this bot id')
  assert.equal(target.channel, 'qq', 'target carries the channel id')
  assert.equal(target.agent.id, agentA.id, 'target carries the bound agent')
})

await check('a different bot bound to another agent gets a different session + skills', async () => {
  hostCalls.length = 0
  sockets.find((s) => s.identify()?.d?.token === 'QQBot TOK-APP-B').dispatch('C2C_MESSAGE_CREATE', c2c({ id: 'MSG-2', idx: 'IDX-2', content: '乙你好' }))
  await waitFor(() => hostCalls.some((c) => c.name === 'agentRun'), 3000, 'agentRun B')
  const run = hostCalls.find((c) => c.name === 'agentRun')
  const roomKeyB = deps.roomKeyFor(agentB.id, 'qq', botB.id, 'u:PEER-1')
  assert.equal(run.args.sessionId, deps.sessionIdFor(roomKeyB, 'qq'))
  assert.deepEqual(run.args.skillPaths, [], 'no own skills + reuse off = NO skills (fail-closed, not the global set)')
})

await check('an unbound bot drops the message fail-closed', async () => {
  const botC = addBot(dataDir, { label: 'C', appId: 'APP-C', appSecret: 'SEC-C', dmPolicy: 'open' })
  assert.ok(botC.id)
  hostCalls.length = 0
  await runtime.service('sync')
  await waitFor(() => sockets.some((s) => s.identify()?.d?.token === 'QQBot TOK-APP-C' && !s.closed) || sockets.some((s) => !s.closed && !s.sent.some((f) => f.op === 2)), 3000, 'bot C socket')
  const sock = sockets.filter((s) => !s.closed).at(-1)
  sock.hello()
  sock.dispatch('C2C_MESSAGE_CREATE', c2c({ id: 'MSG-3', idx: 'IDX-3', content: '没人管的机器人' }))
  await sleep(120)
  assert.equal(hostCalls.filter((c) => c.name === 'agentRun').length, 0, 'no binding = no run')
})

// ── 2/3. persona + 过程消息 come from the agent record ──

await check('agent persona + the agent’s 过程消息 reach before_agent_start (bot persona ignored)', async () => {
  const ctx = deps.sessionContext(deps.sessionIdFor(deps.roomKeyFor(agentA.id, 'qq', botA.id, 'u:PEER-1'), 'qq'))
  assert.ok(ctx && ctx.agentId === agentA.id, 'the session context names the agent')
  const registered = {}
  const pi = { on: (name, fn) => ((registered[name] ||= []).push(fn)) }
  const api = {
    slug: 'agent-bot',
    dataRoot: root,
    dataDir: packData,
    sessionId: ctx.sessionId,
    cwd: dataDir,
    hostCall: hostCall,
    require: async () => ({}),
    log: () => {},
  }
  createExtensions(api, { packDir, deps, channels: new Map([['qq', await import('./index.js')]]) }).agentHooks[0](pi)
  const [hook] = registered.before_agent_start
  const res = await hook({ systemPrompt: 'BASE' })
  assert.ok(res && typeof res.systemPrompt === 'string')
  assert.ok(res.systemPrompt.includes('你是甲，回答要引用甲的知识。'), 'the AGENT persona is appended')
  assert.ok(!res.systemPrompt.includes('旧机器人身份，不该出现'), 'a legacy per-bot persona contributes nothing')
  assert.ok(res.systemPrompt.includes(PROGRESS_RULES.chat), '过程消息 = chat comes from the agent record')
  assert.ok(!res.systemPrompt.includes(PROGRESS_RULES.verbose), 'the stale channel-level replyProgress is ignored')
  assert.ok(res.systemPrompt.includes(promptAppendix), 'the channel appendix goes last')
})

await check('a non-channel session gets no system prompt changes', async () => {
  const registered = {}
  const pi = { on: (name, fn) => ((registered[name] ||= []).push(fn)) }
  const api = {
    slug: 'agent-bot',
    dataRoot: root,
    dataDir: packData,
    sessionId: 'plugin_sess_bot_notmine',
    cwd: dataDir,
    hostCall: hostCall,
    require: async () => ({}),
    log: () => {},
  }
  createExtensions(api, { packDir, deps, channels: new Map([['qq', await import('./index.js')]]) }).agentHooks[0](pi)
  const [hook] = registered.before_agent_start
  assert.equal(await hook({ systemPrompt: 'BASE' }), undefined)
})

await runtime.stop()
rmSync(root, { recursive: true, force: true })
setTransportForTest(null)
setWsFactoryForTest(null)

console.log(`\nrouting.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
