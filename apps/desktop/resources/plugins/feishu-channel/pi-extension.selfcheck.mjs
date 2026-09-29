// feishu/pi-extension.selfcheck.mjs — agent-seat contract for pi-extension.js.
//
// Fully offline: the PORT B api is a stub, the outbound sender is a recorder, and
// the session/bot files come from a temp dataDir. This is the seat that runs in
// BOTH the main process and the sandbox worker, so the assertions here are about
// routing (which bot answers which session) and about "send exactly once".

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { CHANNEL_APPENDIX, createPiExtensions } from './pi-extension.js'
import { isDeniedSendPath } from './outbound.js'
import { writeSession } from './sessionmap.js'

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

function eq(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: ${JSON.stringify(actual)} !== ${JSON.stringify(expected)}`)
}

// ── temp dataDir with two bots ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-piext-'))
const dataDir = join(root, 'agent', 'plugins', 'feishu-channel', 'data')
mkdirSync(dataDir, { recursive: true })

const bots = {
  version: 1,
  bots: [
    { id: 'bot-a', label: 'A', enabled: true, secret: { appId: 'cli_a', appSecret: 'secret-a' }, persona: '你是A', dmPolicy: 'allowlist', allowedUserIds: ['ou_a'], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 1 },
    { id: 'bot-b', label: 'B', enabled: true, secret: { appId: 'cli_b', appSecret: 'secret-b' }, persona: '你是B', dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 2 },
    { id: 'bot-off', label: 'off', enabled: false, secret: { appId: 'cli_off', appSecret: 'secret-off' }, persona: '你是OFF', dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 3 },
  ],
}
writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(bots, null, 2), 'utf8')

const SESSION_A = 'plugin_sess_feishu_aaaaaaaaaaaaaaaa'
const SESSION_B = 'plugin_sess_feishu_bbbbbbbbbbbbbbbb'
const SESSION_OFF = 'plugin_sess_feishu_cccccccccccccccc'
const SESSION_GROUP = 'plugin_sess_feishu_dddddddddddddddd'
const SESSION_UNKNOWN = 'plugin_sess_feishu_eeeeeeeeeeeeeeee'
const SESSION_GHOST = 'plugin_sess_feishu_ffffffffffffffff'

writeSession(dataDir, SESSION_A, { botId: 'bot-a', peerId: 'chat:oc_a', chatId: 'oc_a', chatType: 'p2p', roomKey: 'bot-a|chat:oc_a' })
writeSession(dataDir, SESSION_B, { botId: 'bot-b', peerId: 'chat:oc_b', chatId: 'oc_b', chatType: 'p2p', roomKey: 'bot-b|chat:oc_b' })
writeSession(dataDir, SESSION_OFF, { botId: 'bot-off', peerId: 'chat:oc_off', chatId: 'oc_off', chatType: 'p2p' })
writeSession(dataDir, SESSION_GROUP, { botId: 'bot-a', peerId: 'chat:oc_grp', chatId: 'oc_grp', chatType: 'group', lastSenderOpenId: 'ou_asked' })
writeSession(dataDir, SESSION_GHOST, { botId: 'bot-gone', peerId: 'chat:oc_g', chatId: 'oc_g', chatType: 'p2p' })

// ── stubs ──

const recordings = { texts: [], files: [], outbox: [], config: { enabled: true, baseUrl: 'https://open.feishu.cn', replyProgress: 'chat' } }

function apiFor(sessionId) {
  return {
    slug: 'feishu-channel',
    dataDir,
    dataRoot: root,
    sessionId,
    cwd: root,
    hostCall: async (name) => {
      if (name === 'getPluginConfig') return { ...recordings.config }
      throw new Error(`unexpected hostCall: ${name}`)
    },
    log: () => {},
  }
}

const deps = {
  outbound: {
    sendText: async (ctx) => {
      recordings.texts.push(ctx)
    },
    sendFile: async (ctx) => {
      recordings.files.push(ctx)
    },
    isDeniedSendPath,
  },
  outbox: {
    enqueue: (dir, entry) => {
      recordings.outbox.push({ dir, entry })
    },
  },
}

function fakePi() {
  const hooks = new Map()
  return {
    on(name, fn) {
      const list = hooks.get(name) || []
      list.push(fn)
      hooks.set(name, list)
    },
    async fire(name, event) {
      const results = []
      for (const fn of hooks.get(name) || []) results.push(await fn(event))
      return results
    },
    names: () => [...hooks.keys()],
  }
}

function wire(sessionId) {
  const api = apiFor(sessionId)
  const pi = fakePi()
  const ext = createPiExtensions(api, deps)
  ext.agentHooks.forEach((fn) => fn(pi))
  return { api, pi }
}

const assistant = (text, { toolCalls = false } = {}) => ({
  message: {
    role: 'assistant',
    content: [{ type: 'text', text }],
    ...(toolCalls ? { toolCalls: [{ id: 't1', name: 'bash' }] } : {}),
  },
})

const reset = () => {
  recordings.texts.length = 0
  recordings.files.length = 0
  recordings.outbox.length = 0
  recordings.config = { enabled: true, baseUrl: 'https://open.feishu.cn', replyProgress: 'chat' }
}

// ── tests ──

await check('hooks registered (PORT B surface)', () => {
  const { pi } = wire(SESSION_A)
  const names = pi.names().sort()
  for (const expected of ['agent_settled', 'before_agent_start', 'message_end', 'tool_execution_end', 'tool_execution_start', 'tool_result']) {
    assert.ok(names.includes(expected), `hook ${expected} registered`)
  }
})

await check('persona is appended per bot and only for channel sessions', async () => {
  const a = wire(SESSION_A)
  const b = wire(SESSION_B)
  const none = wire(SESSION_UNKNOWN)
  const [ra] = await a.pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  const [rb] = await b.pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  const [rn] = await none.pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  eq(ra.systemPrompt, `BASE\n\n你是A\n\n${CHANNEL_APPENDIX}`, 'bot A persona')
  eq(rb.systemPrompt, `BASE\n\n你是B\n\n${CHANNEL_APPENDIX}`, 'bot B persona')
  eq(rn, undefined, 'a session without a record gets nothing')
  assert.ok(!ra.systemPrompt.includes('你是B'), 'no persona bleed')
})

await check('disabled bot and disabled channel both fail closed', async () => {
  const off = wire(SESSION_OFF)
  eq((await off.pi.fire('before_agent_start', { systemPrompt: 'BASE' }))[0], undefined, 'bot disabled')
  recordings.config.enabled = false
  const a = wire(SESSION_A)
  eq((await a.pi.fire('before_agent_start', { systemPrompt: 'BASE' }))[0], undefined, 'channel disabled')
  recordings.config.enabled = true
})

await check('deleted bot → the session stops being a channel session', async () => {
  const ghost = wire(SESSION_GHOST)
  eq((await ghost.pi.fire('before_agent_start', { systemPrompt: 'BASE' }))[0], undefined, 'no persona for a vanished bot')
  await ghost.pi.fire('message_end', assistant('hello'))
  await ghost.pi.fire('agent_settled', {})
  eq(recordings.texts.length, 0, 'nothing sent')
})

await check('the final reply is sent exactly once, with the owning bot credentials', async () => {
  reset()
  const { pi } = wire(SESSION_A)
  await pi.fire('message_end', assistant('先看看…', { toolCalls: true }))
  await pi.fire('message_end', assistant('做完了'))
  await pi.fire('agent_settled', {})
  eq(recordings.texts.length, 1, 'one send')
  const ctx = recordings.texts[0]
  eq(ctx.text, '做完了', 'final text only')
  eq(ctx.chatId, 'oc_a', 'the session chat')
  eq(ctx.appId, 'cli_a', 'bot A credentials')
  eq(ctx.appSecret, 'secret-a', 'bot A secret (never logged, used for the send)')
  eq(ctx.baseUrl, 'https://open.feishu.cn', 'base URL from config')
  await pi.fire('agent_settled', {})
  eq(recordings.texts.length, 1, 'settling twice does not resend')
})

await check('progress lines: one per long tool, coalesced, off when replyProgress=off', async () => {
  reset()
  const { pi } = wire(SESSION_A)
  await pi.fire('tool_execution_start', { toolName: 'bash' })
  eq(recordings.texts.length, 1, 'bash gets a progress line')
  await pi.fire('tool_execution_start', { toolName: 'bash' })
  eq(recordings.texts.length, 1, 'coalesced within 3s')
  await pi.fire('tool_execution_start', { toolName: 'read' })
  eq(recordings.texts.length, 1, 'short tools are silent')
  await pi.fire('tool_execution_end', { toolName: 'bash', isError: true, result: 'boom' })
  eq(recordings.texts.length, 1, 'coalesced again')
  reset()
  recordings.config.replyProgress = 'off'
  const quiet = wire(SESSION_A)
  await quiet.pi.fire('tool_execution_start', { toolName: 'bash' })
  eq(recordings.texts.length, 0, 'off = no progress')
})

await check('verbose mode relays the interim narration', async () => {
  reset()
  recordings.config.replyProgress = 'verbose'
  const { pi } = wire(SESSION_A)
  await pi.fire('message_end', assistant('先看看…', { toolCalls: true }))
  eq(recordings.texts.length, 1, 'narration sent')
  eq(recordings.texts[0].text, '先看看…', 'verbatim')
  await pi.fire('agent_settled', {})
  eq(recordings.texts.length, 1, 'nothing extra at settle')
})

await check('MEDIA: lines are stripped from the text and sent as files', async () => {
  reset()
  const { pi } = wire(SESSION_A)
  await pi.fire('message_end', assistant('结果如下\nMEDIA:/tmp/我的 文件.pptx'))
  await pi.fire('agent_settled', {})
  eq(recordings.texts.length, 1, 'one text')
  eq(recordings.texts[0].text, '结果如下', 'directive removed from the reply')
  eq(recordings.files.length, 1, 'one file')
  eq(recordings.files[0].filePath, '/tmp/我的 文件.pptx', 'path with spaces and CJK preserved')
  eq(recordings.files[0].appId, 'cli_a', 'same bot')
})

await check('artifact.import success sends the file (product delivery path)', async () => {
  reset()
  const { pi } = wire(SESSION_B)
  await pi.fire('tool_result', { toolName: 'artifact_import', input: { path: '/tmp/deck.html' } })
  eq(recordings.files.length, 1, 'file forwarded')
  eq(recordings.files[0].filePath, '/tmp/deck.html', 'path')
  eq(recordings.files[0].appId, 'cli_b', 'bot B credentials')
})

await check('relative import + absolute MEDIA = one send (canonical dedupe)', async () => {
  const abs = join(root, 'note.md')
  const other = join(root, 'other.md')
  writeFileSync(abs, 'hello', 'utf8')
  writeFileSync(other, 'world', 'utf8')

  // 1) transcript shape: import names `note.md`, the final text names it absolute.
  reset()
  let { pi } = wire(SESSION_A)
  await pi.fire('tool_result', { toolName: 'artifact_import', input: { path: 'note.md' } })
  eq(recordings.files.length, 1, 'the import is forwarded')
  const sentPath = recordings.files[0].filePath
  eq(isAbsolute(sentPath) && sentPath.endsWith('note.md'), true, 'the resolved absolute path reaches the sender')
  await pi.fire('message_end', assistant(`好了\nMEDIA:${abs}`))
  await pi.fire('agent_settled', {})
  eq(recordings.files.length, 1, 'relative import + absolute MEDIA must not send twice')

  // 2) the same file imported twice → one send.
  reset()
  pi = wire(SESSION_A).pi
  await pi.fire('tool_result', { toolName: 'artifact_import', input: { path: abs } })
  await pi.fire('tool_result', { toolName: 'artifact_import', input: { path: abs } })
  eq(recordings.files.length, 1, 'a second import is skipped')

  // 3) two identical MEDIA lines → one send; a different file still goes out.
  reset()
  pi = wire(SESSION_A).pi
  await pi.fire('message_end', assistant(`MEDIA:${abs}\nMEDIA:${abs}`))
  await pi.fire('agent_settled', {})
  eq(recordings.files.length, 1, 'duplicate MEDIA lines collapse')
  reset()
  pi = wire(SESSION_A).pi
  await pi.fire('message_end', assistant(`MEDIA:${abs}\nMEDIA:${other}`))
  await pi.fire('agent_settled', {})
  eq(recordings.files.length, 2, 'two different files are two sends')

  // 4) a nonexistent path keeps today's behaviour: attempted once, raw path kept.
  reset()
  pi = wire(SESSION_A).pi
  await pi.fire('tool_result', { toolName: 'artifact_import', input: { path: 'missing.md' } })
  await pi.fire('message_end', assistant(`MEDIA:${join(root, 'missing.md')}`))
  await pi.fire('agent_settled', {})
  eq(recordings.files.length, 1, 'a missing file is still attempted exactly once')
  const missingPath = recordings.files[0].filePath
  eq(isAbsolute(missingPath) && missingPath.endsWith('missing.md'), true, 'a missing file is attempted once, from a resolved path')
})

await check('files under dataRoot/agent are refused (never leave the machine)', async () => {
  reset()
  const secret = join(root, 'agent', 'plugins', 'feishu-channel', 'data', 'bots.json')
  const { pi } = wire(SESSION_A)
  await pi.fire('tool_result', { toolName: 'artifact.import', input: { path: secret } })
  eq(recordings.files.length, 0, 'not sent')
  eq(recordings.outbox.length, 0, 'not queued either')
})

await check('a failed send lands in the outbox with its bot + chat', async () => {
  reset()
  const thrower = (withRemaining) => ({
    ...deps,
    outbound: {
      ...deps.outbound,
      sendText: async () => {
        const err = new Error('飞书限流（HTTP 429）')
        err.code = 'E_FEISHU_RATE_LIMIT'
        if (withRemaining) err.remaining = ['前半', '后半']
        throw err
      },
    },
  })
  const failing = thrower(false)
  const api = apiFor(SESSION_A)
  const pi = fakePi()
  createPiExtensions(api, failing).agentHooks.forEach((fn) => fn(pi))
  await pi.fire('message_end', assistant('一句话'))
  await pi.fire('agent_settled', {})
  eq(recordings.outbox.length, 1, 'queued whole (the error carried no per-chunk list)')
  eq(recordings.outbox[0].entry.botId, 'bot-a', 'bot id recorded')
  eq(recordings.outbox[0].entry.chatId, 'oc_a', 'chat recorded')

  recordings.outbox.length = 0
  const api2 = apiFor(SESSION_GROUP)
  const pi2 = fakePi()
  createPiExtensions(api2, thrower(true)).agentHooks.forEach((fn) => fn(pi2))
  await pi2.fire('message_end', assistant('一句话'))
  await pi2.fire('agent_settled', {})
  eq(recordings.outbox.length, 2, 'the per-chunk list is queued')
  eq(recordings.outbox.map((o) => o.entry.text), ['前半', '后半'], 'unsent chunks only')
  eq(recordings.outbox[0].entry.atOpenId, 'ou_asked', 'the group mention target travels with the chunk')
})

await check('group replies @ the person who asked', async () => {
  reset()
  const { pi } = wire(SESSION_GROUP)
  await pi.fire('message_end', assistant('在呢'))
  await pi.fire('agent_settled', {})
  eq(recordings.texts.length, 1, 'sent')
  assert.ok(recordings.texts[0].text.startsWith('<at user_id="ou_asked"></at> '), `mention prefix (${recordings.texts[0].text})`)
  assert.ok(recordings.texts[0].text.endsWith('在呢'), 'text preserved')
})

await check('denial lines are reported once, prefix not doubled', async () => {
  reset()
  const { pi } = wire(SESSION_A)
  await pi.fire('tool_result', { toolName: 'bash', isError: true, content: '已被阻止：越权' })
  eq(recordings.texts.length, 1, 'one line')
  eq(recordings.texts[0].text, '已阻止 bash：越权', 'the host prefix is stripped, not repeated')
  await pi.fire('tool_execution_end', { toolName: 'bash', isError: true, result: '已被阻止：越权' })
  eq(recordings.texts.length, 1, 'tool_execution_end does not duplicate it')
})

await check('todo results produce one current-item line per run', async () => {
  reset()
  const { pi } = wire(SESSION_A)
  const details = { details: { tasks: [{ id: 1, status: 'done', subject: '第一步' }, { id: 2, status: 'in_progress', subject: '第二步' }] } }
  await pi.fire('tool_result', { toolName: 'plugin_todo_todo', ...details })
  await pi.fire('tool_result', { toolName: 'plugin_todo_todo', ...details })
  eq(recordings.texts.length, 1, 'one line per run')
  assert.ok(recordings.texts[0].text.includes('第二步'), 'the in-progress item')
})

rmSync(root, { recursive: true, force: true })

console.log(`\npi-extension.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
