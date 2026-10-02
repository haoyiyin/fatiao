// wechat/runtime.selfcheck.mjs — offline end-to-end for the MULTI-ACCOUNT WeChat
// channel runtime (ported from the standalone pack's backend.selfcheck and the
// pre-multi-account adapter suite).
//
// The harness changed with the adapter shape: the host bridge stub became the
// pack's `deps` object (createChannelDeps + a stub hostCall), the runtime comes
// from createRuntime(deps), and the channel settings live in
// data/channels/wechat/config.json (CHANNEL-WIDE) while each account keeps its
// own credentials in data/channels/wechat/accounts/<botId>/config.json.
//
// Pure node: no Electron, no network. http.js gets a fake in-memory transport
// that behaves like a scripted iLink server KEYED BY BEARER TOKEN, so two
// account pollers can be proven to poll with their OWN token. A temp dataRoot
// holds the channel data dir and is removed at the end.
//
// Asserted invariants (ported + new):
//   - TWO accounts = TWO independent pollers, each polling with its own token
//     (a "shared config / one poller" mutant FAILS the same observation)
//   - a message on account A routes to A's botId/session and replies with A's
//     token; the same peer + same message id on A and B both dispatch and never
//     collide in delivered.json / DedupeWindow (keys are botId-prefixed)
//   - cursors, state.json and transport sessions are per account directory
//   - pairing (botsAdd) creates an enabled:false draft and starts a login for it;
//     two concurrent draft logins keep their own QR (no clobber)
//   - login/confirm writes only changed keys; the QR ships as a compact matrix
//   - disabling / logging out / removing ONE account leaves the other working
//   - the legacy account id `account` keeps working end-to-end
//   - getUpdates cursor advances once the batch is handed off; duplicate
//     deliveries across a crash-restart are absorbed by the account's delivered.json
//   - duplicate delivery is dropped (message id + content fingerprint) per account
//   - DM policy is fail-closed per account (unknown peer / empty allowlist denied)
//   - an allowed peer produces ensureSessionDir + agentRun with the sticky
//     session id, the routed agent and permissionMode {approvals:'auto'}
//   - inbound image lands in the session uploads dir and in attachments
//   - a failed media download still runs the goal with a failure note
//   - -14 pauses ONLY that account's polling for 1h
//   - stop() notifies the server; a paused poll cannot be restarted
//   - send-file resolves the account from the session and enforces the size cap + jail
//   - the outbox drain: per-account credentials, botId keying, single flight,
//     rate limit is not an attempt, read-merge

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { setTransportForTest } from './http.js'
import { aesEcbEncrypt, aesKeyFromApi, aesKeyToApi } from './crypto.js'
import { createRuntime } from './index.js'
import { pairingPatch } from './login.js'
import { createDrainer } from './drain.js'
import { enqueueOutbox, readOutbox, writeOutbox } from './outbox.js'
import { readSession } from './sessionmap.js'
import { qrMatrixText } from '../../qr.js'
import { addAgent } from '../../agents.js'
import { bind, bindingForAgent, bindingForBot } from '../../bindings.js'
import { createStickyStore, readSessionContext, roomKeyFor, newSessionId } from '../../sessionmap-core.js'
import { createChannelDeps } from '../registry.js'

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

// ── temp dataRoot + channel + account fixtures ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-wechat-runtime-'))
process.env['FATIAO_DATA_ROOT'] = root // never read a real user config in this test
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const channelDir = join(packData, 'channels', 'wechat')
const configFile = join(channelDir, 'config.json')
const botsFile = join(channelDir, 'bots.json')
mkdirSync(channelDir, { recursive: true })

const TOKEN_A = 'TOKEN-LEGACY-A'
const TOKEN_B = 'TOKEN-W2-B'
const PEER = 'peerA@im.wechat'
const BOT_A = 'account' // legacy id
const BOT_B = 'w2'

function acctDir(botId) {
  return join(channelDir, 'accounts', botId)
}
function acctCfgFile(botId) {
  return join(acctDir(botId), 'config.json')
}
function acctStateFile(botId) {
  return join(acctDir(botId), 'state.json')
}
function readJson(file, fallback = {}) {
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : fallback
}
function writeJson(file, value) {
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}
function readChannelConfig() {
  return readJson(configFile)
}
function writeChannelConfig(patch) {
  writeJson(configFile, { ...readChannelConfig(), ...patch })
}
function readAccountConfig(botId) {
  return readJson(acctCfgFile(botId))
}
function writeAccountConfig(botId, patch) {
  writeJson(acctCfgFile(botId), { ...readAccountConfig(botId), ...patch })
}
function readAccountState(botId) {
  return readJson(acctStateFile(botId))
}
function writeAccountState(botId, patch) {
  writeJson(acctStateFile(botId), { ...readAccountState(botId), ...patch })
}
function writeBots(bots, nextNum = 3) {
  writeJson(botsFile, { version: 1, nextNum, bots })
}
function readBotsRow(botId) {
  return (readJson(botsFile).bots || []).find((b) => b.id === botId) || null
}
function botRow(id, label, accountId, enabled = true) {
  return { id, label, enabled, createdAt: Date.now(), accountId }
}

writeChannelConfig({ enabled: true })
writeBots([botRow(BOT_A, '账号 1', 'bot-legacy@im.bot'), botRow(BOT_B, '账号 2', 'bot-two@im.bot')])
writeAccountConfig(BOT_A, { botToken: TOKEN_A, accountId: 'bot-legacy@im.bot', baseUrl: 'https://ilinkai.weixin.qq.com', dmPolicy: 'allowlist', allowedUserIds: PEER, userId: 'ownerA@im.wechat' })
writeAccountConfig(BOT_B, { botToken: TOKEN_B, accountId: 'bot-two@im.bot', baseUrl: 'https://ilinkai.weixin.qq.com', dmPolicy: 'allowlist', allowedUserIds: PEER, userId: 'ownerB@im.wechat' })

const agentA = addAgent(packData, { name: '微信助手A', replyProgress: 'chat', reuseFatiaoSkills: false })
const agentB = addAgent(packData, { name: '微信助手B', replyProgress: 'chat', reuseFatiaoSkills: false })
bind(packData, { agentId: agentA.id, channel: 'wechat', botId: BOT_A })
bind(packData, { agentId: agentB.id, channel: 'wechat', botId: BOT_B })
const ROOM_A = roomKeyFor(agentA.id, 'wechat', BOT_A, PEER)
const ROOM_B = roomKeyFor(agentB.id, 'wechat', BOT_B, PEER)
const SESSION_A = newSessionId(ROOM_A)
const SESSION_B = newSessionId(ROOM_B)

const ownSkillDir = join(packData, 'agents', agentA.id, 'skills')

// ── scripted fake iLink server, keyed by bearer token ──

function bearer(req) {
  const h = req?.headers || {}
  const raw = h.Authorization || h.authorization || ''
  return String(raw).replace(/^Bearer\s+/i, '')
}
function jsonRes(obj, status = 200) {
  return { status, ok: status < 400, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(obj)) }
}
function bytesRes(body, headers = {}) {
  return { status: 200, ok: true, headers, body }
}

const server = {
  tokens: [TOKEN_A, TOKEN_B],
  updatesByToken: { [TOKEN_A]: [], [TOKEN_B]: [] },
  lastBufByToken: { [TOKEN_A]: 'A-BUF0', [TOKEN_B]: 'B-BUF0' },
  updateRequests: [], // { token, buf }
  sendOverrides: {}, // token -> {ret, errmsg} | fn
  sends: [], // { token, msg }
  notifyStart: {}, // token -> count
  notifyStop: {},
  qrRequests: 0,
  qrContentByCode: {},
  qrStatusByCode: {},
  uploadUrls: 0,
  cdnUploads: 0,
  cdnBytes: Buffer.from(''),
  cfgRequests: 0,
  typings: [],
}

function bump(map, key) {
  map[key] = (map[key] || 0) + 1
}
function pushBatch(token, batch) {
  server.updatesByToken[token].push(batch)
}
function updatesFor(token, batch) {
  server.updatesByToken[token].push(batch)
}

const transportImpl = async (req) => {
  const path = new URL(req.url).pathname
  if (path.endsWith('/ilink/bot/get_bot_qrcode')) {
    server.qrRequests++
    const code = `QR-${server.qrRequests}`
    const content = `https://liteapp.weixin.qq.com/q/${code}`
    server.qrContentByCode[code] = content
    server.qrStatusByCode[code] = []
    return jsonRes({ ret: 0, qrcode: code, qrcode_img_content: content })
  }
  if (path.endsWith('/ilink/bot/get_qrcode_status')) {
    const code = new URL(req.url).searchParams.get('qrcode') || ''
    const list = server.qrStatusByCode[code] || []
    return jsonRes(list.length ? list.shift() : { status: 'wait' })
  }
  if (path.endsWith('/ilink/bot/msg/notifystart')) {
    bump(server.notifyStart, bearer(req))
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/msg/notifystop')) {
    bump(server.notifyStop, bearer(req))
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/getupdates')) {
    const token = bearer(req)
    if (!server.updatesByToken[token]) {
      server.updatesByToken[token] = []
      server.lastBufByToken[token] = `${token}-BUF0`
    }
    const here = server.updatesByToken[token]
    server.updateRequests.push({ token, buf: JSON.parse(req.body).get_updates_buf })
    const next = here.length ? here.shift() : { ret: 0, msgs: [], get_updates_buf: server.lastBufByToken[token] }
    if (next.get_updates_buf !== undefined) server.lastBufByToken[token] = next.get_updates_buf
    return jsonRes(next)
  }
  if (path.endsWith('/ilink/bot/getuploadurl')) {
    server.uploadUrls++
    return jsonRes({ ret: 0, upload_full_url: 'https://cdn.example.invalid/upload?k=1' })
  }
  if (path.endsWith('/ilink/bot/sendmessage')) {
    const token = bearer(req)
    const override = server.sendOverrides[token]
    if (typeof override === 'function') return jsonRes(await override(req, token))
    if (override) return jsonRes(override)
    server.sends.push({ token, msg: JSON.parse(req.body).msg })
    return jsonRes({ ret: 0 })
  }
  if (path.endsWith('/ilink/bot/getconfig')) {
    server.cfgRequests++
    return jsonRes({ ret: 0, typing_ticket: `TT-${bearer(req)}` })
  }
  if (path.endsWith('/ilink/bot/sendtyping')) {
    server.typings.push({ token: bearer(req), body: JSON.parse(req.body || '{}') })
    return jsonRes({ ret: 0 })
  }
  if (path.includes('/download')) return bytesRes(server.cdnBytes)
  if (path.includes('/upload')) {
    server.cdnUploads++
    return bytesRes(Buffer.from(''), { 'x-encrypted-param': 'ENCPARAM-1' })
  }
  return jsonRes({ ret: 0 })
}
setTransportForTest(transportImpl)

// ── stub host bridge ──

const hostCalls = { ensureSessionDir: [], agentRun: [], agentCancel: [] }
const syncRace = []
let forceRebindTo = null

function syncBuf(botId) {
  const f = join(acctDir(botId), 'sync.json')
  if (!existsSync(f)) return ''
  try {
    return String(JSON.parse(readFileSync(f, 'utf8')).getUpdatesBuf || '')
  } catch {
    return ''
  }
}

async function hostCall(name, args) {
  if (name === 'ensureSessionDir') {
    hostCalls.ensureSessionDir.push(args)
    syncRace.push({ at: 'ensureSessionDir' })
    const forced = forceRebindTo
    forceRebindTo = null
    const sid = forced || args.sessionId
    const abs = join(root, 'sessions', sid)
    mkdirSync(abs, { recursive: true })
    return { sessionId: sid, relativeDir: `sessions/${sid}`, absolutePath: abs, recreated: false }
  }
  if (name === 'agentCancel') {
    hostCalls.agentCancel.push(args)
    return { ok: true }
  }
  if (name === 'agentRun') {
    syncRace.push({ at: 'agentRun' })
    hostCalls.agentRun.push(args)
    return { ok: true }
  }
  if (name === 'setPluginConfig') {
    throw new Error('setPluginConfig must not be called: channel config is channel-owned')
  }
  throw new Error(`unexpected host.call('${name}')`)
}

const deps = createChannelDeps({
  dataRoot: root,
  packDir,
  hostCall,
  hostRequire: async (id) => {
    throw new Error(`unexpected require('${id}')`)
  },
  log: () => {},
  warn: () => {},
})
// Lane F: the inbound pipeline hands the titler target as the 3rd arg. Capture
// it at the deps seam so the assertion sees exactly what the channel passed.
const ensureTargets = []
const nativeEnsure = deps.ensureSession
deps.ensureSession = (sessionId, firstMessage, target) => {
  ensureTargets.push({ sessionId, firstMessage, target })
  return nativeEnsure(sessionId, firstMessage, target)
}

const runtime = createRuntime(deps)

const status = () => runtime.status()
const rowOf = (botId) => status().bots.find((b) => b.id === botId) || null
const runsFor = (sessionId) => hostCalls.agentRun.filter((r) => r.sessionId === sessionId).length
const sendsFor = (token) => server.sends.filter((s) => s.token === token)

function textMsg(id, text, peer = PEER) {
  return { message_id: id, from_user_id: peer, context_token: `CTX-${id}`, item_list: [{ type: 1, text_item: { text } }] }
}

// ── 1. two accounts, two independent pollers ──

await runtime.start()

await check('two accounts = two pollers, each polling with its OWN token', async () => {
  await waitFor(() => new Set(server.updateRequests.map((r) => r.token)).size >= 2, 8000, 'both pollers')
  const tokens = new Set(server.updateRequests.map((r) => r.token))
  assert.ok(tokens.has(TOKEN_A) && tokens.has(TOKEN_B), `both tokens polled (got ${[...tokens].join(',')})`)
  assert.equal(rowOf(BOT_A).running, true)
  assert.equal(rowOf(BOT_B).running, true)
  assert.equal(status().botCount, 2)
  assert.equal(status().maxBots, 0, 'D1: 0 = unlimited')
  assert.equal(rowOf(BOT_A).hasToken, true)
  assert.equal(rowOf(BOT_B).accountId, 'bot-two@im.bot')
  assert.equal(rowOf(BOT_A).agentId, agentA.id, 'row resolves its bound agent')
  assert.equal(rowOf(BOT_B).agentId, agentB.id)
})

// negative control: the *check* itself must reject a shared-config / one-poller
// observation. This is a real mutant: the same predicate the live assertions use
// is fed a single-poller, shared-credential capture.
function isolationProblems(obs) {
  const problems = []
  if (new Set(obs.pollTokens).size < obs.accountCount) problems.push('not every account polled with its own token')
  for (const key of obs.deliveredKeys) {
    if (!/^(account|w\d+):/.test(key)) problems.push(`delivered key lacks a botId prefix: ${key}`)
  }
  for (const [botId, token] of Object.entries(obs.sendTokenByAccount)) {
    if (token !== obs.expectedToken[botId]) problems.push(`account ${botId} sent with the wrong token: ${token}`)
  }
  return problems
}

await check('negative control: a shared-config/one-poller observation FAILS the isolation check', () => {
  const mutant = {
    accountCount: 2,
    pollTokens: [TOKEN_A], // one poller
    deliveredKeys: [`${PEER}:1001`], // no botId
    sendTokenByAccount: { [BOT_A]: TOKEN_A, [BOT_B]: TOKEN_A }, // B sent with A's token
    expectedToken: { [BOT_A]: TOKEN_A, [BOT_B]: TOKEN_B },
  }
  assert.ok(isolationProblems(mutant).length >= 3, 'the mutant must be rejected on all three counts')
})

// ── 2. routing: per-account botId + session + cursor + delivered key ──

await check('inbound routes to the owning account; cursors/delivered/sessions are per account', async () => {
  const buf0A = syncBuf(BOT_A)
  const buf0B = syncBuf(BOT_B)
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('1001', '你好A')], get_updates_buf: 'A-BUF1' })
  updatesFor(TOKEN_B, { ret: 0, msgs: [textMsg('2001', '你好B')], get_updates_buf: 'B-BUF1' })
  await waitFor(() => runsFor(SESSION_A) === 1 && runsFor(SESSION_B) === 1, 8000, 'both dispatches')

  assert.notEqual(buf0A, 'A-BUF1')
  assert.equal(syncBuf(BOT_A), 'A-BUF1')
  assert.equal(syncBuf(BOT_B), 'B-BUF1')

  assert.equal(hostCalls.agentRun.find((r) => r.sessionId === SESSION_A).goal, '你好A')
  assert.equal(hostCalls.agentRun.find((r) => r.sessionId === SESSION_B).goal, '你好B')

  const ctxA = readSessionContext(packData, SESSION_A)
  const ctxB = readSessionContext(packData, SESSION_B)
  assert.equal(ctxA.botId, BOT_A)
  assert.equal(ctxA.agentId, agentA.id)
  assert.equal(ctxB.botId, BOT_B)
  assert.equal(ctxB.agentId, agentB.id)

  // The titler target names the owning account, the channel and the bound agent.
  const targetA = ensureTargets.find((e) => e.sessionId === SESSION_A).target
  assert.equal(targetA.botId, BOT_A, 'target bot id = account A')
  assert.equal(targetA.channel, 'wechat', 'target channel id')
  assert.equal(targetA.agent.id, agentA.id, 'target agent = account A owner')
  const targetB = ensureTargets.find((e) => e.sessionId === SESSION_B).target
  assert.equal(targetB.botId, BOT_B, 'target bot id = account B')
  assert.equal(targetB.agent.id, agentB.id, 'target agent = account B owner')

  // delivered keys are botId-prefixed and live in the account's own dir.
  const deliveredA = readJson(join(acctDir(BOT_A), 'delivered.json'), { ids: [] })
  const deliveredB = readJson(join(acctDir(BOT_B), 'delivered.json'), { ids: [] })
  assert.ok(deliveredA.ids.includes(`${BOT_A}:${PEER}:1001`), `A delivered key: ${JSON.stringify(deliveredA.ids)}`)
  assert.ok(deliveredB.ids.includes(`${BOT_B}:${PEER}:2001`))
  assert.ok(!deliveredA.ids.includes(`${PEER}:1001`), 'no un-prefixed key (the old shared shape)')

  // transport sessions live in the account dir
  assert.equal(readSession(acctDir(BOT_A), SESSION_A).peerId, PEER)
  assert.equal(readSession(acctDir(BOT_B), SESSION_B).peerId, PEER)
  assert.equal(existsSync(join(channelDir, 'sessions')), false, 'no channel-level sessions dir')

  // live assertions feed the same predicate the negative control uses
  const obs = {
    accountCount: 2,
    pollTokens: server.updateRequests.map((r) => r.token),
    deliveredKeys: [...deliveredA.ids, ...deliveredB.ids],
    sendTokenByAccount: {},
    expectedToken: { [BOT_A]: TOKEN_A, [BOT_B]: TOKEN_B },
  }
  assert.deepEqual(isolationProblems(obs), [], 'the live observation is isolated')
})

await check('the same peer + same id on two accounts are BOTH dispatched (no cross-account collision)', async () => {
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('same-1', 'same')], get_updates_buf: 'A-BUF2' })
  updatesFor(TOKEN_B, { ret: 0, msgs: [textMsg('same-1', 'same')], get_updates_buf: 'B-BUF2' })
  await waitFor(() => runsFor(SESSION_A) === 2 && runsFor(SESSION_B) === 2, 8000, 'both same-id dispatches')
  const deliveredA = readJson(join(acctDir(BOT_A), 'delivered.json'), { ids: [] })
  const deliveredB = readJson(join(acctDir(BOT_B), 'delivered.json'), { ids: [] })
  assert.ok(deliveredA.ids.includes(`${BOT_A}:${PEER}:same-1`))
  assert.ok(deliveredB.ids.includes(`${BOT_B}:${PEER}:same-1`))
})

await check('duplicate message on ONE account is dropped (id + content fingerprint)', async () => {
  const runsA = runsFor(SESSION_A)
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('1001', '你好A')], get_updates_buf: 'A-BUF3' })
  await waitFor(() => syncBuf(BOT_A) === 'A-BUF3', 8000, 'duplicate batch')
  assert.equal(runsFor(SESSION_A), runsA, 'no second run for the duplicate')
})

// ── 3. replies carry the sending account's token (no credential bleed) ──

function hookCtxFor(sessionId, botId, agent, text, opts = {}) {
  return {
    api: { sessionId, cwd: root, seat: opts.seat || 'inproc' },
    session: { sessionId, channel: 'wechat', botId, peerKey: PEER, chatId: PEER, chatType: 'direct' },
    agent: { id: agent.id, replyProgress: opts.progress || 'chat' },
    event: { message: { role: 'assistant', content: [{ type: 'text', text }] } },
    progress: opts.progress || 'chat',
  }
}

await check('hook reply for account A goes out with A token; B with B token', async () => {
  await runtime.hooks.messageEnd(hookCtxFor(SESSION_A, BOT_A, agentA, '回复A'))
  await runtime.hooks.agentSettled(hookCtxFor(SESSION_A, BOT_A, agentA, '回复A'))
  await runtime.hooks.messageEnd(hookCtxFor(SESSION_B, BOT_B, agentB, '回复B'))
  await runtime.hooks.agentSettled(hookCtxFor(SESSION_B, BOT_B, agentB, '回复B'))

  const a = sendsFor(TOKEN_A).map((s) => s.msg).find((m) => m.item_list?.[0]?.text_item?.text === '回复A')
  const b = sendsFor(TOKEN_B).map((s) => s.msg).find((m) => m.item_list?.[0]?.text_item?.text === '回复B')
  assert.ok(a, 'A reply sent with A token')
  assert.ok(b, 'B reply sent with B token')
  assert.equal(a.to_user_id, PEER)
  assert.equal(b.to_user_id, PEER)
  assert.equal(sendsFor(TOKEN_A).some((s) => s.msg.item_list?.[0]?.text_item?.text === '回复B'), false, 'B text never went out with A token')
  assert.equal(sendsFor(TOKEN_B).some((s) => s.msg.item_list?.[0]?.text_item?.text === '回复A'), false, 'A text never went out with B token')
})

await check('replies use the account session transport record (per-account context token)', async () => {
  // A and B must each read THEIR OWN sessions/<sid>.json context token.
  const a = sendsFor(TOKEN_A).map((s) => s.msg).find((m) => m.item_list?.[0]?.text_item?.text === '回复A')
  assert.equal(a.context_token, 'CTX-same-1', 'context token from A transport record')
})

// ── 4. channel-wide settings + fail-closed per-account policy ──

await check('globalSet merges channel-wide keys and never touches a sign-in', async () => {
  await runtime.service('globalSet', { enabled: false })
  assert.equal(status().enabled, false)
  assert.equal(status().running, false, 'turning the channel off stops every loop')
  assert.equal(rowOf(BOT_A).connected, true, 'sign-ins are kept while the channel is off')
  assert.equal(readAccountConfig(BOT_A).botToken, TOKEN_A, 'token survives the off switch')
  await runtime.service('globalSet', { enabled: true })
  await waitFor(() => status().running === true, 8000, 'loops restarted')
  const st = await runtime.service('globalSet', { chunkChars: 999 })
  assert.equal(st.config.chunkChars, 999, 'declared channel-wide numeric key persisted')
  assert.equal(readAccountConfig(BOT_A).botToken, TOKEN_A, 'the token survives a settings save')
  assert.equal(st.config.hasToken, true, 'hasToken tells the UI a sign-in exists')
})

await check('allowlist denies unknown peer per account; empty allowlist denies everyone on that account only', async () => {
  const ensures = hostCalls.ensureSessionDir.length
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('3001', 'hi', 'stranger@im.wechat')], get_updates_buf: 'A-BUF4' })
  await waitFor(() => syncBuf(BOT_A) === 'A-BUF4', 8000, 'stranger batch')
  assert.equal(hostCalls.ensureSessionDir.length, ensures, 'unknown peer denied')
  assert.ok(rowOf(BOT_A).denied && rowOf(BOT_A).denied.id === 'stranger@im.wechat', 'the denied sender is offered to the UI')

  writeAccountConfig(BOT_A, { allowedUserIds: '' })
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('3002', 'still there?')], get_updates_buf: 'A-BUF5' })
  await waitFor(() => syncBuf(BOT_A) === 'A-BUF5', 8000, 'empty-allowlist batch')
  assert.equal(hostCalls.ensureSessionDir.length, ensures, 'empty allowlist denies fail-closed')
  writeAccountConfig(BOT_A, { allowedUserIds: PEER })

  const runsB = runsFor(SESSION_B)
  updatesFor(TOKEN_B, { ret: 0, msgs: [textMsg('4001', 'B unaffected')], get_updates_buf: 'B-BUF4' })
  await waitFor(() => runsFor(SESSION_B) === runsB + 1, 8000, 'B still delivers')
})

// ── 5. media landing per account ──

await check('inbound image becomes an attachment in the session uploads dir', async () => {
  const keyHex = '00112233445566778899aabbccddeeff'
  const plain = Buffer.from('FAKE-IMAGE-BYTES')
  server.cdnBytes = aesEcbEncrypt(plain, Buffer.from(keyHex, 'hex'))
  const before = runsFor(SESSION_A)
  updatesFor(TOKEN_A, {
    ret: 0,
    msgs: [
      {
        message_id: '5001',
        from_user_id: PEER,
        context_token: 'CTX-IMG',
        item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'P', aes_key: aesKeyToApi(keyHex) }, file_name: 'pic.jpg' } }],
      },
    ],
    get_updates_buf: 'A-BUF6',
  })
  await waitFor(() => runsFor(SESSION_A) === before + 1 && syncBuf(BOT_A) === 'A-BUF6', 8000, 'image batch')
  const run = hostCalls.agentRun.filter((r) => r.sessionId === SESSION_A).at(-1)
  assert.deepEqual(run.attachments, [{ name: 'pic.jpg', relPath: 'uploads/pic.jpg', size: plain.length }])
  assert.equal(run.goal, '', 'media-only messages carry no invented goal text')
  assert.deepEqual(readFileSync(join(root, 'sessions', SESSION_A, 'uploads', 'pic.jpg')), plain)
  assert.equal(readSession(acctDir(BOT_A), SESSION_A).lastContextToken, 'CTX-IMG', 'context token refreshed')
})

await check('failed media download still runs the goal with a failure note', async () => {
  const before = runsFor(SESSION_A)
  updatesFor(TOKEN_A, {
    ret: 0,
    msgs: [
      {
        message_id: '5002',
        from_user_id: PEER,
        item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'P', aes_key: 'not-a-valid-key' }, file_name: 'broken.jpg' } }],
      },
    ],
    get_updates_buf: 'A-BUF7',
  })
  await waitFor(() => runsFor(SESSION_A) === before + 1 && syncBuf(BOT_A) === 'A-BUF7', 8000, 'broken media batch')
  const run = hostCalls.agentRun.filter((r) => r.sessionId === SESSION_A).at(-1)
  assert.ok(run.goal.includes('附件下载失败：broken.jpg'), `goal carries failure note (got ${JSON.stringify(run.goal)})`)
  assert.equal(run.attachments, undefined)
})

// ── 6. a per-account -14 pause does not touch the other account ──

await check('-14 pauses ONLY that account and stops only its poll loop', async () => {
  updatesFor(TOKEN_A, { ret: -14, errmsg: 'token expired' })
  await waitFor(() => rowOf(BOT_A).state === 'paused', 8000, 'A paused')
  assert.ok(readAccountState(BOT_A).pausedUntil > Date.now() + 55 * 60 * 1000, 'A pausedUntil is ~1h out')
  assert.equal(rowOf(BOT_A).running, false, 'A poll loop stopped')
  assert.equal(rowOf(BOT_B).running, true, 'B keeps polling (no shared pause)')
  assert.equal(rowOf(BOT_B).state, 'connected')
  const aCalls = server.updateRequests.filter((r) => r.token === TOKEN_A).length
  await sleep(600)
  assert.equal(server.updateRequests.filter((r) => r.token === TOKEN_A).length, aCalls, 'no getupdates for A after -14')
  assert.ok(server.updateRequests.filter((r) => r.token === TOKEN_B).length > 0, 'B still polling')
})

// recover A (the -14 pause was per-account; clear it so later sections start clean)
writeAccountState(BOT_A, { pausedUntil: 0, lastError: '', lastErrorAt: 0 })
await runtime.service('sync')
await waitFor(() => rowOf(BOT_A).running === true, 8000, 'A resumed after a manual un-pause')

// ── 7. concurrent draft logins do not clobber each other ──

let draftA = ''
let draftB = ''
await check('botsAdd creates enabled:false drafts and two concurrent logins keep their own QR', async () => {
  const r1 = await runtime.service('botsAdd', { label: '第三个' })
  const r2 = await runtime.service('botsAdd', { label: '第四个' })
  draftA = r1.id
  draftB = r2.id
  assert.notEqual(draftA, draftB)
  assert.match(draftA, /^w\d+$/)
  assert.match(draftB, /^w\d+$/)
  assert.equal(r1.bot.enabled, false, 'draft starts disabled')
  assert.ok(r1.qr && r1.qr.size > 0 && r1.qr.rows.length === r1.qr.size, 'QR ships as a compact matrix')
  assert.ok(JSON.stringify(r1).length < 40_000, 'login payload stays small')
  assert.ok(!/data:/.test(JSON.stringify(r1)), 'no data: URL in the login payload')
  assert.equal(r1.expiresInMs, 300000)

  const qrA = readAccountState(draftA).qr
  const qrB = readAccountState(draftB).qr
  assert.ok(qrA && qrB, 'each draft persists its own QR state')
  assert.notEqual(qrA.qrcode, qrB.qrcode, 'the two logins hold DIFFERENT qrcodes (no clobber)')
  assert.deepEqual(qrA.qr, qrMatrixText(server.qrContentByCode[qrA.qrcode]))
})

await check('confirming one draft login does not clobber the other draft qr', async () => {
  const qrA = readAccountState(draftA).qr
  const qrBBefore = readAccountState(draftB).qr
  server.qrStatusByCode[qrA.qrcode].push({ status: 'wait' }, { status: 'scaned' }, {
    status: 'confirmed',
    ilink_bot_id: `bot-${draftA}@im.bot`,
    bot_token: `TOKEN-${draftA}`,
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'ownerDraftA@im.wechat',
  })
  await waitFor(() => readAccountConfig(draftA).botToken === `TOKEN-${draftA}`, 10000, 'draft A paired')
  assert.equal(readAccountConfig(draftA).accountId, `bot-${draftA}@im.bot`)
  assert.equal(readAccountConfig(draftA).allowedUserIds, 'ownerDraftA@im.wechat', 'owner whitelisted on first pairing')
  assert.equal(readAccountConfig(draftA).dmPolicy, 'allowlist')
  assert.equal(readAccountState(draftA).qr.status, 'confirmed')
  const row = (await runtime.service('botsList')).bots.find((b) => b.id === draftA)
  assert.equal(row.enabled, true, 'pairing flips the record ON')
  assert.equal(row.hasToken, true)
  // the OTHER draft's QR is untouched
  assert.deepEqual(readAccountState(draftB).qr, qrBBefore, 'draft B qr is not clobbered')
  await waitFor(() => rowOf(draftA).running === true || rowOf(draftA).state === 'connected', 8000, 'draft A polling')
  // pure pairingPatch decision table is unchanged
  const firstPair = pairingPatch(
    { enabled: false, botToken: '', accountId: '', baseUrl: 'https://ilinkai.weixin.qq.com', allowedUserIds: '' },
    { token: 'T2', accountId: 'bot-2@im.bot', baseUrl: '', userId: 'me@im.wechat' },
  )
  assert.deepEqual(firstPair, { botToken: 'T2', accountId: 'bot-2@im.bot', enabled: true, allowedUserIds: 'me@im.wechat', dmPolicy: 'allowlist' })
  // channel-level config never gained a token key
  assert.equal('botToken' in readChannelConfig(), false, 'credentials never live in the channel config')
})

// ── 8. disable / logout / remove one account never touches the other ──

await check('disabling one account leaves the other polling', async () => {
  await runtime.service('botsSetEnabled', { botId: BOT_B, enabled: false })
  await waitFor(() => rowOf(BOT_B).running === false, 8000, 'B stopped')
  assert.equal(rowOf(BOT_B).state, 'disabled')
  assert.equal(rowOf(BOT_A).running, true, 'A keeps polling while B is disabled')
  const runsB = runsFor(SESSION_B)
  updatesFor(TOKEN_B, { ret: 0, msgs: [textMsg('6001', 'should not run')], get_updates_buf: 'B-BUF9' })
  await sleep(400)
  assert.equal(runsFor(SESSION_B), runsB, 'a disabled account does not consume its queue')
  await runtime.service('botsSetEnabled', { botId: BOT_B, enabled: true })
  writeAccountState(BOT_A, { pausedUntil: 0, lastError: '', lastErrorAt: 0 })
  await runtime.service('sync')
  await waitFor(() => rowOf(BOT_B).running === true && rowOf(BOT_A).running === true, 8000, 'both running again')
})

await check('logout(botId) clears ONLY that account sign-in + its session contexts', async () => {
  const deliveredABefore = readJson(join(acctDir(BOT_A), 'delivered.json'), { ids: [] })
  await runtime.service('logout', { botId: BOT_B })
  assert.equal(readAccountConfig(BOT_B).botToken, '')
  assert.equal(readAccountConfig(BOT_B).accountId, '')
  assert.equal(readAccountConfig(BOT_B).allowedUserIds, '', 'the paired owner id is dropped with the sign-in')
  assert.equal(rowOf(BOT_B).connected, false)
  // A is untouched
  assert.equal(readAccountConfig(BOT_A).botToken, TOKEN_A, 'A credentials untouched')
  assert.equal(readAccountConfig(BOT_A).allowedUserIds, PEER, 'A allowlist untouched')
  assert.equal(existsSync(join(acctDir(BOT_A), 'delivered.json')), true, "A's delivered store survives")
  assert.deepEqual(readJson(join(acctDir(BOT_A), 'delivered.json'), { ids: [] }), deliveredABefore)
  assert.ok(readSessionContext(packData, SESSION_A), "A's session context survives")
  assert.equal(rowOf(BOT_A).running, true, 'A keeps polling')
})

await check('removing one account leaves the other account + its data working', async () => {
  const aPeerCount = rowOf(BOT_A).peerCount
  await runtime.service('botsRemove', { botId: BOT_B })
  const rows = (await runtime.service('botsList')).bots
  assert.equal(rows.some((b) => b.id === BOT_B), false, 'B record removed')
  assert.equal(rows.some((b) => b.id === BOT_A), true, 'A record remains')
  assert.equal(existsSync(join(channelDir, 'accounts', BOT_B)), false, "B's private dir removed")
  assert.equal(existsSync(acctCfgFile(BOT_A)), true, "A's private dir remains")
  assert.equal(readAccountConfig(BOT_A).botToken, TOKEN_A)
  assert.equal(rowOf(BOT_A).peerCount, aPeerCount, "A's conversations survive")
  const runsB = runsFor(SESSION_B)
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('7001', 'A still alive')], get_updates_buf: 'A-BUF8' })
  await waitFor(() => syncBuf(BOT_A) === 'A-BUF8', 8000, 'A dispatch after removal')
  assert.equal(runsB, runsFor(SESSION_B), 'no B run after B was removed')
  void runsB
})

// ── 9. legacy id still works, end to end ──

await check("the legacy id 'account' keeps polling, routing and replying", async () => {
  assert.equal(BOT_A, 'account')
  assert.equal(rowOf(BOT_A).id, 'account')
  assert.equal(rowOf(BOT_A).agentId, agentA.id)
  const before = runsFor(SESSION_A)
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('8001', 'legacy ok')], get_updates_buf: 'A-BUF10' })
  await waitFor(() => runsFor(SESSION_A) === before + 1, 8000, 'legacy dispatch')
  const ctx = readSessionContext(packData, SESSION_A)
  assert.equal(ctx.botId, 'account', 'legacy botId preserved in the session context')
  await runtime.hooks.messageEnd(hookCtxFor(SESSION_A, BOT_A, agentA, 'legacy reply'))
  await runtime.hooks.agentSettled(hookCtxFor(SESSION_A, BOT_A, agentA, 'legacy reply'))
  assert.ok(sendsFor(TOKEN_A).some((s) => s.msg.item_list?.[0]?.text_item?.text === 'legacy reply'), 'legacy account replies with its own token')
})

// ── 10. send-file resolves the account from the session ──

await check('send-file uploads/sends with the session account token; size cap + jail enforced', async () => {
  const file = join(root, 'report.bin')
  writeFileSync(file, Buffer.alloc(2048, 7))
  const before = server.sends.length
  const res = await runtime.tools['send-file']({ path: file, caption: 'cap' }, { sessionId: SESSION_A })
  assert.equal(res.status, 'ok')
  const sent = server.sends.slice(before)
  assert.equal(sent.length, 2, 'media first, caption second')
  assert.equal(sent[0].token, TOKEN_A, 'sent with the session account token')
  assert.equal(sent[0].msg.to_user_id, PEER)
  assert.equal(sent[0].msg.item_list[0].file_item.file_name, 'report.bin')
  assert.equal(sent[0].msg.item_list[0].file_item.len, '2048')
  assert.equal(sent[1].msg.item_list[0].text_item.text, 'cap')

  await assert.rejects(() => runtime.tools['send-file']({ path: 'relative.txt' }, { sessionId: SESSION_A }), /绝对路径/)
  await assert.rejects(() => runtime.tools['send-file']({ path: file }, {}), /无法确定发送对象/)

  const secret = acctCfgFile(BOT_A)
  await assert.rejects(() => runtime.tools['send-file']({ path: secret }, { sessionId: SESSION_A }), /拒绝发送/)

  writeChannelConfig({ maxFileMB: 1 })
  const big = join(root, 'big.bin')
  writeFileSync(big, Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(() => runtime.tools['send-file']({ path: big }, { sessionId: SESSION_A }), /上限/)
  writeChannelConfig({ maxFileMB: 25 })
})

// ── 11. slash commands + typing ──

await check('/help is answered in-pack (no agent run) and typing starts on THIS account', async () => {
  const before = runsFor(SESSION_A)
  const beforeSends = server.sends.length
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('9001', '/help')], get_updates_buf: 'A-BUF11' })
  await waitFor(() => server.sends.length > beforeSends, 8000, 'command reply')
  const reply = server.sends.slice(beforeSends).map((s) => JSON.stringify(s.msg)).join(' ')
  assert.ok(reply.includes('/new') && reply.includes('/stop'), 'help lists commands')
  assert.equal(runsFor(SESSION_A), before, 'commands never reach the agent')
  await waitFor(() => server.typings.some((t) => t.token === TOKEN_A && Number(t.body.status) === 1), 8000, 'typing started')
  assert.ok(server.cfgRequests >= 1, 'typing ticket fetched via getconfig')
})

// ── 12. id-less inbound + legit repeats ──

await check('an inbound message WITHOUT an id is dispatched; same text with new ids twice', async () => {
  const before = runsFor(SESSION_A)
  updatesFor(TOKEN_A, {
    ret: 0,
    msgs: [{ from_user_id: PEER, context_token: 'CTX-A', item_list: [{ type: 1, text_item: { text: '没有 id 的消息' } }] }],
    get_updates_buf: 'A-BUF12',
  })
  await waitFor(() => runsFor(SESSION_A) === before + 1, 8000, 'id-less dispatch')

  updatesFor(TOKEN_A, {
    ret: 0,
    msgs: [textMsg('9101', '好的'), textMsg('9102', '好的')],
    get_updates_buf: 'A-BUF13',
  })
  await waitFor(() => runsFor(SESSION_A) >= before + 3, 8000, 'both repeats')
  assert.equal(runsFor(SESSION_A), before + 3, 'content fingerprint must not drop an id-carrying repeat')
})

await check('a file-only FIRST message is titled by the wall-clock stamp', async () => {
  const peer = 'peerFile@im.wechat'
  writeAccountConfig(BOT_A, { allowedUserIds: `${PEER},${peer}` })
  const before = hostCalls.ensureSessionDir.length
  server.cdnBytes = Buffer.from('fake-image-bytes')
  updatesFor(TOKEN_A, {
    ret: 0,
    msgs: [
      {
        message_id: '9301',
        from_user_id: peer,
        context_token: 'CTX-F',
        item_list: [{ type: 2, image_item: { media: { full_url: 'https://cdn.example/f.png', aeskey: 'aa'.repeat(16), mid_size: 16 } } }],
      },
    ],
    get_updates_buf: 'A-BUF14',
  })
  await waitFor(() => hostCalls.ensureSessionDir.length > before, 8000, 'file-only dispatch')
  const titled = hostCalls.ensureSessionDir.at(-1)
  assert.match(titled.firstMessage, /^\d{14}$/, `YYYYMMDDHHmmss title, got ${JSON.stringify(titled.firstMessage)}`)
})

await check('a rebound (tombstoned) session id is remembered and reused', async () => {
  const rebound = 'plugin_sess_bot_rebound_fixed'
  forceRebindTo = rebound
  const before = runsFor(rebound)
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('9201', '第一条')], get_updates_buf: 'A-BUF15' })
  await waitFor(() => runsFor(rebound) > before, 8000, 'first rebound dispatch')
  const sticky = createStickyStore({ sessionIdsFile: join(channelDir, 'session-ids.json'), roomsFile: join(channelDir, 'rooms.json') })
  assert.equal(sticky.sessionId(ROOM_A), rebound, 'rebound id remembered per roomKey')
  updatesFor(TOKEN_A, { ret: 0, msgs: [textMsg('9202', '第二条')], get_updates_buf: 'A-BUF16' })
  await waitFor(() => runsFor(rebound) === before + 2, 8000, 'second rebound dispatch')
  assert.equal(hostCalls.ensureSessionDir.at(-1).sessionId, rebound, 'no re-derive')
})

// ── 13. outbox drain: per-account credentials, botId keying ──

function drainerDeps() {
  return {
    dataDir: () => channelDir,
    readConfig: (botId) => {
      const ch = readChannelConfig()
      const acc = readAccountConfig(botId)
      const rec = readJson(botsFile).bots.find((b) => b.id === botId) || {}
      return {
        ...ch,
        ...acc,
        enabled: ch.enabled === true && rec.enabled === true,
        botAgent: ch.botAgent,
        chunkChars: ch.chunkChars,
        chunkDelayMs: ch.chunkDelayMs,
        maxFileMB: ch.maxFileMB,
      }
    },
    readState: (botId) => readAccountState(botId),
    writeState: (botId, patch) => writeAccountState(botId, patch),
    hasAccount: (botId) => Boolean(readJson(botsFile).bots.find((b) => b.id === botId)),
    log: () => {},
    warn: () => {},
  }
}

// The second live account is the paired draft (BOT_B was removed on purpose
// above, proving removal leaves survivors usable).
const SECOND_ACCT = () => draftA
const SECOND_TOKEN = () => `TOKEN-${draftA}`

await check('outbox: each entry is sent with ITS account token; legacy entry maps to account; single flight; read-merge', async () => {
  const SECOND = SECOND_ACCT()
  const TOKEN_SECOND = SECOND_TOKEN()
  assert.equal(readAccountConfig(SECOND).botToken, TOKEN_SECOND, 'the second account is paired')
  writeOutbox(channelDir, [])
  const drainer = createDrainer(drainerDeps())
  writeAccountState(BOT_A, { rateLimitedUntil: 0 })
  writeAccountState(SECOND, { rateLimitedUntil: 0 })
  enqueueOutbox(channelDir, { botId: BOT_A, kind: 'text', peer: PEER, text: 'from-A' })
  enqueueOutbox(channelDir, { botId: SECOND, kind: 'text', peer: PEER, text: 'from-2' })
  // A legacy entry (queued before the migration) carries no botId.
  enqueueOutbox(channelDir, { peer: PEER, text: 'legacy' })
  // enqueueOutbox refuses the legacy entry (no botId) — write it directly.
  const raw = readOutbox(channelDir)
  writeOutbox(channelDir, [...raw, { kind: 'text', peer: PEER, text: 'legacy', ts: Date.now(), attempts: 0 }])
  await drainer.drain()
  const a = sendsFor(TOKEN_A).map((s) => s.msg.item_list?.[0]?.text_item?.text)
  const b = sendsFor(TOKEN_SECOND).map((s) => s.msg.item_list?.[0]?.text_item?.text)
  assert.ok(a.includes('from-A') && a.includes('legacy'), `A-token sends: ${JSON.stringify(a)}`)
  assert.ok(b.includes('from-2'), `second-account sends: ${JSON.stringify(b)}`)
  assert.equal(b.includes('from-A'), false, 'A entry never sent with the other token')
  assert.equal(a.includes('from-2'), false, 'second entry never sent with A token')
  assert.equal(readOutbox(channelDir).length, 0, 'queue drained')

  // rate limit on the second account alone parks only it and burns no attempt
  writeOutbox(channelDir, [])
  server.sendOverrides[TOKEN_SECOND] = { ret: -2, errmsg: 'prepare failed' }
  enqueueOutbox(channelDir, { botId: BOT_A, kind: 'text', peer: PEER, text: 'A-while-limited' })
  enqueueOutbox(channelDir, { botId: SECOND, kind: 'text', peer: PEER, text: '2-limited' })
  const beforeA = sendsFor(TOKEN_A).length
  await drainer.drain()
  delete server.sendOverrides[TOKEN_SECOND]
  assert.equal(sendsFor(TOKEN_A).length, beforeA + 1, 'the A entry still went out while the other was limited')
  const left = readOutbox(channelDir)
  assert.ok(left.some((e) => e.botId === SECOND && e.text === '2-limited'), 'the rate-limited entry stays queued')
  assert.equal(left.find((e) => e.text === '2-limited').attempts, 0, 'a rate limit must not count as an attempt')
  assert.ok(readAccountState(SECOND).rateLimitedUntil > Date.now(), 'the cooldown is written to the limited account only')
  assert.equal(Number(readAccountState(BOT_A).rateLimitedUntil) || 0, 0, 'A has no cooldown')

  // concurrent drains deliver exactly once + a second instance shares the lock
  writeOutbox(channelDir, [])
  writeAccountState(SECOND, { rateLimitedUntil: 0 })
  enqueueOutbox(channelDir, { botId: BOT_A, kind: 'text', peer: PEER, text: '去重我' })
  const before2 = server.sends.length
  await Promise.all([drainer.drain(), drainer.drain(), drainer.drain()])
  const texts = server.sends.slice(before2).filter((s) => JSON.stringify(s.msg).includes('去重我'))
  assert.equal(texts.length, 1, 'delivered exactly once')

  const drainer2 = createDrainer(drainerDeps())
  enqueueOutbox(channelDir, { botId: BOT_A, kind: 'text', peer: PEER, text: '跨实例一次' })
  const before3 = server.sends.length
  await Promise.all([drainer.drain(), drainer2.drain()])
  assert.equal(server.sends.slice(before3).filter((s) => JSON.stringify(s.msg).includes('跨实例一次')).length, 1)
  enqueueOutbox(channelDir, { botId: BOT_A, kind: 'text', peer: PEER, text: '锁后还能发' })
  const before4 = server.sends.length
  await drainer2.drain()
  assert.equal(server.sends.length, before4 + 1, 'drain keeps working after the shared lock is released')
  writeOutbox(channelDir, [])
})

// ── 14. fetch-level failure labels the endpoint and the cause ──

await check('a fetch-level failure names the endpoint AND the network cause', async () => {
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/getupdates') && bearer(req) === TOKEN_A) {
      const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
      throw Object.assign(new TypeError('fetch failed'), { cause })
    }
    return original(req)
  })
  await waitFor(() => String(rowOf(BOT_A).lastError).includes('getupdates'), 12000, 'labeled fetch error')
  const msg = String(rowOf(BOT_A).lastError)
  assert.ok(msg.includes('getupdates'), `endpoint labelled: ${msg}`)
  assert.ok(msg.includes('ECONNRESET'), `cause code surfaced: ${msg}`)
  assert.equal(String(readAccountState(draftA).lastError || ''), '', 'the other account is unaffected')
  setTransportForTest(original)
  writeAccountState(BOT_A, { pausedUntil: 0, lastError: '', lastErrorAt: 0, lastEventAt: 0 })
  await runtime.service('sync')
})

await check('a client-side abort during QR polling is not shown as an error', async () => {
  const original = transportImpl
  setTransportForTest(async (req) => {
    if (String(req.url).includes('/get_qrcode_status')) {
      const err = new Error('This operation was aborted')
      err.name = 'AbortError'
      throw err
    }
    return original(req)
  })
  await runtime.service('loginStart', { botId: BOT_A })
  await sleep(1500)
  setTransportForTest(original)
  assert.equal(String(readAccountState(BOT_A).lastError || ''), '', 'abort/timeout noise must never reach lastError')
  await runtime.service('logout', { botId: BOT_A })
  writeAccountConfig(BOT_A, { botToken: TOKEN_A, accountId: 'bot-legacy@im.bot', allowedUserIds: PEER, dmPolicy: 'allowlist', userId: 'ownerA@im.wechat' })
  writeAccountState(BOT_A, { pausedUntil: 0, lastError: '', lastErrorAt: 0, qr: null })
})

// ── 15. lifecycle ──

await check('stop() notifies the server; a paused poll is not restarted by start()', async () => {
  await runtime.service('sync')
  const stopsBefore = Object.values(server.notifyStop).reduce((n, v) => n + v, 0)
  await runtime.stop()
  await waitFor(() => Object.values(server.notifyStop).reduce((n, v) => n + v, 0) > stopsBefore, 3000, 'notifyStop')
  assert.equal(status().running, false, 'stopped')
  writeAccountState(BOT_A, { pausedUntil: Date.now() + 60 * 60 * 1000 })
  await runtime.start()
  await sleep(300)
  assert.equal(rowOf(BOT_A).running, false, 'a paused account is not restarted')
})

await check('a disabled draft account has no token and never polls', async () => {
  const row = (await runtime.service('botsList')).bots.find((b) => b.id === draftB)
  assert.ok(row, 'the unpaired draft is still listed (deletable)')
  assert.equal(row.hasToken, false)
  assert.equal(row.running, false)
})

// ── 16. pairing dedupe by account identity + cancel cleanup + transfer ──

await check('cancel removes the draft record AND its per-account store dir', async () => {
  const draft = await runtime.service('botsAdd', { label: '待取消' })
  const id = draft.id
  assert.ok(id && readAccountState(id).qr, 'the draft started a login and holds a QR')
  assert.ok(existsSync(acctDir(id)), 'the draft store dir exists before cancel')
  const cancelled = await runtime.service('pairCancel', { botId: id })
  assert.equal(cancelled.removed, true, 'the cancel reports the removal')
  assert.equal((await runtime.service('botsList')).bots.some((b) => b.id === id), false, 'the draft record is gone')
  assert.equal(existsSync(acctDir(id)), false, 'the draft store dir is gone (nothing left behind)')
})

await check('pairing an account that already owns a record ADOPTS it (never a second record)', async () => {
  // A draft from section 7 may still be polling its QR — clear it so
  // status.pairing resolves to the adoption under test.
  await runtime.service('pairCancel', { botId: draftB }).catch(() => {})
  const draft = await runtime.service('botsAdd', { label: '重复扫码' })
  const id = draft.id
  const code = readAccountState(id).qr.qrcode
  // The SAME WeChat account scans again: ilink_bot_id equals BOT_A's identity.
  server.qrStatusByCode[code].push({
    status: 'confirmed',
    ilink_bot_id: 'bot-legacy@im.bot',
    bot_token: 'TOKEN-REPAIR',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'ownerA@im.wechat',
  })
  await waitFor(async () => !(await runtime.service('botsList')).bots.some((b) => b.id === id), 12000, 'draft retired')
  const bots = (await runtime.service('botsList')).bots
  assert.deepEqual(bots.filter((b) => b.accountId === 'bot-legacy@im.bot').map((b) => b.id), [BOT_A], 'exactly ONE record owns the identity')
  assert.equal(bots.some((b) => b.id === id), false, 'the duplicate draft is gone')
  assert.equal(existsSync(acctDir(id)), false, 'the duplicate draft store dir is gone')
  assert.equal(readAccountConfig(BOT_A).botToken, 'TOKEN-REPAIR', 'the credential was written into the EXISTING record')
  const pairing = status().pairing
  assert.deepEqual(
    [pairing && pairing.botId, pairing && pairing.draftId, pairing && pairing.adopted],
    [BOT_A, id, true],
    'the adapter hands back the EXISTING botId',
  )
  assert.equal((await runtime.service('pairingResult')).botId, BOT_A)
})

await check('transfer: bind() moves the account to the new agent; the old agent holds no binding', async () => {
  assert.equal(bindingForBot(packData, 'wechat', BOT_A).agentId, agentA.id, 'the legacy account starts on agent A')
  const agentC = addAgent(packData, { name: '接管者', replyProgress: 'chat', reuseFatiaoSkills: false })
  bind(packData, { agentId: agentC.id, channel: 'wechat', botId: BOT_A })
  assert.equal(bindingForBot(packData, 'wechat', BOT_A).agentId, agentC.id, 'exactly one owner: the new agent')
  assert.equal(bindingForAgent(packData, agentA.id), null, 'the old agent lost the binding (offline)')
  assert.equal(runtime.agentIdForBot(BOT_A), agentC.id)
  assert.equal((await runtime.service('botsList')).bots.filter((b) => b.id === BOT_A).length, 1, 'still exactly one record for the account')
})

// ── 17. dedupe keys on the STABLE identity (userId), not the per-login bot id ──

// A record in the OLD shape: identity only in accounts/<id>/config.json.
const LEGACY_ID = 'legacy1'
const LEGACY_USER = 'legacy-owner@im.wechat'

await check('re-scan: SAME Ilink userId + DIFFERENT ilink_bot_id still ADOPTS the record', async () => {
  // Regression that shipped 0.3.3: the key was accountId (ilink_bot_id), which is
  // minted fresh on EVERY login, so a second scan never matched the existing
  // record and duplicated it. Here the bot id DIFFERS from BOT_A's current one;
  // only the stable ilink_user_id can identify the owner.
  const draft = await runtime.service('botsAdd', { label: '换绑再扫' })
  const id = draft.id
  const code = readAccountState(id).qr.qrcode
  server.qrStatusByCode[code].push({
    status: 'confirmed',
    ilink_bot_id: 'bot-legacy-reissued@im.bot', // DIFFERENT from BOT_A's current id
    bot_token: 'TOKEN-RESCAN',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'ownerA@im.wechat', // SAME stable identity
  })
  await waitFor(async () => !(await runtime.service('botsList')).bots.some((b) => b.id === id), 12000, 'draft retired')
  assert.equal((await runtime.service('botsList')).bots.some((b) => b.id === id), false, 'the duplicate draft record is gone')
  assert.equal(existsSync(acctDir(id)), false, 'the duplicate draft store dir is gone')
  const rows = readJson(botsFile).bots
  assert.equal(rows.filter((b) => b.userId === 'ownerA@im.wechat').map((b) => b.id).join(','), BOT_A, 'exactly ONE record owns the stable userId')
  assert.equal(readAccountConfig(BOT_A).botToken, 'TOKEN-RESCAN', 'the credential was written into the EXISTING record')
  assert.equal(readAccountConfig(BOT_A).accountId, 'bot-legacy-reissued@im.bot', 'the existing record now carries the fresh bot id')
  assert.equal(readBotsRow(BOT_A).userId, 'ownerA@im.wechat', 'the row caches the stable userId (next match needs no per-account read)')
  const pairing = status().pairing
  assert.deepEqual(
    [pairing && pairing.botId, pairing && pairing.draftId, pairing && pairing.adopted],
    [BOT_A, id, true],
    'the adapter hands back the EXISTING botId, not the fresh draft',
  )
})

await check('legacy record whose identity lives ONLY in accounts/<id>/config.json is still matched', async () => {
  // Inject a record in the OLD shape (like the user's legacy `account`): the row
  // carries only accountId, while the STABLE userId lives ONLY in the account's
  // own config.json. A re-scan must still find it by that stored userId; the
  // scanned bot id differs, so the row's accountId cannot match either.
  const doc = readJson(botsFile)
  writeJson(botsFile, { ...doc, bots: [...doc.bots, botRow(LEGACY_ID, '老账号', 'legacy-bot-old@im.bot')] })
  writeAccountConfig(LEGACY_ID, {
    baseUrl: 'https://ilinkai.weixin.qq.com',
    accountId: 'legacy-bot-old@im.bot',
    userId: LEGACY_USER,
    dmPolicy: 'allowlist',
    allowedUserIds: '',
  })
  assert.ok(!readBotsRow(LEGACY_ID).userId, 'precondition: no stable userId on the row')
  assert.equal(readAccountConfig(LEGACY_ID).userId, LEGACY_USER, 'precondition: the identity lives in config.json only')
  const draft = await runtime.service('botsAdd', { label: '老记录再扫' })
  const id = draft.id
  const code = readAccountState(id).qr.qrcode
  server.qrStatusByCode[code].push({
    status: 'confirmed',
    ilink_bot_id: 'legacy-bot-reissued@im.bot', // different bot id → row accountId cannot match
    bot_token: 'TOKEN-LEGACY-CFG',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: LEGACY_USER, // present only in LEGACY_ID's config.json
  })
  await waitFor(async () => !(await runtime.service('botsList')).bots.some((b) => b.id === id), 12000, 'legacy draft retired')
  assert.equal((await runtime.service('botsList')).bots.some((b) => b.id === id), false, 'the draft was retired into the existing record')
  assert.equal(existsSync(acctDir(id)), false, 'the draft store dir is gone')
  assert.equal(readAccountConfig(LEGACY_ID).botToken, 'TOKEN-LEGACY-CFG', 'the credential went into the EXISTING legacy record')
  assert.equal(status().pairing?.botId, LEGACY_ID, 'the adapter returns the existing record id')
})

await check('a DIFFERENT WeChat identity is NOT merged (no over-match)', async () => {
  const before = readJson(botsFile).bots.length
  const draft = await runtime.service('botsAdd', { label: '全新账号' })
  const id = draft.id
  const code = readAccountState(id).qr.qrcode
  server.qrStatusByCode[code].push({
    status: 'confirmed',
    ilink_bot_id: 'bot-stranger@im.bot',
    bot_token: 'TOKEN-STRANGER',
    baseurl: 'https://ilinkai.weixin.qq.com',
    ilink_user_id: 'stranger@im.wechat', // matches NO existing record on either key
  })
  await waitFor(() => readAccountConfig(id).botToken === 'TOKEN-STRANGER', 12000, 'stranger paired in place')
  const rows = readJson(botsFile).bots
  assert.equal(rows.some((b) => b.id === id), true, 'a distinct identity gets its OWN record (never retired as a duplicate)')
  assert.equal(rows.length, before + 1, 'exactly one new record; nothing merged')
  assert.equal(readBotsRow(id).accountId, 'bot-stranger@im.bot', 'the new record carries its own bot id')
  assert.equal(readBotsRow(id).userId, 'stranger@im.wechat', 'the new record carries its own stable userId')
  // The pre-existing identities are untouched (different userIds never cross-match).
  assert.equal(readBotsRow(BOT_A).userId, 'ownerA@im.wechat', 'BOT_A keeps its record')
  assert.equal(readBotsRow(LEGACY_ID).userId, LEGACY_USER, 'the legacy record keeps its identity')
})

// ── teardown ──

await runtime.stop()
setTransportForTest(null)
rmSync(root, { recursive: true, force: true })

console.log(`\nruntime.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
