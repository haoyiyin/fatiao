// wechat/index.selfcheck.mjs — the NEW wiring the adapter contract added.
//
// Asserted here (the ported suites cover behaviour; this covers the seams):
//   * an inbound message resolves bot → binding → AGENT, derives the sticky
//     session id from the pack's roomKey, and passes the per-run skillPaths
//     computed by the pack core (agent skills, reuse-fatiao opt-in, disabled
//     excluded) — end-to-end through the runtime, not a stub
//   * agentIdForBot / botsList expose the single-account `account` bot bindings use
//   * the channel module loads with ONLY this channel present (no sibling import)
//   * persona / 过程消息 have no channel-level keys left (they moved to the agent)
//
// Pure node, no Electron, no network (fake iLink transport).

import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setTransportForTest } from './http.js'
import * as wechat from './index.js'
import { addAgent, updateAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { ensureAgentSkill, setAgentSkillHidden, agentSkillDir } from '../../skillpaths.js'
import { newSessionId, roomKeyFor } from '../../sessionmap-core.js'
import { createChannelDeps, discoverChannels } from '../registry.js'

let pass = 0
let fail = 0

async function check(name, fn) {
  try {
    await fn()
    pass++
    console.log(`ok - ${name}`)
  } catch (e) {
    fail++
    console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(cond, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (await cond()) return
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label || 'condition'}`)
    await sleep(25)
  }
}

// ── temp dataRoot: agent + skills + binding ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-wechat-index-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const channelDir = join(packData, 'channels', 'wechat')
mkdirSync(channelDir, { recursive: true })
writeFileSync(
  join(channelDir, 'config.json'),
  JSON.stringify({ enabled: true, botToken: 'tok-index', dmPolicy: 'allowlist', allowedUserIds: 'peerA@im.wechat' }),
)

const agent = addAgent(packData, { name: '微信助手', replyProgress: 'chat', reuseFatiaoSkills: false })
bind(packData, { agentId: agent.id, channel: 'wechat', botId: 'account' })
const ownSkillDir = ensureAgentSkill(packData, agent.id, { slug: 'agent-skill', description: 'agent-owned skill' }).dir
const globalSkillDir = join(root, 'agent', 'skills', 'global-skill')
mkdirSync(globalSkillDir, { recursive: true })
writeFileSync(join(globalSkillDir, 'SKILL.md'), '---\nname: global-skill\ndescription: global\n---\n\nbody\n')

const ROOM_KEY = roomKeyFor(agent.id, 'wechat', 'account', 'peerA@im.wechat')
const DERIVED_SESSION = newSessionId(ROOM_KEY)

// ── fake iLink transport ──

const server = { updates: [], lastBuf: 'B0' }
setTransportForTest(async (req) => {
  const path = new URL(req.url).pathname
  const json = (obj) => ({ status: 200, ok: true, headers: {}, body: Buffer.from(JSON.stringify(obj)) })
  if (path.endsWith('/getupdates')) {
    const next = server.updates.length ? server.updates.shift() : { ret: 0, msgs: [], get_updates_buf: server.lastBuf }
    if (next.get_updates_buf !== undefined) server.lastBuf = next.get_updates_buf
    return json(next)
  }
  return json({ ret: 0 })
})

const hostCalls = { agentRun: [], ensureSessionDir: [], agentCancel: [] }
const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall: async (name, args) => {
    if (name === 'ensureSessionDir') {
      hostCalls.ensureSessionDir.push(args)
      const abs = join(root, 'sessions', args.sessionId)
      mkdirSync(abs, { recursive: true })
      return { sessionId: args.sessionId, absolutePath: abs }
    }
    if (name === 'agentRun') {
      hostCalls.agentRun.push(args)
      return { ok: true }
    }
    if (name === 'agentCancel') {
      hostCalls.agentCancel.push(args)
      return { ok: true }
    }
    throw new Error(`unexpected host.call('${name}')`)
  },
  hostRequire: async (id) => {
    throw new Error(`unexpected require('${id}')`)
  },
  log: () => {},
  warn: () => {},
})
const runtime = wechat.createRuntime(deps)
await runtime.start()

function pushText(id, text, peer = 'peerA@im.wechat') {
  server.updates.push({
    ret: 0,
    msgs: [{ message_id: id, from_user_id: peer, context_token: `CTX-${id}`, item_list: [{ type: 1, text_item: { text } }] }],
    get_updates_buf: `B-${id}`,
  })
}

// ── 1. routing: agent + sessionId + skillPaths ──

await check('inbound resolves the right agent + sessionId + skillPaths (reuse off)', async () => {
  pushText('seed-1', '你好')
  await waitFor(() => hostCalls.agentRun.length === 1, 8000, 'first run')
  const run = hostCalls.agentRun[0]
  assert.equal(run.sessionId, DERIVED_SESSION, `session id derives from roomKey ${ROOM_KEY}`)
  assert.equal(run.sessionId, newSessionId(roomKeyFor(agent.id, 'wechat', 'account', 'peerA@im.wechat')))
  assert.deepEqual(run.skillPaths, [ownSkillDir], 'reuse off = only the agent own skill dir')
  assert.equal(run.goal, '你好')
  assert.deepEqual(hostCalls.ensureSessionDir[0].permissionMode, { approvals: 'auto' })
})

await check('reuseFatiaoSkills adds the global set; disabled skills stay out', async () => {
  updateAgent(packData, agent.id, { reuseFatiaoSkills: true })
  pushText('seed-2', '再来')
  await waitFor(() => hostCalls.agentRun.length === 2, 8000, 'second run')
  const run = hostCalls.agentRun[1]
  assert.deepEqual(
    [...run.skillPaths].sort(),
    [ownSkillDir, globalSkillDir].sort(),
    'reuse on = agent skills + global enabled skills',
  )

  setAgentSkillHidden(packData, agent.id, 'agent-skill', true)
  pushText('seed-3', '第三条')
  await waitFor(() => hostCalls.agentRun.length === 3, 8000, 'third run')
  const third = hostCalls.agentRun[2]
  assert.ok(!third.skillPaths.includes(ownSkillDir), 'a hidden agent skill is not shipped to the run')
  assert.ok(third.skillPaths.includes(globalSkillDir), 'global set still there')
  setAgentSkillHidden(packData, agent.id, 'agent-skill', false)
})

await check('agentIdForBot names the single account; unknown bot ids fail closed', async () => {
  assert.equal(runtime.agentIdForBot('account'), agent.id)
  assert.equal(runtime.agentIdForBot('b1'), null)
  assert.equal(runtime.agentIdForBot(''), null)
  const listed = runtime.service('botsList')
  assert.equal(listed.max, 1)
  assert.equal(listed.bots[0].id, 'account', 'bindingsAdd contract: the account bot is listed')
})

// ── 2. the pack loads with only this channel present ──

await check('channel loads alone: discovery finds only wechat, runtime builds', async () => {
  const miniPack = join(root, 'agent', 'plugins', 'mini-bot')
  mkdirSync(join(miniPack, 'channels'), { recursive: true })
  cpSync(join(dirname(fileURLToPath(import.meta.url))), join(miniPack, 'channels', 'wechat'), { recursive: true })
  const packRoot = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))))
  cpSync(join(packRoot, 'filekey.js'), join(miniPack, 'filekey.js'))
  cpSync(join(packRoot, 'qr.js'), join(miniPack, 'qr.js'))
  const mods = await discoverChannels(miniPack, { log: () => {} })
  assert.equal(mods.size, 1, 'no sibling channel needed')
  const mod = mods.get('wechat')
  assert.ok(mod && typeof mod.createRuntime === 'function')
  const miniDeps = createChannelDeps({
    dataRoot: root,
    packDir: miniPack,
    hostCall: async () => ({ ok: true }),
    hostRequire: async () => {
      throw new Error('unreachable')
    },
    log: () => {},
    warn: () => {},
  })
  const mini = mod.createRuntime(miniDeps)
  assert.ok(mini.status && mini.hooks && mini.tools['send-file'])
  await mini.stop()
  assert.equal(mod.id, 'wechat')
  assert.deepEqual(mod.caps, { bots: false, pair: true, brands: false, multiAccount: false })
  assert.ok(String(mod.promptAppendix).includes('微信单聊'))
})

// ── 3. no direct host calls in the transport files; agent owns persona/progress ──

await check('inbound/hooks/sendfile never call the host directly (deps only)', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  for (const file of ['inbound.js', 'hooks.js', 'sendfile.js']) {
    const src = readFileSync(join(here, file), 'utf8')
    assert.ok(!src.includes('hostCall'), `${file} must not call hostCall`)
    assert.ok(!src.includes("'agentRun'") && !src.includes('"agentRun"'), `${file} must not name the raw host service`)
  }
  const indexSrc = readFileSync(join(here, 'index.js'), 'utf8')
  assert.ok(!indexSrc.includes('hostCall('), 'index.js routes host work through deps')
})

await check('channel config has no persona / replyProgress keys (agent record owns them)', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'store.js'), 'utf8')
  assert.ok(!src.includes('persona'), 'store.js must not persist a channel persona')
  assert.ok(!src.includes('replyProgress'), 'store.js must not persist a channel 过程消息 level')
  const cfg = runtime.service('globalGet')
  assert.ok(!('persona' in cfg), 'globalGet has no persona key')
  assert.ok(!('replyProgress' in cfg), 'globalGet has no replyProgress key')
  assert.ok('hasToken' in cfg && 'enabled' in cfg)
})

// ── teardown ──

await runtime.stop()
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nindex.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
