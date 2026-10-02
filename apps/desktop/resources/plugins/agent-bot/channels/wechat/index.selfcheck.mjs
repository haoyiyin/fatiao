// wechat/index.selfcheck.mjs — the wiring the MULTI-ACCOUNT adapter contract added.
//
// Asserted here (the runtime + hooks suites cover behaviour; this covers the seams):
//   * an inbound message resolves bot → binding → AGENT per account, derives the
//     sticky session id from the pack's roomKey, and passes the per-run
//     skillPaths computed by the pack core — end-to-end through the runtime
//   * each account binds its OWN agent: account A messages reach agent A's runs,
//     account B messages reach agent B's (no shared resolution)
//   * agentIdForBot / botsList expose both accounts; maxBots is 0 (unlimited)
//   * caps advertise bots:true + multiAccount:true (the pre-multi-account
//     `bots:false` shape FAILS this check)
//   * the channel module loads with ONLY this channel present, and a missing
//     bots.json is tolerated as "no accounts yet" (the v3 migration's job is
//     elsewhere; the adapter reads the new layout only)
//   * persona / 过程消息 have no channel-level keys (they live on the agent)
//
// Pure node, no Electron, no network (fake iLink transport keyed by token).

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

// ── temp dataRoot: two accounts, each with its own agent + binding ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-wechat-index-'))
process.env['FATIAO_DATA_ROOT'] = root
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const channelDir = join(packData, 'channels', 'wechat')
mkdirSync(channelDir, { recursive: true })

const PEER_A = 'peerA@im.wechat'
const PEER_B = 'peerB@im.wechat'
const BOT_A = 'account'
const BOT_B = 'w2'
const TOKEN_A = 'tok-index-a'
const TOKEN_B = 'tok-index-b'

function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}
// channel-level config carries ONLY channel-wide keys (no credentials)
writeJson(join(channelDir, 'config.json'), { enabled: true })
writeJson(join(channelDir, 'bots.json'), {
  version: 1,
  nextNum: 3,
  bots: [
    { id: BOT_A, label: '账号 1', enabled: true, createdAt: Date.now(), accountId: 'bot-a@im.bot', userId: 'owner-a@im.wechat' },
    { id: BOT_B, label: '账号 2', enabled: true, createdAt: Date.now(), accountId: 'bot-b@im.bot' },
  ],
})
writeJson(join(channelDir, 'accounts', BOT_A, 'config.json'), { botToken: TOKEN_A, accountId: 'bot-a@im.bot', baseUrl: 'https://ilinkai.weixin.qq.com', dmPolicy: 'allowlist', allowedUserIds: PEER_A })
writeJson(join(channelDir, 'accounts', BOT_B, 'config.json'), { botToken: TOKEN_B, accountId: 'bot-b@im.bot', baseUrl: 'https://ilinkai.weixin.qq.com', dmPolicy: 'allowlist', allowedUserIds: PEER_B })

const agentA = addAgent(packData, { name: '微信助手A', replyProgress: 'chat', reuseFatiaoSkills: false })
const agentB = addAgent(packData, { name: '微信助手B', replyProgress: 'chat', reuseFatiaoSkills: false })
bind(packData, { agentId: agentA.id, channel: 'wechat', botId: BOT_A })
bind(packData, { agentId: agentB.id, channel: 'wechat', botId: BOT_B })
const ownSkillDir = ensureAgentSkill(packData, agentA.id, { slug: 'agent-skill', description: 'agent-owned skill' }).dir
ensureAgentSkill(packData, agentB.id, { slug: 'b-skill', description: 'B skill' })
const globalSkillDir = join(root, 'agent', 'skills', 'global-skill')
mkdirSync(globalSkillDir, { recursive: true })
writeFileSync(join(globalSkillDir, 'SKILL.md'), '---\nname: global-skill\ndescription: global\n---\n\nbody\n')

const ROOM_A = roomKeyFor(agentA.id, 'wechat', BOT_A, PEER_A)
const DERIVED_A = newSessionId(ROOM_A)
const ROOM_B = roomKeyFor(agentB.id, 'wechat', BOT_B, PEER_B)
const DERIVED_B = newSessionId(ROOM_B)

// ── fake iLink transport, keyed by bearer token ──

function bearer(req) {
  return String((req?.headers || {}).Authorization || '').replace(/^Bearer\s+/i, '')
}
const server = { [TOKEN_A]: { updates: [], lastBuf: 'A0' }, [TOKEN_B]: { updates: [], lastBuf: 'B0' } }
setTransportForTest(async (req) => {
  const path = new URL(req.url).pathname
  const json = (obj) => ({ status: 200, ok: true, headers: {}, body: Buffer.from(JSON.stringify(obj)) })
  if (path.endsWith('/getupdates')) {
    const s = server[bearer(req)] || { updates: [], lastBuf: 'X0' }
    const next = s.updates.length ? s.updates.shift() : { ret: 0, msgs: [], get_updates_buf: s.lastBuf }
    if (next.get_updates_buf !== undefined) s.lastBuf = next.get_updates_buf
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
// Lane F: capture the titler target the index wrapper forwards as the 3rd arg.
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const runtime = wechat.createRuntime(deps)
await runtime.start()

function pushText(token, id, text, peer) {
  server[token].updates.push({
    ret: 0,
    msgs: [{ message_id: id, from_user_id: peer, context_token: `CTX-${id}`, item_list: [{ type: 1, text_item: { text } }] }],
    get_updates_buf: `BUF-${id}`,
  })
}

// ── 1. routing: agent + sessionId + skillPaths, per account ──

await check('inbound on account A resolves agent A + sessionId + skillPaths', async () => {
  pushText(TOKEN_A, 'seed-1', '你好', PEER_A)
  await waitFor(() => hostCalls.agentRun.length === 1, 8000, 'first run')
  const run = hostCalls.agentRun[0]
  assert.equal(run.sessionId, DERIVED_A, `session id derives from roomKey ${ROOM_A}`)
  assert.equal(run.sessionId, newSessionId(roomKeyFor(agentA.id, 'wechat', BOT_A, PEER_A)))
  assert.deepEqual(run.skillPaths, [ownSkillDir], 'reuse off = only agent A own skill dir')
  assert.equal(run.goal, '你好')
  assert.deepEqual(hostCalls.ensureSessionDir[0].permissionMode, { approvals: 'auto' })
  // The index wrapper must forward the 3rd (target) arg unchanged.
  const target = ensureTargets.find((e) => e.sessionId === DERIVED_A).target
  assert.equal(target.botId, BOT_A, 'target carries this account id')
  assert.equal(target.channel, 'wechat', 'target carries the channel id')
  assert.equal(target.agent.id, agentA.id, 'target carries the bound agent')
})

await check('inbound on account B resolves agent B (own session id + own skills)', async () => {
  pushText(TOKEN_B, 'seed-b1', 'B 的消息', PEER_B)
  await waitFor(() => hostCalls.agentRun.length === 2, 8000, 'B run')
  const run = hostCalls.agentRun.find((r) => r.sessionId === DERIVED_B)
  assert.ok(run, 'account B message produced a run for agent B session')
  assert.equal(run.sessionId, newSessionId(roomKeyFor(agentB.id, 'wechat', BOT_B, PEER_B)))
  assert.equal(run.goal, 'B 的消息')
  assert.equal(run.skillPaths.length, 1, 'reuse off = only agent B own skill dir')
  assert.notEqual(run.sessionId, DERIVED_A, 'the two accounts never share a session id')
})

await check('reuseFatiaoSkills adds the global set; disabled skills stay out', async () => {
  updateAgent(packData, agentA.id, { reuseFatiaoSkills: true })
  pushText(TOKEN_A, 'seed-2', '再来', PEER_A)
  await waitFor(() => hostCalls.agentRun.filter((r) => r.sessionId === DERIVED_A).length === 2, 8000, 'second run')
  const run = hostCalls.agentRun.filter((r) => r.sessionId === DERIVED_A)[1]
  assert.deepEqual([...run.skillPaths].sort(), [ownSkillDir, globalSkillDir].sort(), 'reuse on = agent skills + global enabled skills')

  setAgentSkillHidden(packData, agentA.id, 'agent-skill', true)
  pushText(TOKEN_A, 'seed-3', '第三条', PEER_A)
  await waitFor(() => hostCalls.agentRun.filter((r) => r.sessionId === DERIVED_A).length === 3, 8000, 'third run')
  const third = hostCalls.agentRun.filter((r) => r.sessionId === DERIVED_A)[2]
  assert.ok(!third.skillPaths.includes(ownSkillDir), 'a hidden agent skill is not shipped to the run')
  assert.ok(third.skillPaths.includes(globalSkillDir), 'global set still there')
  setAgentSkillHidden(packData, agentA.id, 'agent-skill', false)
})

await check('agentIdForBot resolves each account to its agent; unknown bot ids fail closed', async () => {
  assert.equal(runtime.agentIdForBot(BOT_A), agentA.id)
  assert.equal(runtime.agentIdForBot(BOT_B), agentB.id)
  assert.equal(runtime.agentIdForBot('b1'), null)
  assert.equal(runtime.agentIdForBot(''), null)
  const listed = await runtime.service('botsList')
  assert.equal(listed.max, 0, 'D1: 0 = unlimited accounts')
  assert.equal(listed.bots.length, 2)
  assert.deepEqual(listed.bots.map((b) => b.id).sort(), [BOT_A, BOT_B].sort())
  assert.ok(listed.ranges && listed.ranges.chunkChars, 'ranges shipped to the UI')
})

// ── 2. the pack loads with only this channel present ──

await check('channel loads alone: discovery finds only wechat, caps are multi-account', async () => {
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
  // a completely fresh channel (no bots.json at all) is "no accounts yet", not a crash
  assert.equal(mini.status().botCount, 0)
  assert.deepEqual(mini.status().bots, [])
  assert.equal(mini.status().maxBots, 0)
  await mini.stop()
  assert.equal(mod.id, 'wechat')
  assert.deepEqual(mod.caps, { bots: true, pair: true, brands: false, multiAccount: true })
  assert.ok(String(mod.promptAppendix).includes('微信'))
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

await check('channel config has no persona / replyProgress / credential keys', async () => {
  const here = dirname(fileURLToPath(import.meta.url))
  const src = readFileSync(join(here, 'store.js'), 'utf8')
  assert.ok(!src.includes('persona'), 'store.js must not persist a channel persona')
  assert.ok(!src.includes('replyProgress'), 'store.js must not persist a channel 过程消息 level')
  const cfg = runtime.service('globalGet')
  assert.ok(!('persona' in cfg), 'globalGet has no persona key')
  assert.ok(!('replyProgress' in cfg), 'globalGet has no replyProgress key')
  assert.ok(!('botToken' in cfg), 'globalGet (channel level) never carries a credential')
  assert.ok('hasToken' in cfg && 'enabled' in cfg)
})

// ── 4. pairing surface: identity dedupe lookup + cancel/pairingResult ──

await check('identity dedupe lookup keys on the STABLE userId, accountId secondary', async () => {
  const accounts = await import('./accounts.js')
  assert.equal(typeof accounts.getAccountByIdentity, 'function')
  // userId (stable across re-logins) — the primary key
  assert.equal(accounts.getAccountByIdentity(channelDir, { userId: 'owner-a@im.wechat', accountId: '' })?.id, BOT_A)
  // accountId — secondary match (back-compat / the bot id happens to be equal)
  assert.equal(accounts.getAccountByIdentity(channelDir, { userId: '', accountId: 'bot-b@im.bot' })?.id, BOT_B)
  // an empty identity never matches (a blank draft must not be merged into anything)
  assert.equal(accounts.getAccountByIdentity(channelDir, {}), null)
  assert.equal(accounts.getAccountByIdentity(channelDir, { userId: 'nobody@im.wechat' }), null)
  assert.equal(accounts.getAccountByIdentity(channelDir, { accountId: 'nobody@im.bot' }), null)
  // the legacy accountId-only helper still works (back-compat)
  assert.equal(accounts.getAccountByAccountId(channelDir, 'bot-a@im.bot')?.id, BOT_A)
  assert.equal(accounts.getAccountByAccountId(channelDir, 'nobody@im.bot'), null)
  assert.equal(accounts.getAccountByAccountId(channelDir, ''), null)
})

await check('pairCancel + pairingResult are on the PORT A service table', async () => {
  assert.equal(runtime.service('pairingResult'), null, 'nothing is pairing yet')
  // An unknown method throws the channel-name error; pairCancel validates its arg
  // instead — proof the method exists on this adapter's service table.
  await assert.rejects(() => runtime.service('pairCancel'), /请指定要取消配对的账号/)
})

// ── teardown ──

await runtime.stop()
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nindex.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
