// routing.selfcheck.mjs — bot → agent → roomKey → sessionId → skillPaths.
//
// This is the pack's routing contract end to end, exercised through the REAL
// deps object (channels/registry.js#createChannelDeps) with only the host call
// stubbed. Two agents on one channel + one agent on two channels.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { addAgent, removeAgent, updateAgent } from './agents.js'
import { bind, listBindings } from './bindings.js'
import { createChannelDeps } from './channels/registry.js'
import { markOnboardingSteps, pendingFor, startOnboarding } from './onboarding.js'
import { ensureAgentSkill } from './skillpaths.js'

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

const root = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-routing-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const dataDir = join(packDir, 'data')
mkdirSync(dataDir, { recursive: true })

const calls = []
const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall: async (name, args) => {
    calls.push({ name, args })
    if (name === 'ensureSessionDir') return { sessionId: args.sessionId, absolutePath: join(root, 'sessions', args.sessionId), relativeDir: 'x' }
    if (name === 'agentRun') return { ok: true }
    if (name === 'agentCancel') return { ok: true, value: { alreadyIdle: false } }
    if (name === 'setPluginConfig') return {}
    return {}
  },
  log: () => {},
  warn: () => {},
})

const agentA = addAgent(dataDir, { name: 'A' })
const agentB = addAgent(dataDir, { name: 'B' })
const agentC = addAgent(dataDir, { name: 'C' })
bind(dataDir, { agentId: agentA.id, channel: 'telegram', botId: 'b1' })
bind(dataDir, { agentId: agentB.id, channel: 'telegram', botId: 'b2' })
bind(dataDir, { agentId: agentC.id, channel: 'wechat', botId: 'w1' })

await check('bot → agent resolves through bindings (two agents, one channel)', () => {
  assert.equal(deps.resolveAgentForBot('telegram', 'b1').id, agentA.id)
  assert.equal(deps.resolveAgentForBot('telegram', 'b2').id, agentB.id)
  assert.equal(deps.resolveAgentForBot('wechat', 'w1').id, agentC.id, 'a multi-account channel routes per account')
  assert.equal(deps.resolveAgentForBot('telegram', 'ghost'), null, 'unbound bot fails closed')
})

await check('v2 invariant: one agent owns ONE channel (a second channel replaces it)', () => {
  bind(dataDir, { agentId: agentA.id, channel: 'qq', botId: 'q1' })
  assert.equal(deps.resolveAgentForBot('telegram', 'b1'), null, 'the old channel is unbound')
  assert.equal(deps.resolveAgentForBot('qq', 'q1').id, agentA.id)
  assert.equal(listBindings(dataDir).filter((b) => b.agentId === agentA.id).length, 1)
  // put it back for the routing checks below
  bind(dataDir, { agentId: agentA.id, channel: 'telegram', botId: 'b1' })
  assert.equal(deps.resolveAgentForBot('telegram', 'b1').id, agentA.id)
})

await check('the roomKey carries the agent: same bot, different agent = different rooms', () => {
  const k1 = deps.roomKeyFor(agentA.id, 'telegram', 'b1', 'chat:7')
  const k2 = deps.roomKeyFor(agentB.id, 'telegram', 'b1', 'chat:7')
  assert.notEqual(k1, k2)
  assert.match(k1, new RegExp(`^${agentA.id}\\|telegram\\|b1\\|chat:7$`))
})

await check('sessionIdFor is sticky, deterministic and per-room', () => {
  const k1 = deps.roomKeyFor(agentA.id, 'telegram', 'b1', 'chat:7')
  const k2 = deps.roomKeyFor(agentB.id, 'telegram', 'b1', 'chat:7')
  const k3 = deps.roomKeyFor(agentA.id, 'wechat', 'w1', 'chat:7')
  const s1 = deps.sessionIdFor(k1, 'telegram')
  assert.match(s1, /^plugin_sess_bot_[0-9a-f]{16}$/)
  assert.equal(deps.sessionIdFor(k1, 'telegram'), s1, 'deterministic across calls')
  assert.notEqual(s1, deps.sessionIdFor(k2, 'telegram'))
  assert.notEqual(s1, deps.sessionIdFor(k3, 'wechat'))
  deps.rememberSessionId(k1, 'plugin_sess_bot_rebound0000001', 'telegram')
  assert.equal(deps.sessionIdFor(k1, 'telegram'), 'plugin_sess_bot_rebound0000001')
  const rotated = deps.rotateRoom(k1, 'telegram')
  assert.notEqual(rotated, 'plugin_sess_bot_rebound0000001')
  assert.equal(deps.sessionIdFor(k1, 'telegram'), rotated)
})

await check('runAgent records the room context and passes skillPaths', async () => {
  ensureAgentSkill(dataDir, agentA.id, { slug: 'own-a' })
  calls.length = 0
  const k1 = deps.roomKeyFor(agentA.id, 'telegram', 'b1', 'chat:7')
  const sid = deps.sessionIdFor(k1, 'telegram')
  await deps.runAgent({
    sessionId: sid,
    goal: 'hi',
    attachments: [{ name: 'a.txt', relPath: 'uploads/a.txt' }],
    agent: agentA,
    room: { roomKey: k1, agentId: agentA.id, channel: 'telegram', botId: 'b1', peerKey: 'chat:7', chatId: '7', chatType: 'private' },
  })
  const run = calls.find((c) => c.name === 'agentRun')
  assert.ok(run, 'agentRun was called')
  assert.equal(run.args.goal, 'hi')
  assert.deepEqual(run.args.permissionMode, { approvals: 'auto' })
  assert.equal(run.args.attachments.length, 1)
  assert.deepEqual(run.args.skillPaths, [join(dataDir, 'agents', agentA.id, 'skills', 'own-a')])
  const ctx = deps.sessionContext(sid)
  assert.equal(ctx.agentId, agentA.id)
  assert.equal(ctx.channel, 'telegram')
  assert.equal(ctx.botId, 'b1')
  assert.equal(ctx.chatId, '7')
})

await check('reuseFatiaoSkills adds the global set to the same run', async () => {
  mkdirSync(join(root, 'agent', 'skills', 'global-g'), { recursive: true })
  writeFileSync(join(root, 'agent', 'skills', 'global-g', 'SKILL.md'), 'x')
  const withReuse = updateAgent(dataDir, agentA.id, { reuseFatiaoSkills: true })
  calls.length = 0
  await deps.runAgent({ sessionId: 'plugin_sess_bot_reuse00000000001', goal: 'x', agent: withReuse })
  const paths = calls.find((c) => c.name === 'agentRun').args.skillPaths
  assert.ok(paths.some((p) => p.endsWith('own-a')), 'own skill kept')
  assert.ok(paths.some((p) => p.endsWith('global-g')), 'global skill added')
  updateAgent(dataDir, agentA.id, { reuseFatiaoSkills: false })
})

await check('a run with no skills passes an empty list, not the global set', async () => {
  calls.length = 0
  await deps.runAgent({ sessionId: 'plugin_sess_bot_none00000000001', goal: 'x', agent: { id: agentB.id, reuseFatiaoSkills: false } })
  assert.deepEqual(calls.find((c) => c.name === 'agentRun').args.skillPaths, [])
})

await check('ensureSession / cancelAgent map onto the host services', async () => {
  calls.length = 0
  await deps.ensureSession('plugin_sess_bot_ensure00000001', '第一个问题')
  const ensure = calls.find((c) => c.name === 'ensureSessionDir')
  assert.equal(ensure.args.firstMessage, '第一个问题')
  assert.deepEqual(ensure.args.permissionMode, { approvals: 'auto' })
  await deps.ensureSession('plugin_sess_bot_ensure00000001')
  assert.equal('firstMessage' in calls.filter((c) => c.name === 'ensureSessionDir').at(-1).args, false)
  await deps.cancelAgent('plugin_sess_bot_ensure00000001')
  assert.equal(calls.find((c) => c.name === 'agentCancel').args.sessionId, 'plugin_sess_bot_ensure00000001')
})

await check('progressLevelFor reads the agent record with a verbose default', () => {
  assert.equal(deps.progressLevelFor(updateAgent(dataDir, agentA.id, { replyProgress: 'chat' })), 'chat')
  assert.equal(deps.progressLevelFor(null), 'verbose')
  assert.equal(deps.progressLevelFor({}), 'verbose')
})

await check('the sticky map survives a restart (fresh deps instance, same files)', () => {
  const makeDeps = () => createChannelDeps({ dataRoot: root, packDir, hostCall: async () => ({}), log: () => {}, warn: () => {} })
  const k = deps.roomKeyFor(agentA.id, 'telegram', 'b1', 'chat:restart')
  const first = deps.sessionIdFor(k, 'telegram')
  assert.equal(makeDeps().sessionIdFor(k, 'telegram'), first, 'restart keeps the sticky id')
  const rotated = makeDeps().rotateRoom(k, 'telegram')
  assert.notEqual(rotated, first)
  assert.equal(makeDeps().sessionIdFor(k, 'telegram'), rotated, 'rotation survives the restart too')
})

await check('two agents on one channel never share a session id (per-agent rooms)', () => {
  const kA = deps.roomKeyFor(agentA.id, 'telegram', 'b1', 'chat:7')
  const kB = deps.roomKeyFor(agentB.id, 'telegram', 'b2', 'chat:7')
  const kA2 = deps.roomKeyFor(agentA.id, 'wechat', 'w1', 'chat:7')
  const ids = [deps.sessionIdFor(kA, 'telegram'), deps.sessionIdFor(kB, 'telegram'), deps.sessionIdFor(kA2, 'wechat')]
  assert.equal(new Set(ids).size, 3, `one agent twice + two agents once must differ: ${ids.join(', ')}`)
})

await check('two accounts on ONE multi-account channel route independently (stale ids fail closed)', async () => {
  // wechat is a normal multi-account channel now: two agents, two accounts, and
  // the SAME peer on each account is a different room (no cross-account collision).
  bind(dataDir, { agentId: agentC.id, channel: 'wechat', botId: 'w2' })
  const agentD = addAgent(dataDir, { name: 'D' })
  bind(dataDir, { agentId: agentD.id, channel: 'wechat', botId: 'w1' })
  assert.equal(deps.resolveAgentForBot('wechat', 'w1').id, agentD.id)
  assert.equal(deps.resolveAgentForBot('wechat', 'w2').id, agentC.id)
  assert.equal(deps.resolveAgentForBot('wechat', 'w9'), null, 'a stale account id fails closed')
  assert.equal(deps.resolveAgentForBot('wechat', ''), null)
  const k1 = deps.roomKeyFor(agentD.id, 'wechat', 'w1', 'chat:same')
  const k2 = deps.roomKeyFor(agentC.id, 'wechat', 'w2', 'chat:same')
  assert.notEqual(k1, k2, 'the account id is part of the room key')
  assert.notEqual(deps.sessionIdFor(k1, 'wechat'), deps.sessionIdFor(k2, 'wechat'))
  // The legacy account id still routes (D2: existing rooms/bindings stay valid).
  bind(dataDir, { agentId: agentD.id, channel: 'wechat', botId: 'account' })
  assert.equal(deps.resolveAgentForBot('wechat', 'account').id, agentD.id)
  assert.equal(deps.resolveAgentForBot('wechat', 'w1'), null, 'the moved claim left w1 unbound')
})

await check('a deleted agent leaves its bot fail-closed (binding kept, no agent)', () => {
  const temp = addAgent(dataDir, { name: 'gone' })
  bind(dataDir, { agentId: temp.id, channel: 'telegram', botId: 'b-gone' })
  assert.equal(deps.resolveAgentForBot('telegram', 'b-gone').id, temp.id)
  removeAgent(dataDir, temp.id) // binding deliberately left behind (crash / manual delete)
  assert.equal(deps.resolveAgentForBot('telegram', 'b-gone'), null, 'no agent = no route (never another agent)')
  assert.ok(listBindings(dataDir).some((b) => b.botId === 'b-gone'), 'the orphan row stays visible for the admin')
  // ...and deleting through the normal path clears the bindings.
  const viaStore = addAgent(dataDir, { name: 'gone-2' })
  bind(dataDir, { agentId: viaStore.id, channel: 'telegram', botId: 'b-gone-2' })
  deps.unbindAgent(viaStore.id)
  assert.equal(deps.resolveAgentForBot('telegram', 'b-gone-2'), null)
})

await check('dataDir(channel) is inside the pack data dir (jail shape)', () => {
  assert.equal(deps.dataDir('telegram'), join(packDir, 'data', 'channels', 'telegram'))
  assert.equal(deps.dataDir('wechat'), join(packDir, 'data', 'channels', 'wechat'))
})

await check('v7: the routing layer NEVER sends anything for a pending onboarding', async () => {
  const outboxFile = join(dataDir, 'channels', 'telegram', 'outbox.json')
  const order = []
  const spyDeps = createChannelDeps({
    dataRoot: root,
    packDir,
    hostCall: async (name) => {
      if (name === 'agentRun') {
        const queued = existsSync(outboxFile) ? JSON.parse(readFileSync(outboxFile, 'utf8')).length : 0
        order.push(`run:queued=${queued}`)
      }
      return { ok: true }
    },
    log: () => {},
    warn: () => {},
  })
  startOnboarding(dataDir, { agentId: agentA.id, channel: 'telegram', locale: 'zh' })
  const room = { roomKey: 'k-v7', agentId: agentA.id, channel: 'telegram', botId: 'b1', peerKey: 'chat:55', chatId: '55', chatType: 'private' }
  await spyDeps.runAgent({ sessionId: 'plugin_sess_bot_onboard0000001', goal: 'hi', agent: agentA, room })
  assert.equal(existsSync(outboxFile), false, 'no channel was asked to queue anything')
  assert.deepEqual(order, ['run:queued=0'], 'the run dispatches; nothing is spooled or drained first')
  const rec = pendingFor(dataDir, agentA.id)
  assert.equal(rec.step, 'name', 'the record is untouched by the run')
  // A second inbound changes nothing either; the appendix (pi seat) owns asking.
  order.length = 0
  await spyDeps.runAgent({ sessionId: 'plugin_sess_bot_onboard0000002', goal: 'again', agent: agentA, room: { ...room, peerKey: 'chat:55' } })
  assert.equal(existsSync(outboxFile), false, 'still nothing queued')
  assert.deepEqual(order, ['run:queued=0'])
  // Answering one step just moves the record; the routing layer still sends nothing.
  markOnboardingSteps(dataDir, agentA.id, ['name'])
  order.length = 0
  await spyDeps.runAgent({ sessionId: 'plugin_sess_bot_onboard0000003', goal: 'x', agent: agentA, room: { ...room, peerKey: 'chat:56' } })
  assert.deepEqual(order, ['run:queued=0'], 'no send at any step')
  assert.equal(pendingFor(dataDir, agentA.id).step, 'persona', 'the next step is ready for the appendix')
  markOnboardingSteps(dataDir, agentA.id, ['persona', 'reuse'])
  assert.equal(pendingFor(dataDir, agentA.id), null)
})

await check('a run with no room at all still dispatches, and touches no channel file', async () => {
  const outboxFile = join(dataDir, 'channels', 'telegram', 'outbox.json')
  startOnboarding(dataDir, { agentId: agentC.id, channel: 'telegram', locale: 'zh' })
  calls.length = 0
  await deps.runAgent({ sessionId: 'plugin_sess_bot_onboard0000004', goal: 'x', agent: agentC })
  assert.ok(calls.some((c) => c.name === 'agentRun'), 'the run still goes out')
  assert.equal(existsSync(outboxFile), false, 'no room = nothing spooled')
  assert.equal(pendingFor(dataDir, agentC.id).step, 'name', 'still pending, done by the appendix')
  markOnboardingSteps(dataDir, agentC.id, ['name', 'persona', 'reuse'])
})

rmSync(root, { recursive: true, force: true })
console.log(`\nrouting.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
