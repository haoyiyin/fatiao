// telegram/pi-extension.selfcheck.mjs — PORT B hook contract for pi-extension.js.
//
// Pure node, no network, no pi. The hooks are captured from a fake `pi.on`
// registry, the session/bot lookups are injected deps, and the three senders are
// recording stubs — so every assertion is about WHAT the extension decides to
// send, never about a live Bot API.
//
// Asserted invariants (plan §7.4 + contract §3.5):
//   - the Telegram appendix (and only it) is appended for THIS pack's sessions
//   - the persona comes from the session's OWN bot (two bots, two personas)
//   - the final reply is flushed exactly once, at agent_settled
//   - MEDIA: lines (Chinese / spaced paths) are stripped from the text and sent
//   - artifact.import forwards the file once per run (a duplicate MEDIA is skipped)
//   - send failures are queued in the outbox with the right botId/peerKey
//   - nothing is sent when the channel is off, the bot is disabled, or the bot is
//     missing/deleted (fail-closed)
//   - a path under dataRoot/agent is refused

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CHANNEL_APPENDIX, createPiExtensions } from './pi-extension.js'
import { addBot, getBot } from './bots.js'
import { sessionIdForRoom, writeSession } from './sessionmap.js'
import { peerKeyForChat, roomKey } from './protocol.js'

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

const dataDir = mkdtempSync(join(tmpdir(), 'fatiao-tg-ext-'))
// The run's cwd: relative artifact.import paths resolve against it, exactly as
// they do in the sandbox worker (spawned with cwd = session cwd).
const workDir = mkdtempSync(join(tmpdir(), 'fatiao-tg-cwd-'))
const TOKEN_A = '100000001:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'
const TOKEN_B = '200000002:BBHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'

addBot(dataDir, { label: 'A', secret: { token: TOKEN_A }, persona: 'A 的人设', allowedUserIds: ['1'] })
addBot(dataDir, { label: 'B', secret: { token: TOKEN_B }, persona: 'B 的人设', allowedUserIds: ['2'] })

// sessions: one per bot for the same Telegram user id (777) + a non-channel one
const peerA = peerKeyForChat({ chatType: 'private', chatId: 777 })
const peerB = peerKeyForChat({ chatType: 'private', chatId: 777 })
const sidA = sessionIdForRoom(roomKey('b1', peerA))
const sidB = sessionIdForRoom(roomKey('b2', peerB))
writeSession(dataDir, sidA, { botId: 'b1', peerKey: peerA, chatId: '777', chatType: 'private', messageThreadId: 0 })
writeSession(dataDir, sidB, { botId: 'b2', peerKey: peerB, chatId: '777', chatType: 'private', messageThreadId: 0 })
const sidOther = 'plugin_sess_other_0123456789abcdef'

// ── single long-connection owner (contract §3.9) ──

await check('the agent seat never starts a poller of its own', async () => {
  const src = readFileSync(join(here, 'pi-extension.js'), 'utf8')
  for (const banned of ['getUpdates', 'deleteWebhook', 'backend.js', 'startBot', 'setInterval']) {
    assert.equal(src.includes(banned), false, `pi-extension.js must not reference ${banned}`)
  }
  // …and it sends only through the stateless REST primitives.
  assert.ok(src.includes("from './outbound.js'"), 'the extension reuses outbound.js')
  assert.ok(src.includes('agent_settled'), 'the final reply is flushed on agent_settled')
})

// ── recording stubs ──

const sent = { text: [], file: [] }
const queued = []
const logs = []
let failText = null
let failFile = null
let config = { enabled: true, baseUrl: 'https://api.telegram.test', replyProgress: 'off' }

const deps = {
  sessionmap: { readSession: (dir, sid) => requireSession(dir, sid) },
  bots: { getBot: (dir, id) => getBot(dir, id) },
  outbox: {
    enqueue: (dir, entry) => {
      // Mirrors outbox.enqueueOutbox: an entry without a destination is refused.
      if (!entry.botId || !entry.peerKey) return 0
      queued.push(entry)
      return queued.length
    },
  },
  outbound: {
    sendText: async (args) => {
      if (failText) throw failText
      sent.text.push(args)
    },
    sendMediaFile: async (args) => {
      if (failFile) throw failFile
      sent.file.push(args)
    },
    isDeniedSendPath: (filePath, root) => Boolean(filePath && root && filePath.includes('/agent/')),
  },
}

// sessionmap is a real module; import lazily so the deps object can be defined first.
import { readSession } from './sessionmap.js'
function requireSession(dir, sid) {
  return readSession(dir, sid)
}

// ── hook harness ──

function makeApi(sessionId) {
  return {
    slug: 'telegram-channel',
    sessionId,
    dataDir,
    dataRoot: dirnameOf(dataDir),
    cwd: workDir,
    hostCall: async (name) => {
      if (name === 'getPluginConfig') return { ...config }
      return { ok: true }
    },
    log: (...args) => logs.push(args.map((a) => (a instanceof Error ? a.message : String(a))).join(' ')),
  }
}

function dirnameOf(p) {
  return p.replace(/\/agent\/plugins\/telegram\/data$/, '')
}

function hooksFor(sessionId) {
  const hooks = new Map()
  const pi = { on: (name, fn) => hooks.set(name, fn) }
  createPiExtensions(makeApi(sessionId), deps).agentHooks[0](pi)
  return hooks
}

function reset() {
  sent.text.length = 0
  sent.file.length = 0
  queued.length = 0
  logs.length = 0
  failText = null
  failFile = null
  config = { enabled: true, baseUrl: 'https://api.telegram.test', replyProgress: 'off' }
}

const assistantText = (text) => ({ message: { role: 'assistant', content: [{ type: 'text', text }] } })
const assistantWithTool = (text) => ({
  message: {
    role: 'assistant',
    content: [
      { type: 'text', text },
      { type: 'toolCall', name: 'bash' },
    ],
  },
})

// ── prompt appendix / persona ──

await check('the appendix and the bot persona are appended for this pack sessions', async () => {
  reset()
  const hooks = hooksFor(sidA)
  const out = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(out.systemPrompt.startsWith('BASE\n\nA 的人设'), 'this bot persona is appended')
  assert.ok(out.systemPrompt.endsWith(CHANNEL_APPENDIX))
  assert.ok(!out.systemPrompt.includes('B 的人设'))
})

await check('a second bot gets its own persona (no cross-talk)', async () => {
  reset()
  const hooks = hooksFor(sidB)
  const out = await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(out.systemPrompt.includes('B 的人设'))
  assert.ok(!out.systemPrompt.includes('A 的人设'))
})

await check('a session that is not ours is left untouched', async () => {
  reset()
  const hooks = hooksFor(sidOther)
  assert.equal(await hooks.get('before_agent_start')({ systemPrompt: 'BASE' }), undefined)
  await hooks.get('message_end')(assistantText('不该发'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
  assert.equal(sent.file.length, 0)
})

await check('a session whose bot was deleted sends nothing', async () => {
  reset()
  const sid = sessionIdForRoom(roomKey('gone', peerA))
  writeSession(dataDir, sid, { botId: 'gone', peerKey: peerA, chatId: '777', chatType: 'private' })
  const hooks = hooksFor(sid)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('读不到机器人'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
})

// ── final reply ──

await check('the final reply is sent exactly once, with this bot token and chat', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantWithTool('让我查一下'))
  assert.equal(sent.text.length, 0, 'a tool-carrying turn is not the final answer')
  await hooks.get('message_end')(assistantText('查完了：42'))
  await hooks.get('agent_settled')({})
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '查完了：42')
  assert.equal(sent.text[0].token, TOKEN_A)
  assert.equal(sent.text[0].chatId, '777')
})

await check('the second bot replies with its own token', async () => {
  reset()
  const hooks = hooksFor(sidB)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('B 的回答'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].token, TOKEN_B)
})

await check('a silent run sends nothing', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
})

// ── MEDIA lines ──

await check('MEDIA: lines are stripped from the reply and the file is sent', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('你要的报告：\nMEDIA:/tmp/季度 报告 2026.pdf\n还要别的吗？'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '你要的报告：\n还要别的吗？', 'the MEDIA line is removed, the rest is untouched')
  assert.equal(sent.file.length, 1)
  assert.equal(sent.file[0].filePath, '/tmp/季度 报告 2026.pdf')
  assert.equal(sent.file[0].token, TOKEN_A)
})

await check('a file imported through artifact.import is forwarded once', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_result')({
    toolName: 'artifact_import',
    isError: false,
    input: { path: '/work/slides.html' },
    content: [{ type: 'text', text: '已发卡' }],
  })
  assert.equal(sent.file.length, 1)
  assert.equal(sent.file[0].filePath, '/work/slides.html')
  // A MEDIA line for the same file later in the run must not duplicate it.
  await hooks.get('message_end')(assistantText('好了\nMEDIA:/work/slides.html'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'same path is sent once per run')
})

await check('relative import + absolute MEDIA = one send (dedupe is canonical)', async () => {
  const rel = 'note.md'
  const abs = join(workDir, 'note.md')
  writeFileSync(abs, 'hello', 'utf8')
  const other = join(workDir, 'other.md')
  writeFileSync(other, 'world', 'utf8')

  // 1) transcript shape: artifact.import names a RELATIVE path, the final text
  //    names the same file ABSOLUTE. One file, one send — this is the user bug.
  reset()
  let hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_result')({
    toolName: 'artifact_import',
    isError: false,
    input: { path: rel },
    content: [{ type: 'text', text: '已发卡' }],
  })
  assert.equal(sent.file.length, 1, 'the import is forwarded')
  // The sender gets the RESOLVED path: a relative one would only work when the
  // process cwd happens to be the session cwd (sandbox seat), and the MEDIA
  // rescue for that file is now deduped away.
  assert.equal(isAbsolute(sent.file[0].filePath) && sent.file[0].filePath.endsWith('note.md'), true,
    'the resolved absolute path reaches the sender')
  await hooks.get('message_end')(assistantText(`好了\nMEDIA:${abs}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'relative import + absolute MEDIA must not send twice')

  // 2) the same file imported twice in one run → one send.
  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  for (let i = 0; i < 2; i++) {
    await hooks.get('tool_result')({ toolName: 'artifact_import', isError: false, input: { path: rel }, content: [] })
  }
  assert.equal(sent.file.length, 1, 'a second import of the same file is skipped')

  // 3) two identical MEDIA lines → one send.
  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText(`MEDIA:${abs}\nMEDIA:${abs}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'duplicate MEDIA lines collapse')

  // 4) a genuinely different file still goes out.
  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText(`MEDIA:${abs}\nMEDIA:${other}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 2, 'two different files are two sends')

  // 5) a path that does not exist keeps today's behaviour: the raw path is
  //    attempted once, and dedupe still folds a relative/absolute pair.
  reset()
  hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_result')({ toolName: 'artifact_import', isError: false, input: { path: 'missing.md' }, content: [] })
  await hooks.get('message_end')(assistantText(`MEDIA:${join(workDir, 'missing.md')}`))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 1, 'a nonexistent file is still attempted exactly once')
  assert.equal(isAbsolute(sent.file[0].filePath) && sent.file[0].filePath.endsWith('missing.md'), true,
    'a missing file is still attempted once, from a resolved path')
})

await check('a file under dataRoot/agent is refused', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('MEDIA:/dataRoot/agent/plugins/telegram-channel/config.json'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.file.length, 0)
})

// ── failure lanes ──

await check('a failed text send is queued in the outbox with botId + peerKey', async () => {
  reset()
  failText = Object.assign(new Error('Too Many Requests'), { code: 'E_TG_RATE_LIMITED', remaining: ['后半段'] })
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('前半段\n后半段'))
  await hooks.get('agent_settled')({})
  assert.equal(queued.length, 1)
  assert.deepEqual(queued[0], { botId: 'b1', peerKey: peerA, kind: 'text', text: '后半段' })
})

await check('a failed file send is queued in the outbox', async () => {
  reset()
  failFile = new Error('flood control')
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('MEDIA:/work/a b.pdf'))
  await hooks.get('agent_settled')({})
  assert.equal(queued.length, 1)
  assert.deepEqual(queued[0], { botId: 'b1', peerKey: peerA, kind: 'file', path: '/work/a b.pdf', caption: '' })
})

await check('a piece the outbox refuses is reported, never silently dropped', async () => {
  reset()
  // A session record with a destination but no peerKey (corrupt/legacy shape): the
  // send can still be attempted, so the refusal must be visible in the log.
  const sidNoPeer = sessionIdForRoom(roomKey('b1', 'chat:no-peer-key'))
  writeSession(dataDir, sidNoPeer, { botId: 'b1', chatId: '555', chatType: 'private', messageThreadId: 0 })
  failText = Object.assign(new Error('boom'), { code: 'E_TG_RATE_LIMITED' })
  const hooks = hooksFor(sidNoPeer)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('发不出去的一句'))
  await hooks.get('agent_settled')({})
  assert.equal(queued.length, 0)
  assert.ok(logs.some((l) => l.includes('outbox refused')), 'the refusal is logged, not claimed as queued')
  assert.equal(logs.some((l) => l.includes('queued 1 unsent')), false)
  failText = null
})

// ── off / disabled gates ──

await check('nothing is sent when the channel switch is off', async () => {
  reset()
  config.enabled = false
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantText('应该被吞掉'))
  await hooks.get('agent_settled')({})
  assert.equal(sent.text.length, 0)
  assert.equal(queued.length, 0)
})

await check('nothing is sent when this bot is disabled', async () => {
  reset()
  const { setBotEnabled } = await import('./bots.js')
  setBotEnabled(dataDir, 'b2', false)
  try {
    const hooks = hooksFor(sidB)
    await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
    await hooks.get('message_end')(assistantText('停用的机器人'))
    await hooks.get('agent_settled')({})
    assert.equal(sent.text.length, 0)
  } finally {
    const { updateBot } = await import('./bots.js')
    updateBot(dataDir, 'b2', { enabled: true })
  }
})

// ── progress / denial / todo ──

await check('progress mode "chat" sends one coalesced line per long tool', async () => {
  reset()
  config.replyProgress = 'chat'
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_execution_start')({ toolName: 'bash' })
  await new Promise((r) => setTimeout(r, 30))
  await hooks.get('tool_execution_start')({ toolName: 'web.search' })
  assert.equal(sent.text.length, 1, 'the second line is coalesced within 3s')
  assert.equal(sent.text[0].text, '⚙ bash …')
  await hooks.get('tool_execution_start')({ toolName: 'artifact_import' })
  assert.equal(sent.text.length, 1, 'still coalesced')
})

await check('progress mode "off" stays silent', async () => {
  reset()
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_execution_start')({ toolName: 'bash' })
  await hooks.get('tool_execution_end')({ toolName: 'bash', isError: true, result: 'boom' })
  assert.equal(sent.text.length, 0)
})

await check('a denied tool reports one plain-text line, prefix not doubled', async () => {
  reset()
  config.replyProgress = 'verbose'
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('tool_result')({ toolName: 'bash', isError: true, content: '已被阻止：不在允许范围' })
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '已阻止 bash：不在允许范围', 'the host prefix is stripped, not repeated')
})

await check('verbose mode mirrors narration and tool results', async () => {
  reset()
  config.replyProgress = 'verbose'
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  await hooks.get('message_end')(assistantWithTool('我先读文件'))
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '我先读文件')
  await hooks.get('tool_execution_start')({ toolName: 'bash' })
  await hooks.get('tool_execution_end')({ toolName: 'bash', isError: false, result: 'ok' })
  assert.deepEqual(sent.text.map((s) => s.text), ['我先读文件', '⚙ bash …', '✓ bash'])
})

await check('the todo list line is sent once per run', async () => {
  reset()
  config.replyProgress = 'chat'
  const hooks = hooksFor(sidA)
  await hooks.get('before_agent_start')({ systemPrompt: 'BASE' })
  const result = { toolName: 'plugin_todo_todo', isError: false, details: { tasks: [{ id: 1, status: 'in_progress', subject: '写报告' }] } }
  await hooks.get('tool_result')(result)
  await hooks.get('tool_result')(result)
  assert.equal(sent.text.length, 1)
  assert.equal(sent.text[0].text, '☐ 1/1 写报告')
})

rmSync(dataDir, { recursive: true, force: true })
rmSync(workDir, { recursive: true, force: true })

console.log(`\npi-extension.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
