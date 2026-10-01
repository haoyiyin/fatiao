// cronDelivery.selfcheck.mjs — END-TO-END: a due per-agent cron job fires a real
// agent turn and the reply comes back out of the REAL channel adapter.
//
// backend.selfcheck.mjs proves the store, the tick and the tool. This file proves
// the product promise itself with nothing fake in the middle of the chain:
//
//   cron tick (injected clock)
//     → binding gate + channel-on gate
//     → the chat's OWN sticky session (the same id inbound messages use)
//     → deps.runAgent → host `agentRun` (stub: that is pi)
//     → extension.js (REAL) assembles the system prompt and routes the run
//     → channels/telegram/hooks.js (REAL) accumulates the assistant text
//     → channels/telegram/outbound.js (REAL) POSTs sendMessage
//     → the Bot API transport (the only stub: a recorder, the same seam the
//       adapter's own suites use)
//
// So the assertion "the answer of the scheduled run arrived on Telegram" runs
// through the real adapter. The remaining stub is pi itself (the `agentRun` host
// port), which needs a model — exactly like every other pack selfcheck.
//
// Offline: no network, no real dataRoot. Exit code is non-zero on any failure.

import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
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

const sandbox = mkdtempSync(join(tmpdir(), 'fatiao-agentbot-crondelivery-'))
const packDir = join(sandbox, 'agent-bot')
const dataDir = join(packDir, 'data')
const dataRoot = join(sandbox, 'dataRoot')
mkdirSync(join(dataRoot, 'agent'), { recursive: true })
// The pack is copied so PACK_DIR (where every store resolves from) is writable:
// importing backend.js from the repo would write into the repo pack.
cpSync(here, packDir, { recursive: true, filter: (src) => !src.includes('node_modules') })
rmSync(dataDir, { recursive: true, force: true })

const load = (rel) => import(pathToFileURL(join(packDir, rel)).href)
const backend = await load('backend.js')
const { createExtensions } = await load('extension.js')
const { addAgent } = await load('agents.js')
const { bind, unbindAgent } = await load('bindings.js')
const { rememberSessionContext, readSessionContext, roomKeyFor, newSessionId } = await load('sessionmap-core.js')
const { setTransportForTest } = await load('channels/telegram/http.js')
const { addBot } = await load('channels/telegram/bots.js')
const telegramMod = await load('channels/telegram/index.js')
const TELEGRAM_APPENDIX = String(telegramMod.promptAppendix || '')
const CHANNEL_DIR = join(dataDir, 'channels', 'telegram')

// ── the ONE transport stub: a recording Bot API ────────────────────────────
const sends = []
setTransportForTest(async (req) => {
  const path = new URL(req.url).pathname
  const m = /^\/bot([^/]+)\/([A-Za-z]+)$/.exec(path)
  if (m && m[2] === 'sendMessage') {
    let body = {}
    try {
      body = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString('utf8')) : JSON.parse(String(req.body || '{}'))
    } catch {
      body = {}
    }
    sends.push({ token: m[1], chatId: String(body.chat_id ?? ''), text: String(body.text ?? '') })
  }
  return {
    status: 200,
    headers: {},
    ok: true,
    body: Buffer.from(JSON.stringify({ ok: true, result: m && m[2] === 'sendMessage' ? { message_id: 7 } : true })),
  }
})

// ── the pi stand-in: drives the REAL extension hooks in registration order ──
const ANSWER = '今天的待办：1) 交周报 2) 回邮件 3) 修一个 bug'
let promptSeen = ''
let runHooks = []

async function driveTurn({ sessionId, goal }) {
  const api = {
    slug: 'agent-bot',
    dataRoot,
    dataDir,
    sessionId,
    cwd: sandbox,
    hostCall: async () => ({ ok: true, text: '' }),
    require: async () => ({}),
    log: () => {},
  }
  // REAL discovery: the pack's own channel modules, no overrides.
  const ext = createExtensions(api, { packDir })
  const handlers = []
  const piApi = { on: (name, fn) => handlers.push({ name, fn }), registerTool: () => {}, registerIpcChannel: () => {} }
  ext.agentHooks[0](piApi)
  runHooks = handlers
  const fire = async (name, event) => {
    let out
    for (const h of handlers) {
      if (h.name !== name) continue
      out = await h.fn(event)
    }
    return out
  }
  const started = await fire('before_agent_start', { systemPrompt: 'BASE_PROMPT', prompt: goal })
  await fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: ANSWER }] } })
  await fire('agent_settled', {})
  promptSeen = String(started?.systemPrompt || '')
}

// ── stub host bridge ───────────────────────────────────────────────────────
const tools = new Map()
const services = new Map()
const lifecycle = []
const agentRunCalls = []
let contextAtRunCall = null
let pluginConfig = { enabled: true }
const bridge = {
  dataRoot,
  host: {
    call: async (name, args) => {
      if (name === 'completeOnce') return { ok: true, text: '' }
      if (name === 'getPluginConfig') return pluginConfig
      if (name === 'setPluginConfig') {
        pluginConfig = { ...pluginConfig, ...(args.patch || {}) }
        writeFileSync(join(packDir, 'config.json'), JSON.stringify(pluginConfig, null, 2))
        return pluginConfig
      }
      if (name === 'ensureSessionDir') {
        return { sessionId: args.sessionId, absolutePath: join(sandbox, 'sessions', args.sessionId), relativeDir: 'x' }
      }
      if (name === 'agentRun') {
        agentRunCalls.push({ ...args })
        // The session map must already point at the channel when the turn starts.
        contextAtRunCall = readSessionContext(dataDir, args.sessionId)
        await driveTurn({ sessionId: args.sessionId, goal: args.goal })
        return { ok: true }
      }
      if (name === 'agentCancel') return { ok: true }
      return { ok: true }
    },
  },
  registerTool: (name, fn) => tools.set(name, fn),
  registerService: (name, fn) => services.set(name, fn),
  registerIpcChannel: () => {},
  registerRetrieval: () => {},
  onLifecycle: (fn) => lifecycle.push(fn),
  require: async () => ({}),
}
writeFileSync(join(packDir, 'config.json'), JSON.stringify(pluginConfig, null, 2))
const dispose = backend.register(bridge)
const { __cron } = backend
assert.equal(typeof __cron?.tick, 'function', 'the documented __cron seam must exist')
const call = (name, args) => services.get(name)(args)
/** Fires are fire-and-forget: wait for the observable effect, bounded. */
async function waitFor(predicate, ms = 4000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (predicate()) return true
    await new Promise((r) => setTimeout(r, 10))
  }
  return predicate()
}

// The pack must be bound before the tick does anything, exactly like the host at
// startup. NOTE: the telegram bot is added AFTER this on purpose — the runtime's
// start() runs with an empty bot list, so no long-poll loop is ever armed against
// the recording transport (the adapter reads the bot store fresh at send time).
await call('setDataRoot', { root: dataRoot })

const bot = addBot(CHANNEL_DIR, {
  label: '测试机器人',
  secret: { token: '123456789:AAtest-token-value-abcdefghijklmnop' },
})
const agent = addAgent(dataDir, { name: '测试 agent', persona: '你是一个只说重点的助理。', reuseFatiaoSkills: false })
bind(dataDir, { agentId: agent.id, channel: 'telegram', botId: bot.id })
const PEER = 'peer-1'
const CHAT = '778899'
const roomKey = roomKeyFor(agent.id, 'telegram', bot.id, PEER)
const jobSessionId = newSessionId(roomKey)
rememberSessionContext(dataDir, {
  sessionId: jobSessionId,
  roomKey,
  agentId: agent.id,
  channel: 'telegram',
  botId: bot.id,
  peerKey: PEER,
  chatId: CHAT,
  chatType: 'private',
  lastInboundAt: Date.now(),
})

const tool = tools.get('agent-cron')
const chatCtx = { sessionId: jobSessionId, runId: 'r1', seat: 'main' }
const readJob = () => JSON.parse(readFileSync(join(dataDir, 'agents', agent.id, 'jobs.json'), 'utf8')).jobs[0]
const readLast = () => readJob().runs[readJob().runs.length - 1]

await check('the model creates a job from a chat: agent + delivery target come from the SESSION', async () => {
  const res = await tool(
    { action: 'create', prompt: '把今天的待办整理成三条', 'schedule-kind': 'interval', 'every-minutes': 5, name: '待办' },
    chatCtx,
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(res.job.id, 'c1')
  assert.match(res.job.schedule, /5/)
  // Isolation: the store is the agent's own file, and the target is this chat.
  assert.equal(readJob().id, 'c1')
  assert.deepEqual(readJob().target, {
    channel: 'telegram',
    botId: bot.id,
    peerKey: PEER,
    chatId: CHAT,
    messageThreadId: 0,
    chatType: 'private',
  })
})

await check('a chat that is not a channel session cannot touch any cron job', async () => {
  const err = await tool({ action: 'list' }, { sessionId: 'plugin_sess_bot_unknown', seat: 'main' })
    .then(() => null)
    .catch((e) => e)
  assert.ok(err instanceof Error, 'a non-channel session must fail closed')
  assert.match(err.message, /不是渠道会话/)
})

await check('the 30s tick fires the due job ONCE on the chat own sticky session', async () => {
  const dueAt = Number(readJob().lastRunAt) + 5 * 60_000 + 1_000
  __cron.setNow(() => dueAt)
  try {
    await __cron.tick()
    await __cron.tick() // same clock again: the same occurrence must not fire twice
  } finally {
    __cron.resetNow()
  }
  await waitFor(() => sends.length > 0)
  assert.equal(agentRunCalls.length, 1, `expected exactly one turn, got ${agentRunCalls.length}`)
  const args = agentRunCalls[0]
  assert.equal(args.sessionId, jobSessionId, 'the turn must run on the chat sticky session')
  assert.match(args.goal, /把今天的待办整理成三条/)
  assert.match(args.goal, /定时任务触发/)
  assert.equal(args.permissionMode?.approvals, 'auto', 'an unattended run must not wait for approval')
})

await check('the session context is written BEFORE the turn and still points at the chat', () => {
  assert.ok(contextAtRunCall, 'the channel context must exist when the agentRun is issued')
  assert.equal(contextAtRunCall.sessionId, jobSessionId)
  assert.equal(contextAtRunCall.channel, 'telegram')
  assert.equal(contextAtRunCall.botId, bot.id)
  assert.equal(contextAtRunCall.peerKey, PEER)
  assert.equal(contextAtRunCall.agentId, agent.id)
})

await check('the scheduled turn is a FULL agent turn (identity + progress rules + channel appendix)', () => {
  assert.match(promptSeen, /你是一个只说重点的助理。/)
  assert.match(promptSeen, /过程消息档位/)
  assert.ok(TELEGRAM_APPENDIX.length > 0, 'the telegram adapter must still ship an appendix')
  const head = TELEGRAM_APPENDIX.slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  assert.match(promptSeen, new RegExp(head))
})

await check('THE PROMISE: the scheduled reply came out of the REAL telegram adapter', () => {
  assert.equal(sends.length, 1, `expected exactly one Bot API send, got ${JSON.stringify(sends)}`)
  assert.equal(sends[0].chatId, CHAT, 'it goes to the chat the job was agreed in')
  assert.equal(sends[0].text, ANSWER, 'the assistant text of the scheduled turn is what the adapter sent')
  assert.equal(sends[0].token, bot.secret.token, 'sent with the bound bot token')
  assert.ok(runHooks.some((h) => h.name === 'agent_settled'), 'the delivery hook is registered on agent_settled')
})

await check('an unbound agent fails closed: no turn, one visible skip, no channel traffic', async () => {
  unbindAgent(dataDir, agent.id)
  const before = agentRunCalls.length
  const sent = sends.length
  const res = await tool({ action: 'run', 'job-id': 'c1' }, chatCtx)
  assert.equal(res.ok, true)
  assert.equal(res.started, true, 'the tool answers at once (fire-and-forget)')
  await waitFor(() => readLast()?.status === 'skipped')
  assert.equal(agentRunCalls.length, before, 'an unbound agent must never start a turn')
  assert.equal(sends.length, sent, 'nothing may reach the chat')
  assert.equal(readLast().message, '渠道已解绑，未执行')
})

await check('a channel switched OFF fails closed too — and back ON restores delivery', async () => {
  bind(dataDir, { agentId: agent.id, channel: 'telegram', botId: bot.id })
  const configFile = join(CHANNEL_DIR, 'config.json')
  writeFileSync(configFile, JSON.stringify({ enabled: false }, null, 2))
  const before = agentRunCalls.length
  const sent = sends.length
  assert.equal((await tool({ action: 'run', 'job-id': 'c1' }, chatCtx)).ok, true)
  await waitFor(() => readLast()?.message === '渠道已关闭，未执行')
  assert.equal(agentRunCalls.length, before, 'the turn must not start while the channel is off')
  assert.equal(sends.length, sent, 'nothing may be sent while the channel is off')
  writeFileSync(configFile, JSON.stringify({ enabled: true }, null, 2))
  await __cron.fire(agent.id, 'c1')
  await waitFor(() => sends.length > sent)
  assert.equal(sends.length, sent + 1, 'the channel being back on restores delivery')
  assert.equal(sends[sends.length - 1].text, ANSWER)
})

await check('the run history records the delivered turn with its session', () => {
  const job = readJob()
  assert.ok(job.runs.some((r) => r.status === 'running'), 'the in-flight row is written before the turn')
  const ok = job.runs.find((r) => r.status === 'ok')
  assert.ok(ok, `the delivered run must be recorded as ok — got ${JSON.stringify(job.runs)}`)
  assert.equal(ok.sessionId, jobSessionId, 'the ok row names the chat session the reply came back on')
  assert.ok(job.lastRunAt > 0, 'firing moves the job clock forward so the occurrence cannot re-fire')
})

// Release the channel runtimes the bind started (no poller survives the run).
await dispose?.()
rmSync(sandbox, { recursive: true, force: true })
console.log(`\ncronDelivery.selfcheck: ${pass} passed, ${fail} failed`)
if (fail > 0) process.exitCode = 1
