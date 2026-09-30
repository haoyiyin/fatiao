// hooks.selfcheck.mjs — agent-seat behaviour for hooks.js (PORT B bodies).
//
// Pure node: a temp dataDir holds data/channels/qq/bots.json + the session
// records, the outbound sender is a recording fake. Nothing touches the network
// or the real app.
//
// The harness differs from the old pi-extension.selfcheck: the pack extension
// resolves sessionId → {agent, channel} and calls the channel's hooks with a
// hookCtx; persona and 过程消息 are appended by the pack extension (agent
// record), so this suite asserts the channel's own framing: final-reply flush,
// MEDIA/artifact.import file sends and the one-file-once dedupe, denials, todo
// lines, fail-closed sends and outbox queueing.

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { addBot, botsFileMtime, findBot, readBots, updateBot } from './bots.js'
import { createHooks } from './hooks.js'
import { readSession, writeSession } from './sessionmap.js'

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

const dataDir = mkdtempSync(join(tmpdir(), 'fatiao-qq-hooks-'))
mkdirSync(dataDir, { recursive: true })

const botA = addBot(dataDir, { label: 'A', appId: 'APP-A', appSecret: 'SEC-A' })
const botB = addBot(dataDir, { label: 'B', appId: 'APP-B', appSecret: 'SEC-B' })

const sent = []
const enqueued = []
const drains = []

/** Builds a hooks harness for one session; `config` is the CHANNEL config. */
function makeHarness({ sessionId, config = {}, packConfig = { enabled: true }, deps = {}, progress = 'chat', agent = null, seat = 'inproc' } = {}) {
  const hooks = createHooks({
    channel: 'qq',
    dataDir,
    dataRoot: dataDir,
    readPackConfig: () => packConfig,
    readChannelConfig: () => config,
    drain: () => {
      drains.push(Date.now())
      return Promise.resolve()
    },
    log: () => {},
    bots: { readBots, findBot, botsFileMtime },
    sessionmap: { readSession },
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
  })
  const hookCtx = (event) => ({
    api: { cwd: dataDir, seat },
    session: { sessionId, botId: '' },
    agent,
    progress,
    event,
  })
  return { hooks, hookCtx }
}

const SESSION_A = 'plugin_sess_bot_aaaa'
const SESSION_B = 'plugin_sess_bot_bbbb'
const MSG = { role: 'assistant', content: [{ type: 'text', text: '好的，这就去做。' }] }

writeSession(dataDir, SESSION_A, { sessionId: SESSION_A, botId: botA.id, peerId: 'u:PEER-A', scope: 'c2c', lastMsgId: 'M-A', lastInboundAt: Date.now() })
writeSession(dataDir, SESSION_B, { sessionId: SESSION_B, botId: botB.id, peerId: 'g:GROUP-B', scope: 'group', lastMsgId: 'M-B', lastInboundAt: Date.now() })

// ── scope + fail-closed ──

await check('a non-channel session sends nothing (fail-closed)', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: 'plugin_sess_bot_other' })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.length, 0)
})

await check('a session whose bot was deleted or disabled sends nothing', async () => {
  sent.length = 0
  writeSession(dataDir, 'plugin_sess_bot_ghost', { sessionId: 'plugin_sess_bot_ghost', botId: 'bdead', peerId: 'u:X', scope: 'c2c' })
  const ghost = makeHarness({ sessionId: 'plugin_sess_bot_ghost' })
  await ghost.hooks.beforeAgentStart(ghost.hookCtx({ systemPrompt: 'BASE' }))
  assert.equal(await ghost.hooks.beforeAgentStart(ghost.hookCtx({ systemPrompt: 'BASE' })), undefined)
  await ghost.hooks.agentSettled(ghost.hookCtx({}))
  assert.equal(sent.length, 0)

  updateBot(dataDir, botA.id, { enabled: false })
  const off = makeHarness({ sessionId: SESSION_A })
  assert.equal(await off.hooks.beforeAgentStart(off.hookCtx({ systemPrompt: 'BASE' })), undefined)
  await off.hooks.messageEnd(off.hookCtx({ message: MSG }))
  await off.hooks.agentSettled(off.hookCtx({}))
  assert.equal(sent.length, 0, 'a disabled bot is fail-closed')
  updateBot(dataDir, botA.id, { enabled: true })
})

await check('the channel is silenced when the gateway master switch is off', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, packConfig: { enabled: false } })
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.length, 0)
})

await check('the channel is silenced when its own switch is off', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: false } })
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.length, 0)
})

// ── final reply ──

await check('the final reply is flushed exactly once, at agent_settled', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  assert.equal(sent.length, 0, 'message_end only collects')
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].kind, 'text')
  assert.equal(sent[0].text, '好的，这就去做。')
  assert.equal(sent[0].scope, 'c2c')
  assert.equal(sent[0].peer, 'PEER-A', 'the u:/g: prefix is stripped for the API')
  assert.equal(sent[0].creds.appId, 'APP-A')
  assert.equal(sent[0].creds.appSecret, 'SEC-A')
  assert.equal(sent[0].passive, true, 'the passive window comes from the session record')
  assert.equal(sent[0].msgId, 'M-A')
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.length, 1, 'a second settled event must not resend')
})

await check('an agency with 过程消息 off still gets the final reply', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, progress: 'off' })
  await h.hooks.toolStart(h.hookCtx({ toolName: 'bash' }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.deepEqual(sent.map((s) => s.text), ['好的，这就去做。'])
})

await check('an interim tool-carrying message is not sent in chat mode', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, progress: 'chat' })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '先看一下…' }], toolCalls: [{ id: '1' }] } }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.deepEqual(sent.map((s) => s.text), ['好的，这就去做。'])
})

await check('verbose mode mirrors interim narration', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, progress: 'verbose' })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '先看一下…' }], toolCalls: [{ id: '1' }] } }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.deepEqual(sent.map((s) => s.text), ['先看一下…', '好的，这就去做。'])
})

await check('group sessions keep their scope for outbound', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_B, config: { enabled: true } })
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent[0].scope, 'group')
  assert.equal(sent[0].peer, 'GROUP-B')
  assert.equal(sent[0].creds.appId, 'APP-B')
})

// ── MEDIA: lines and tool results ──

await check('MEDIA: lines are stripped from the text and sent as files', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(
    h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: '报告好了\nMEDIA:/Users/example/我的 文档/report final.pdf\n请查收' }] } }),
  )
  await h.hooks.agentSettled(h.hookCtx({}))
  const text = sent.find((s) => s.kind === 'text')
  assert.equal(text.text, '报告好了\n请查收')
  const file = sent.find((s) => s.kind === 'file')
  assert.equal(file.filePath, '/Users/example/我的 文档/report final.pdf')
  assert.equal(file.maxFileMB, 20)
})

await check('a successful artifact.import forwards the imported file', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.toolResult(
    h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: '/tmp/deck.html' }, content: [{ type: 'text', text: '{"ok":true}' }] }),
  )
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
  let h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: 'note.md' }, content: [] }))
  assert.equal(sent.length, 1, 'the import is forwarded')
  assert.equal(isAbsolute(sent[0].filePath) && sent[0].filePath.endsWith('note.md'), true, 'the resolved absolute path reaches the sender')
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${abs}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'relative import + absolute MEDIA must not send twice')

  // 2) the same file imported twice → one send.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] }))
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] }))
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'a second import is skipped')

  // 3) two identical MEDIA lines → one send; a different file still goes out.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${abs}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.filter((s) => s.kind === 'file').length, 1, 'duplicate MEDIA lines collapse')
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${other}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(sent.filter((s) => s.kind === 'file').length, 2, 'two different files are two sends')

  // 4) a nonexistent path keeps today's behaviour: attempted once, raw path kept.
  sent.length = 0
  h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact_import', isError: false, input: { path: 'missing.md' }, content: [] }))
  await h.hooks.messageEnd(h.hookCtx({ message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${join(dataDir, 'missing.md')}` }] } }))
  await h.hooks.agentSettled(h.hookCtx({}))
  const files = sent.filter((s) => s.kind === 'file')
  assert.equal(files.length, 1, 'a missing file is still attempted exactly once')
  assert.equal(isAbsolute(files[0].filePath) && files[0].filePath.endsWith('missing.md'), true, 'a missing file is attempted once, from a resolved path')
})

await check('denied tools produce one plain-text line, prefix not doubled', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.toolResult(h.hookCtx({ toolName: 'bash', isError: true, content: [{ type: 'text', text: '已被阻止：风险过高' }] }))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].text, '已阻止 bash：风险过高', 'the host prefix is stripped, not repeated')
})

await check('the todo list produces at most one line per run', async () => {
  sent.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  const payload = { toolName: 'plugin_todo_todo', isError: false, content: [{ type: 'text', text: '{"tasks":[{"id":1,"status":"in_progress","subject":"写报告"},{"id":2,"status":"pending","subject":"发邮件"}]}' }] }
  await h.hooks.toolResult(h.hookCtx(payload))
  await h.hooks.toolResult(h.hookCtx(payload))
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
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, deps: failDeps })
  await h.hooks.beforeAgentStart(h.hookCtx({ systemPrompt: 'BASE' }))
  await h.hooks.messageEnd(h.hookCtx({ message: MSG }))
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(enqueued.length, 1)
  assert.equal(enqueued[0].kind, 'text')
  assert.equal(enqueued[0].botId, botA.id, 'the queue entry carries the bot so the drain can resolve credentials')
  assert.equal(enqueued[0].peer, 'u:PEER-A')
  assert.equal(enqueued[0].sessionId, SESSION_A, 'the queue entry carries the session so the drain reads its passive window')
  assert.equal(enqueued[0].text, '后半段')
})

await check('a refused path under dataRoot/agent is never sent', async () => {
  sent.length = 0
  enqueued.length = 0
  const h = makeHarness({
    sessionId: SESSION_A,
    config: { enabled: true },
    deps: {
      outbound: {
        sendText: async (a) => sent.push({ kind: 'text', ...a }),
        sendMediaFile: async (a) => sent.push({ kind: 'file', ...a }),
        isDeniedSendPath: () => true,
        passiveUsable: () => true,
      },
    },
  })
  const ok = await h.hooks.toolResult(h.hookCtx({ toolName: 'artifact.import', isError: false, input: { path: `${dataDir}/bots.json` } }))
  assert.equal(ok, undefined)
  assert.equal(sent.filter((s) => s.kind === 'file').length, 0)
})

await check('agent_settled drains the outbox (retry half of the send path)', async () => {
  drains.length = 0
  const h = makeHarness({ sessionId: SESSION_A, config: { enabled: true } })
  await h.hooks.agentSettled(h.hookCtx({}))
  assert.equal(drains.length, 1, 'the settle hook must drain, or a throttled reply waits for the 60s timer')

  // The sandbox worker must NOT kick the drain: the main process owns the drain
  // timer and the poll loop, and a cross-process kick would race it on the same
  // shared outbox file (duplicate delivery). The reply itself is still sent by
  // the hook in both seats.
  const w = makeHarness({ sessionId: SESSION_A, config: { enabled: true }, seat: 'worker' })
  sent.length = 0
  await w.hooks.messageEnd(w.hookCtx({ message: MSG }))
  await w.hooks.agentSettled(w.hookCtx({}))
  assert.equal(drains.length, 1, 'worker seat does not kick the drain (main timer owns it)')
  assert.equal(sent.length, 1, 'worker seat still flushes the reply itself')
})

await check('the hooks module owns no gateway/timer of its own', async () => {
  const { readFileSync } = await import('node:fs')
  const src = readFileSync(new URL('./hooks.js', import.meta.url), 'utf8')
  for (const banned of ['new WebSocket', 'setInterval', 'setTimeout', 'createServer']) {
    assert.ok(!src.includes(banned), `hooks.js must stay a stateless sender (found ${banned})`)
  }
  assert.ok(!/from\s+'\.\/(qqbot|index)\.js'/.test(src), 'the extension must not import the gateway or the runtime')
})

rmSync(dataDir, { recursive: true, force: true })

console.log(`\nhooks.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
