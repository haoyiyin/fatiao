// wechat/hooks.selfcheck.mjs — PORT B message shaping for the WeChat channel.
//
// Two layers:
//   A. direct hook calls with seam-injected senders — the ported extension
//      suite (final flush once, MEDIA, artifact.import, filekey dedupe, jail,
//      denials, progress, outbox fallback, typing stop) over the MULTI-ACCOUNT
//      hooks host: credentials come from the account record, the channel config
//      carries only channel-wide keys;
//   B. the REAL pack extension + the REAL channel runtime over a fake iLink
//      transport — persona and 过程消息 must come from the AGENT record, the
//      channel appendix must be appended last, and an unknown channel session
//      must stay silent (fail-closed).
//
// Pure node, no Electron, no network.

import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { CHANNEL_APPENDIX, createHooks } from './hooks.js'
import { isDeniedSendPath } from './outbound.js'
import { setTransportForTest } from './http.js'
import { writeSession } from './sessionmap.js'
import * as wechat from './index.js'
import { createExtensions, PROGRESS_RULES } from '../../extension.js'
import { addAgent, updateAgent } from '../../agents.js'
import { rememberSessionContext } from '../../sessionmap-core.js'

let pass = 0
let fail = 0

function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      pass++
      console.log(`ok - ${name}`)
    })
    .catch((e) => {
      fail++
      console.error(`FAIL - ${name}: ${e && e.message ? e.message : e}`)
    })
}

const TYPING_TICKET_TTL_MS = 8 * 60 * 1000
const BOT_ID = 'account' // legacy id

let seq = 0

// ── A. direct hooks (seams) ─────────────────────────────────────────────────

function makeHarness({ enabled = true, accountEnabled = true, record = true, progress = 'chat', seat = 'inproc', token = 'tok-123', baseUrl = 'https://ilinkai.weixin.test' } = {}) {
  const sessionId = `plugin_sess_bot_test_${++seq}`
  const root = mkdtempSync(join(tmpdir(), 'fatiao-wechat-hooks-'))
  const dataDir = join(root, 'agent', 'plugins', 'agent-bot', 'data', 'channels', 'wechat')
  const accountDir = join(dataDir, 'accounts', BOT_ID)
  mkdirSync(accountDir, { recursive: true })
  if (record) {
    writeSession(accountDir, sessionId, {
      peerId: 'peer@im.wechat',
      lastContextToken: 'ctx-1',
      typingTicket: 'TT-1',
      typingTicketAt: Date.now(),
    })
  }
  const sent = []
  const queued = []
  const typings = []
  const state = { drains: 0, failText: false }
  // channel config: channel-wide keys ONLY (no credential, no persona)
  const channelCfg = { enabled, chunkChars: 1800, chunkDelayMs: 0, maxFileMB: 25 }
  // account config: this account's own sign-in
  const accountCfg = { botToken: token, baseUrl, accountId: 'bot@im.bot', dmPolicy: 'allowlist', allowedUserIds: 'peer@im.wechat', userId: 'owner@im.wechat' }
  const hooks = createHooks({
    dataRoot: root,
    dataDir,
    readPackConfig: () => ({ enabled: true }),
    readChannelConfig: () => channelCfg,
    readAccountConfig: (botId) => (botId === BOT_ID ? { ...accountCfg } : {}),
    readAccountRecord: (botId) => (botId === BOT_ID ? { id: BOT_ID, enabled: accountEnabled } : null),
    sessionDir: (botId) => join(dataDir, 'accounts', String(botId || BOT_ID)),
    log: () => {},
    drain: async () => {
      state.drains++
      return 0
    },
    sessionmap: {
      readSession: (_dir, id) => (record && id === sessionId ? { peerId: 'peer@im.wechat', lastContextToken: 'ctx-1', typingTicket: 'TT-1', typingTicketAt: Date.now() } : null),
    },
    outbox: {
      enqueue: (_dir, entry) => {
        queued.push(entry)
        return queued.length
      },
    },
    outbound: {
      isDeniedSendPath,
      sendTyping: async (args) => {
        typings.push(args)
      },
      fetchTypingTicket: async () => 'TT-1',
      sendText: async (args) => {
        if (state.failText) {
          state.failText = false
          const err = new Error('wechat-channel rate limited (-2), back off and retry later')
          err.code = -2
          err.remaining = ['第二片']
          throw err
        }
        sent.push({ type: 'text', ...args })
      },
      sendMediaFile: async (args) => {
        sent.push({ type: 'file', ...args })
      },
    },
  })
  const hookCtx = (event, level = progress) => ({
    api: { sessionId, cwd: root, seat },
    session: { sessionId, channel: 'wechat', botId: BOT_ID, peerKey: 'peer@im.wechat' },
    agent: { id: 'a1', replyProgress: level },
    event,
    progress: level,
  })
  return { root, dataDir, accountDir, sessionId, hooks, hookCtx, sent, queued, typings, state, channelCfg, accountCfg, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

await check('non-channel session: no appendix, nothing sent', async () => {
  const h = makeHarness({ record: false })
  assert.equal(h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' })), undefined)
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.length, 0)
  h.cleanup()
})

await check('disabled channel: nothing sent even for a channel session', async () => {
  const h = makeHarness({ enabled: false })
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.length, 0)
  h.cleanup()
})

await check('disabled ACCOUNT: nothing sent even with the channel on', async () => {
  const h = makeHarness({ accountEnabled: false })
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.length, 0, 'a disabled account never sends')
  h.cleanup()
})

await check('the send context carries THIS account credentials (token/baseUrl), not a channel one', async () => {
  const a = makeHarness({ token: 'tok-A', baseUrl: 'https://a.example' })
  await a.hooks.messageEnd(a.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }))
  await a.hooks.agentSettled(a.hookCtx({}))
  assert.equal(a.sent[0].token, 'tok-A')
  assert.equal(a.sent[0].baseUrl, 'https://a.example')
  assert.ok(!('botToken' in a.channelCfg), 'the channel config never holds a token')
  a.cleanup()

  const b = makeHarness({ token: 'tok-B', baseUrl: 'https://b.example' })
  await b.hooks.messageEnd(b.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } }))
  await b.hooks.agentSettled(b.hookCtx({}))
  assert.equal(b.sent[0].token, 'tok-B', 'a second account sends with its OWN token')
  assert.equal(b.sent[0].baseUrl, 'https://b.example')
  b.cleanup()
})

await check('only the FINAL tool-free assistant text is flushed, once', async () => {
  const h = makeHarness()
  // interim turn: text + a tool call (verbose does not mirror; level=chat)
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: 'let me look' }, { type: 'toolCall', id: 'c1' }] } }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '中间叙述' }] } }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] } }))
  assert.equal(h.sent.length, 0, 'nothing before agent_settled')
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.length, 1)
  assert.equal(h.sent[0].text, '最终答案')
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.length, 1, 'second settle does not resend')
  h.cleanup()
})

await check('MEDIA: directive sends the file and strips the line', async () => {
  const h = makeHarness()
  const file = join(h.root, 'report.md')
  writeFileSync(file, 'x', 'utf8')
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `给你文件\nMEDIA:${file}\n` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  const texts = h.sent.filter((s) => s.type === 'text')
  const files = h.sent.filter((s) => s.type === 'file')
  assert.equal(texts.length, 1)
  assert.ok(!texts[0].text.includes('MEDIA:'))
  assert.equal(files.length, 1)
  assert.equal(files[0].filePath, file)
  h.cleanup()
})

await check('artifact.import success is auto-delivered', async () => {
  const h = makeHarness()
  const file = join(h.root, 'deck.html')
  writeFileSync(file, '<html></html>', 'utf8')
  await h.hooks.toolResult(
    h.hookCtx({ toolName: 'artifact_import', input: { path: file }, content: [{ type: 'text', text: '{"ok":true}' }], isError: false }),
  )
  const files = h.sent.filter((s) => s.type === 'file')
  assert.equal(files.length, 1)
  assert.equal(files[0].filePath, file)
  h.cleanup()
})

await check('filekey dedupe: relative import + absolute MEDIA = one send (resolved path)', async () => {
  const h = makeHarness()
  const abs = join(h.root, 'note.md')
  writeFileSync(abs, 'hello', 'utf8')
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: 'note.md' }, content: [{ type: 'text', text: '{"ok":true}' }] }))
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 1)
  const sentPath = h.sent.find((s) => s.type === 'file').filePath
  assert.ok(isAbsolute(sentPath) && sentPath.endsWith('note.md'), 'absolute resolved path reaches the sender')
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${abs}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 1, 'same file twice = one send')
  h.cleanup()
})

await check('filekey dedupe: repeated imports and duplicate MEDIA lines collapse; distinct files do not', async () => {
  const h = makeHarness()
  const abs = join(h.root, 'note.md')
  const other = join(h.root, 'other.md')
  writeFileSync(abs, 'hello', 'utf8')
  writeFileSync(other, 'world', 'utf8')
  for (let i = 0; i < 2; i++) {
    await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] }))
  }
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 1)
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${abs}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 1)
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${other}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 2)
  h.cleanup()
})

await check('filekey dedupe: a missing file is attempted exactly once, from a resolved path', async () => {
  const h = makeHarness()
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: 'missing.md' }, content: [] }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${join(h.root, 'missing.md')}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  const files = h.sent.filter((s) => s.type === 'file')
  assert.equal(files.length, 1)
  assert.ok(isAbsolute(files[0].filePath) && files[0].filePath.endsWith('missing.md'))
  h.cleanup()
})

await check('path jail: dataRoot/agent is never sent', async () => {
  const h = makeHarness()
  const secret = join(h.root, 'agent', 'plugins', 'agent-bot', 'data', 'channels', 'wechat', 'accounts', BOT_ID, 'config.json')
  writeFileSync(secret, '{"botToken":"SECRET"}', 'utf8')
  assert.equal(isDeniedSendPath(secret, h.root), true)
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', input: { path: secret }, content: [], isError: false }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${secret}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.sent.filter((s) => s.type === 'file').length, 0)
  h.cleanup()
})

await check('denial line is stripped, not doubled', async () => {
  const h = makeHarness()
  await h.hooks.toolResult(h.hookCtx({ toolName: 'bash', input: {}, content: [{ type: 'text', text: '已被阻止：越权' }], isError: true }))
  const denial = h.sent.filter((s) => s.type === 'text' && s.text.startsWith('已阻止'))
  assert.equal(denial.length, 1)
  assert.equal(denial[0].text, '已阻止 bash：越权')
  h.cleanup()
})

await check('progress lines are coalesced per run; off sends nothing', async () => {
  const h = makeHarness()
  await h.hooks.toolStart(h.hookCtx({ toolName: 'bash' }))
  await h.hooks.toolStart(h.hookCtx({ toolName: 'bash' }))
  await h.hooks.toolStart(h.hookCtx({ toolName: 'bash' }))
  const progress = h.sent.filter((s) => s.type === 'text' && s.text.startsWith('▸'))
  assert.equal(progress.length, 1)
  const off = makeHarness({ progress: 'off' })
  await off.hooks.toolStart(off.hookCtx({ toolName: 'bash' }))
  await off.hooks.toolEnd(off.hookCtx({ toolName: 'bash', isError: true, result: [{ type: 'text', text: 'boom' }] }))
  assert.equal(off.sent.length, 0)
  off.cleanup()
  h.cleanup()
})

await check('a failing send is queued (unsent chunks only) tagged with the account botId, never dropped', async () => {
  const h = makeHarness()
  h.state.failText = true
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '第一片\n第二片' }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(h.queued.length, 1)
  assert.equal(h.queued[0].text, '第二片')
  assert.equal(h.queued[0].kind, 'text')
  assert.equal(h.queued[0].peer, 'peer@im.wechat')
  assert.equal(h.queued[0].botId, BOT_ID, 'the queued entry is account-scoped so the drain uses the right token')
  h.cleanup()
})

await check('agent_settled stops typing and kicks the outbox drain (inproc only)', async () => {
  const h = makeHarness()
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '好了' }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.ok(h.typings.some((t) => Number(t.status) === 0), 'typing stop is sent')
  assert.equal(h.state.drains, 1, 'drain kicked once per run (inproc seat)')
  h.cleanup()

  // The sandbox worker must NOT drain: the main process owns the poll loop and
  // would race the same outbox entry from another process.
  const w = makeHarness({ seat: 'worker' })
  await w.hooks.messageEnd(w.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '好了' }] } }))
  await w.hooks.agentSettled(w.hookCtx({}))
  assert.equal(w.state.drains, 0, 'worker seat does not kick the drain (main poll owns it)')
  w.cleanup()
})

// ── B. real extension + real runtime over a fake transport ─────────────────

const baseRoot = mkdtempSync(join(tmpdir(), 'fatiao-wechat-hooks-ext-'))
const extPackDir = join(baseRoot, 'agent', 'plugins', 'agent-bot')
const extPackData = join(extPackDir, 'data')
const extChannelDir = join(extPackData, 'channels', 'wechat')
const extAccountDir = join(extChannelDir, 'accounts', BOT_ID)
mkdirSync(extAccountDir, { recursive: true })

function writeJson(file, value) {
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(file, JSON.stringify(value, null, 2))
}
function writeChannelConfig(patch) {
  const file = join(extChannelDir, 'config.json')
  const prev = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {}
  writeFileSync(file, JSON.stringify({ ...prev, ...patch }, null, 2))
}

const extAgent = addAgent(extPackData, { name: '微信助手', persona: '你是小红。只给结论。', replyProgress: 'chat' })
const extSession = 'plugin_sess_bot_ext_0001'
rememberSessionContext(extPackData, {
  sessionId: extSession,
  roomKey: 'a1|wechat|account|peer@im.wechat',
  agentId: extAgent.id,
  channel: 'wechat',
  botId: BOT_ID,
  peerKey: 'peer@im.wechat',
  chatId: 'peer@im.wechat',
  chatType: 'direct',
})
// A legacy-looking per-channel persona/replyProgress must be inert now.
writeChannelConfig({ enabled: true, persona: '渠道身份不许出现', replyProgress: 'verbose' })
// The credential lives on the account record; a channel-level token must be ignored.
writeChannelConfig({ botToken: 'tok-CHANNEL-MUST-BE-IGNORED' })
writeJson(join(extChannelDir, 'bots.json'), {
  version: 1,
  nextNum: 2,
  bots: [{ id: BOT_ID, label: '账号 1', enabled: true, createdAt: Date.now(), accountId: 'bot-ext@im.bot' }],
})
writeJson(join(extAccountDir, 'config.json'), {
  botToken: 'tok-ext',
  accountId: 'bot-ext@im.bot',
  baseUrl: 'https://ilinkai.weixin.test',
  dmPolicy: 'allowlist',
  allowedUserIds: 'peer@im.wechat',
  userId: 'owner@im.wechat',
})
writeSession(extAccountDir, extSession, { peerId: 'peer@im.wechat', lastContextToken: 'ctx-ext', typingTicket: 'TT', typingTicketAt: Date.now() + TYPING_TICKET_TTL_MS })

const wire = { sends: [], typings: [], tokens: [] }
setTransportForTest(async (req) => {
  const path = new URL(req.url).pathname
  const token = String((req.headers || {}).Authorization || '').replace(/^Bearer\s+/i, '')
  if (path.endsWith('/sendmessage')) {
    wire.sends.push(JSON.parse(req.body).msg)
    wire.tokens.push(token)
    return { status: 200, ok: true, headers: {}, body: Buffer.from(JSON.stringify({ ret: 0 })) }
  }
  if (path.endsWith('/sendtyping')) {
    wire.typings.push(JSON.parse(req.body || '{}'))
    return { status: 200, ok: true, headers: {}, body: Buffer.from(JSON.stringify({ ret: 0 })) }
  }
  if (path.endsWith('/getconfig')) {
    return { status: 200, ok: true, headers: {}, body: Buffer.from(JSON.stringify({ ret: 0, typing_ticket: 'TT' })) }
  }
  throw new Error(`unexpected request ${req.url}`)
})

function makeFakePi() {
  const handlers = new Map()
  return {
    handlers,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, [])
      handlers.get(event).push(fn)
    },
    async fire(event, payload) {
      let out
      for (const fn of handlers.get(event) ?? []) {
        const r = await fn(payload)
        if (r !== undefined) out = r
      }
      return out
    },
  }
}

function makeExt(sessionId = extSession) {
  const api = {
    slug: 'agent-bot',
    dataRoot: baseRoot,
    dataDir: extPackData,
    sessionId,
    cwd: baseRoot,
    log: () => {},
    require: async () => {
      throw new Error('unexpected require')
    },
    hostCall: async (name) => {
      throw new Error(`unexpected host.call('${name}')`)
    },
  }
  const ext = createExtensions(api, { packDir: extPackDir, channels: new Map([['wechat', wechat]]) })
  const pi = makeFakePi()
  for (const factory of ext.agentHooks) factory(pi)
  return pi
}

await check('before_agent_start: agent persona + agent 过程消息 + channel appendix (channel persona inert)', async () => {
  const pi = makeExt()
  const res = await pi.fire('before_agent_start', { systemPrompt: 'BASE-PRODUCT-PROMPT' })
  const sp = String(res?.systemPrompt || '')
  assert.ok(sp.includes('BASE-PRODUCT-PROMPT'), 'product prompt kept (append mode)')
  assert.ok(sp.includes('你是小红。'), 'agent persona appended')
  assert.ok(sp.includes(CHANNEL_APPENDIX), 'channel appendix appended')
  assert.ok(!sp.includes('渠道身份不许出现'), 'per-channel persona is dead (agent record wins)')
  assert.ok(sp.includes(PROGRESS_RULES.chat), `process level comes from the agent record (got: ${sp.slice(0, 200)})`)
  assert.ok(!sp.includes(PROGRESS_RULES.verbose), 'legacy channel replyProgress is inert')
  assert.ok(sp.indexOf('你是小红。') > sp.indexOf('BASE-PRODUCT-PROMPT'), 'persona after the product prompt')
  assert.ok(sp.indexOf('你在微信单聊里') > sp.indexOf('你是小红。'), 'channel rules stay last')
})

await check('process level follows agent updates (agent record, not channel config)', async () => {
  const pi = makeExt()
  updateAgent(extPackData, extAgent.id, { replyProgress: 'off' })
  const off = String((await pi.fire('before_agent_start', { systemPrompt: 'BASE' }))?.systemPrompt || '')
  assert.ok(off.includes(PROGRESS_RULES.off), 'off rule applied from the agent record')
  // Behavior-level: the channel config still says verbose, but an OFF agent must
  // not emit a progress line. (Mutation target: hooks.progressLevel.)
  wire.sends.length = 0
  await pi.fire('tool_execution_start', { toolName: 'bash' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(wire.sends.length, 0, 'an off-level agent sends no progress line')
  updateAgent(extPackData, extAgent.id, { replyProgress: 'verbose' })
  const verbose = String((await pi.fire('before_agent_start', { systemPrompt: 'BASE' }))?.systemPrompt || '')
  assert.ok(verbose.includes(PROGRESS_RULES.verbose), 'verbose rule applied from the agent record')
  await pi.fire('tool_execution_start', { toolName: 'bash' })
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(wire.sends.length, 1, 'a verbose agent emits the progress line')
})

await check('extension flushes the final answer through the real outbound with the ACCOUNT token', async () => {
  wire.sends.length = 0
  wire.tokens.length = 0
  updateAgent(extPackData, extAgent.id, { replyProgress: 'chat' })
  const pi = makeExt()
  await pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  await pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] } })
  await pi.fire('agent_settled', {})
  assert.equal(wire.sends.length, 1)
  assert.equal(wire.sends[0].item_list[0].text_item.text, '最终答案')
  assert.equal(wire.sends[0].to_user_id, 'peer@im.wechat')
  assert.equal(wire.sends[0].context_token, 'ctx-ext', 'context token read from the account session map')
  assert.equal(wire.tokens[0], 'tok-ext', 'the ACCOUNT token is used (channel-level token is ignored)')
})

await check('unknown channel session stays silent (fail-closed)', async () => {
  const other = 'plugin_sess_bot_ext_0002'
  rememberSessionContext(extPackData, {
    sessionId: other,
    agentId: extAgent.id,
    channel: 'telegram',
    botId: 'b1',
    peerKey: 'p',
    chatType: 'private',
  })
  const pi = makeExt(other)
  const res = await pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  assert.equal(res, undefined)
  const before = wire.sends.length
  await pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '不该发出去' }] } })
  await pi.fire('agent_settled', {})
  assert.equal(wire.sends.length, before, 'nothing sent for a session owned by another channel')
})

setTransportForTest(null)
rmSync(baseRoot, { recursive: true, force: true })

console.log(`\nhooks.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
