// qq/pi-extension.selfcheck.mjs — agent-seat behaviour for pi-extension.js.
//
// Pure node: a fake `pi` records the registered hooks, a fake outbound records
// every send, a temp dataDir holds data/bots.json + the session files. Nothing
// touches the network or the real app.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { addBot, botCreds, botReady, botsFileMtime, findBot, readBots, updateBot } from './bots.js'
import { readSession, writeSession } from './sessionmap.js'
import { createPiExtensions } from './pi-extension.js'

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

const dataDir = mkdtempSync(join(tmpdir(), 'fatiao-qq-ext-'))
mkdirSync(dataDir, { recursive: true })

const botA = addBot(dataDir, { label: 'A', appId: 'APP-A', appSecret: 'SEC-A', persona: '你是 A 助手。' })
const botB = addBot(dataDir, { label: 'B', appId: 'APP-B', appSecret: 'SEC-B', persona: '你是 B 助手。' })

function makePi() {
  const hooks = {}
  return {
    hooks,
    on(name, fn) {
      if (!hooks[name]) hooks[name] = []
      hooks[name].push(fn)
    },
  }
}

const sent = []
const enqueued = []

function makeHarness({ sessionId, config = {}, deps = {} } = {}) {
  const pi = makePi()
  const api = {
    slug: 'qq-channel',
    sessionId,
    dataDir,
    dataRoot: dataDir,
    cwd: dataDir,
    hostCall: async (name) => (name === 'getPluginConfig' ? config : {}),
    log: () => {},
  }
  const d = {
    sessionmap: { readSession: (dir, id) => readSession(dir, id) },
    bots: realBots,
    outbound: {
      sendText: async (args) => {
        sent.push({ kind: 'text', ...args })
        return { sent: 1 }
      },
      sendMediaFile: async (args) => {
        sent.push({ kind: 'file', ...args })
        return { kind: 'media' }
      },
      isDeniedSendPath: () => false,
      passiveUsable: () => true,
    },
    outbox: { enqueue: (_dir, entry) => enqueued.push(entry) },
    ...deps,
  }
  const ext = createPiExtensions(api, d)
  ext.agentHooks[0](pi)
  return { pi, api, hooks: pi.hooks }
}

// The bot store helpers the extension would use in production.
const realBots = {
  readBots,
  findBot,
  botCreds,
  botReady,
  botsFileMtime,
}

const SESSION_A = 'plugin_sess_qq_aaaa'
const SESSION_B = 'plugin_sess_qq_bbbb'
const MSG = { role: 'assistant', content: [{ type: 'text', text: '好的，这就去做。' }] }

writeSession(dataDir, SESSION_A, { sessionId: SESSION_A, botId: botA.id, peerId: 'u:PEER-A', scope: 'c2c', lastMsgId: 'M-A', lastInboundAt: Date.now() })
writeSession(dataDir, SESSION_B, { sessionId: SESSION_B, botId: botB.id, peerId: 'g:GROUP-B', scope: 'group', lastMsgId: 'M-B', lastInboundAt: Date.now() })

// ── persona scope ──

await check('persona is appended for the session’s own bot only', async () => {
  sent.length = 0
  const a = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  const ra = await a.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  assert.ok(ra.systemPrompt.startsWith('BASE\n\n你是 A 助手。'))
  assert.ok(ra.systemPrompt.includes('你在 QQ 里和用户对话'))
  const b = makeHarness({ sessionId: SESSION_B, config: { enabled: true } })
  const rb = await b.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  assert.ok(rb.systemPrompt.includes('你是 B 助手。'))
  assert.ok(!rb.systemPrompt.includes('你是 A 助手。'), 'bot A’s persona must never leak into bot B')
})

await check('a non-channel session gets no prompt changes', async () => {
  const h = makeHarness({ sessionId: 'plugin_sess_other' })
  assert.equal(await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' }), undefined)
})

await check('the extension owns no connection, timer or socket of its own', () => {
  // Shared plan §3.9: the backend is the ONLY long-connection owner. A second
  // gateway/poller from this seat would double-deliver every event.
  const src = readFileSync(new URL('./pi-extension.js', import.meta.url), 'utf8')
  for (const banned of ['new WebSocket', 'setInterval', 'setTimeout', 'EventSource', 'createServer', 'qqbot.js']) {
    assert.ok(!src.includes(banned), `pi-extension.js must stay a stateless REST sender (found ${banned})`)
  }
  assert.ok(!/from\s+'\.\/(qqbot|backend)\.js'/.test(src), 'the extension must not import the gateway or the backend')
})

await check('a session whose bot was deleted or disabled sends nothing', async () => {
  const ghost = makeHarness({ sessionId: 'plugin_sess_qq_ghost' })
  writeSession(dataDir, 'plugin_sess_qq_ghost', { sessionId: 'plugin_sess_qq_ghost', botId: 'bdead', peerId: 'u:X', scope: 'c2c' })
  assert.equal(await ghost.hooks.before_agent_start[0]({ systemPrompt: 'BASE' }), undefined)
  await ghost.hooks.agent_settled[0]()
  assert.equal(sent.length, 0)

  updateBot(dataDir, botA.id, { enabled: false })
  const off = makeHarness({ sessionId: SESSION_A })
  assert.equal(await off.hooks.before_agent_start[0]({ systemPrompt: 'BASE' }), undefined)
  await off.hooks.message_end[0]({ message: MSG })
  await off.hooks.agent_settled[0]()
  assert.equal(sent.length, 0, 'a disabled bot is fail-closed')
  updateBot(dataDir, botA.id, { enabled: true })
})

// ── final reply ──

await check('the final reply is flushed exactly once, at agent_settled', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: MSG })
  assert.equal(sent.length, 0, 'message_end only collects')
  await h.hooks.agent_settled[0]()
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'text')
  assert.equal(sent[0].text, '好的，这就去做。')
  assert.equal(sent[0].scope, 'c2c')
  assert.equal(sent[0].peer, 'PEER-A', 'the u:/g: prefix is stripped for the API')
  assert.equal(sent[0].creds.appId, 'APP-A')
  assert.equal(sent[0].creds.appSecret, 'SEC-A')
  await h.hooks.agent_settled[0]()
  assert.equal(sent.length, 1, 'a second settled event must not resend')
})

await check('an interim tool-carrying message is not sent in chat mode', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: '先看一下…' }], toolCalls: [{ id: '1' }] } })
  await h.hooks.message_end[0]({ message: MSG })
  await h.hooks.agent_settled[0]()
  assert.deepEqual(sent.map((s) => s.text), ['好的，这就去做。'])
})

await check('verbose mode mirrors interim narration', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'verbose' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: '先看一下…' }], toolCalls: [{ id: '1' }] } })
  await h.hooks.message_end[0]({ message: MSG })
  await h.hooks.agent_settled[0]()
  assert.deepEqual(sent.map((s) => s.text), ['先看一下…', '好的，这就去做。'])
})

await check('group sessions keep their scope for outbound', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_B, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: MSG })
  await h.hooks.agent_settled[0]()
  assert.equal(sent[0].scope, 'group')
  assert.equal(sent[0].peer, 'GROUP-B')
  assert.equal(sent[0].creds.appId, 'APP-B')
})

await check('the channel is silenced when the global switch is off', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: false } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: MSG })
  await h.hooks.agent_settled[0]()
  assert.equal(sent.length, 0)
})

// ── MEDIA: lines and tool results ──

await check('MEDIA: lines are stripped from the text and sent as files', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({
    message: { role: 'assistant', content: [{ type: 'text', text: '报告好了\nMEDIA:/Users/example/我的 文档/report final.pdf\n请查收' }] },
  })
  await h.hooks.agent_settled[0]()
  const text = sent.find((s) => s.kind === 'text')
  assert.equal(text.text, '报告好了\n请查收')
  const file = sent.find((s) => s.kind === 'file')
  assert.equal(file.filePath, '/Users/example/我的 文档/report final.pdf')
  assert.equal(file.maxFileMB, 20)
})

await check('a successful artifact.import forwards the imported file', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.tool_result[0]({
    toolName: 'artifact_import',
    isError: false,
    input: { path: '/tmp/deck.html' },
    content: [{ type: 'text', text: '{"ok":true}' }],
  })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'file')
  assert.equal(sent[0].filePath, '/tmp/deck.html')
})

await check('relative import + absolute MEDIA = one send (canonical dedupe)', async () => {
  const abs = join(dataDir, 'note.md')
  const other = join(dataDir, 'other.md')
  writeFileSync(abs, 'hello', 'utf8')
  writeFileSync(other, 'world', 'utf8')

  // 1) transcript shape: import names `note.md`, the final text names it absolute.
  sent.length = 0
  let h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.tool_result[0]({ toolName: 'artifact_import', isError: false, input: { path: 'note.md' }, content: [] })
  assert.equal(sent.length, 1, 'the import is forwarded')
  assert.equal(isAbsolute(sent[0].filePath) && sent[0].filePath.endsWith('note.md'), true,
    'the resolved absolute path reaches the sender')
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${abs}` }] } })
  await h.hooks.agent_settled[0]()
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'relative import + absolute MEDIA must not send twice')

  // 2) the same file imported twice → one send.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.tool_result[0]({ toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] })
  await h.hooks.tool_result[0]({ toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] })
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'a second import is skipped')

  // 3) two identical MEDIA lines → one send; a different file still goes out.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${abs}` }] } })
  await h.hooks.agent_settled[0]()
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'duplicate MEDIA lines collapse')
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${other}` }] } })
  await h.hooks.agent_settled[0]()
  assert.equal(sent.filter((s) => s.kind === 'file').length, 2, 'two different files are two sends')

  // 4) a nonexistent path keeps today's behaviour: attempted once, raw path kept.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  await h.hooks.tool_result[0]({ toolName: 'artifact_import', isError: false, input: { path: 'missing.md' }, content: [] })
  await h.hooks.message_end[0]({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${join(dataDir, 'missing.md')}` }] } })
  await h.hooks.agent_settled[0]()
  const files = sent.filter((s) => s.kind === 'file')
  assert.equal(files.length, 1, 'a missing file is still attempted exactly once')
  assert.equal(isAbsolute(files[0].filePath) && files[0].filePath.endsWith('missing.md'), true,
    'a missing file is attempted once, from a resolved path')
})

await check('denied tools produce one plain-text line, prefix not doubled', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.tool_result[0]({ toolName: 'bash', isError: true, content: [{ type: 'text', text: '已被阻止：风险过高' }] })
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, '已阻止 bash：风险过高', 'the host prefix is stripped, not repeated')
})

await check('the todo list produces at most one line per run', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' } })
  await h.hooks.before_agent_start[0]({ systemPrompt: 'BASE' })
  const payload = { toolName: 'plugin_todo_todo', isError: false, content: [{ type: 'text', text: '{"tasks":[{"id":1,"status":"in_progress","subject":"写报告"},{"id":2,"status":"pending","subject":"发邮件"}]}' }] }
  await h.hooks.tool_result[0](payload)
  await h.hooks.tool_result[0](payload)
  assert.equal(sent.length, 1)
  assert.ok(sent[0].text.includes('写报告'))
})

// ── failure path ──

await check('a failed send is queued for the backend to retry', async () => {
  sent.length = 0
  enqueued.length = 0
  const failDeps = {
    outbound: {
      sendText: async () => {
        const e = new Error('QQ 发送频率受限')
        e.code = 'rate-limit'
        e.remaining = ['后半段']
        throw e
      },
      sendMediaFile: async () => {
        throw new Error('rate limited')
      },
      isDeniedSendPath: () => false,
      passiveUsable: () => true,
    },
  }
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true, replyProgress: 'chat' }, deps: failDeps })
  await h.hooks.agent_settled[0]()
  // The settled hook had no collected text, so drive the text path explicitly.
  await h.hooks.message_end[0]({ message: MSG })
  await h.hooks.agent_settled[0]()
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].kind, 'text')
  assert.equal(enqueued[0].botId, botA.id, 'the queue entry carries the bot so the drain can resolve credentials')
  assert.equal(enqueued[0].peer, 'u:PEER-A')
  assert.equal(enqueued[0].text, '后半段')
})

await check('a refused path under dataRoot/agent is never sent', async () => {
  sent.length = 0
  enqueued.length = 0
  const h = makeHarness({
    sessionId: SESSION_A,
    config: { enabled: true, replyProgress: 'chat' },
    deps: {
      outbound: {
        sendText: async (a) => sent.push({ kind: 'text', ...a }),
        sendMediaFile: async (a) => sent.push({ kind: 'file', ...a }),
        isDeniedSendPath: () => true,
        passiveUsable: () => true,
      },
    },
  })
  const ok = await h.hooks.tool_result[0]({
    toolName: 'artifact.import',
    isError: false,
    input: { path: `${dataDir}/bots.json` },
  })
  assert.equal(ok, undefined)
  assert.equal(sent.filter((s) => s.kind === 'file').length, 0)
})

rmSync(dataDir, { recursive: true, force: true })

console.log(`\npi-extension.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
