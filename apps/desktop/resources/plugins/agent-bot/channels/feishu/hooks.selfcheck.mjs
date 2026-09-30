// channels/feishu/hooks.selfcheck.mjs — PORT B contract for this channel.
//
// Ported from the standalone pack's extension.selfcheck.mjs. The harness
// changed with the adapter shape: the hooks now receive a hookCtx
// ({ api, session, agent, event, progress }) and the sender/outbox/session seams
// are injected into createHooks(host). The pack's own extension (base prompt +
// agent persona + progress rules + this channel's appendix) is exercised through
// createExtensions with the REAL feishu module, which is where the persona-from-
// agent assertion (not the old per-bot field) belongs.
//
// Fully offline: the outbound sender records into an array, the outbox is a
// recorder, the bot store + session records are temp files.
//
// Asserted invariants:
//   - the hook surface exists; nothing is sent unless pack + channel + bot are on
//   - the final reply is flushed exactly once, with the owning bot's credentials
//   - 过程消息 gating reads the AGENT record (hookCtx.progress), not a bot field
//   - MEDIA: lines are stripped and sent as files; artifact.import sends the file
//   - one file once: relative import + absolute MEDIA collapse (filekey dedupe)
//   - group replies @ the asker; denials / todo lines are one-liners
//   - a failed send lands in the outbox with bot + chat (and the group mention)
//   - dataRoot/agent paths never leave the machine
//   - the pack extension assembles base + agent persona + agent progress + the
//     channel appendix for a channel session, and nothing for an unknown session

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { CHANNEL_APPENDIX, createHooks } from './hooks.js'
import { isDeniedSendPath } from './outbound.js'
import { writeSession } from './sessionmap.js'
import { addAgent, updateAgent } from '../../agents.js'
import { bind } from '../../bindings.js'
import { createExtensions, PROGRESS_RULES, memoryAppendix } from '../../extension.js'
import { newSessionId, rememberSessionContext, roomKeyFor } from '../../sessionmap-core.js'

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

// ── temp dataRoot / pack data / channel data ──

const root = mkdtempSync(join(tmpdir(), 'fatiao-feishu-hooks-'))
const packDir = join(root, 'agent', 'plugins', 'agent-bot')
const packData = join(packDir, 'data')
const dataDir = join(packData, 'channels', 'feishu')
mkdirSync(dataDir, { recursive: true })

const bots = {
  version: 1,
  bots: [
    { id: 'bot-a', label: 'A', enabled: true, brand: 'feishu', secret: { appId: 'cli_a', appSecret: 'secret-a' }, dmPolicy: 'allowlist', allowedUserIds: ['ou_a'], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 1 },
    { id: 'bot-b', label: 'B', enabled: true, brand: 'lark', secret: { appId: 'cli_b', appSecret: 'secret-b' }, dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 2 },
    { id: 'bot-off', label: 'off', enabled: false, brand: 'feishu', secret: { appId: 'cli_off', appSecret: 'secret-off' }, dmPolicy: 'open', allowedUserIds: [], groupPolicy: 'mention', chunkChars: 4000, chunkDelayMs: 1200, maxFileMB: 25, createdAt: 3 },
  ],
}
writeFileSync(join(dataDir, 'bots.json'), JSON.stringify(bots, null, 2), 'utf8')

const SID_A = 'plugin_sess_bot_aaaaaaaaaaaaaaaa'
const SID_B = 'plugin_sess_bot_bbbbbbbbbbbbbbbb'
const SID_OFF = 'plugin_sess_bot_cccccccccccccccc'
const SID_GROUP = 'plugin_sess_bot_dddddddddddddddd'
const SID_UNKNOWN = 'plugin_sess_bot_eeeeeeeeeeeeeeee'
const SID_GHOST = 'plugin_sess_bot_ffffffffffffffff'

writeSession(dataDir, SID_A, { botId: 'bot-a', peerId: 'chat:oc_a', chatId: 'oc_a', chatType: 'p2p' })
writeSession(dataDir, SID_B, { botId: 'bot-b', peerId: 'chat:oc_b', chatId: 'oc_b', chatType: 'p2p' })
writeSession(dataDir, SID_OFF, { botId: 'bot-off', peerId: 'chat:oc_off', chatId: 'oc_off', chatType: 'p2p' })
writeSession(dataDir, SID_GROUP, { botId: 'bot-a', peerId: 'chat:oc_grp', chatId: 'oc_grp', chatType: 'group', lastSenderOpenId: 'ou_asked' })
writeSession(dataDir, SID_GHOST, { botId: 'bot-gone', peerId: 'chat:oc_g', chatId: 'oc_g', chatType: 'p2p' })

// ── stubs ──

const recordings = {
  texts: [],
  files: [],
  outbox: [],
  packEnabled: true,
  channelEnabled: true,
}

const outbound = {
  sendText: async (ctx) => {
    recordings.texts.push(ctx)
  },
  sendFile: async (ctx) => {
    recordings.files.push(ctx)
  },
  isDeniedSendPath,
}

const outbox = {
  enqueue: (dir, entry) => {
    recordings.outbox.push({ dir, entry })
    return recordings.outbox.length
  },
}

function makeHooks(overrides = {}) {
  return createHooks({
    dataRoot: root,
    dataDir,
    readPackConfig: () => ({ enabled: recordings.packEnabled }),
    readChannelConfig: () => ({ enabled: recordings.channelEnabled }),
    log: () => {},
    outbound,
    outbox,
    ...overrides,
  })
}

/** The hookCtx the pack's extension builds. */
function ctxFor(sessionId, event, { progress = 'chat' } = {}) {
  const thread = { botId: '', chatId: '', peerKey: '', chatType: 'p2p' }
  const threads = {
    [SID_A]: { botId: 'bot-a', chatId: 'oc_a', peerKey: 'chat:oc_a', chatType: 'p2p' },
    [SID_B]: { botId: 'bot-b', chatId: 'oc_b', peerKey: 'chat:oc_b', chatType: 'p2p' },
    [SID_OFF]: { botId: 'bot-off', chatId: 'oc_off', peerKey: 'chat:oc_off', chatType: 'p2p' },
    [SID_GROUP]: { botId: 'bot-a', chatId: 'oc_grp', peerKey: 'chat:oc_grp', chatType: 'group' },
    [SID_GHOST]: { botId: 'bot-gone', chatId: 'oc_g', peerKey: 'chat:oc_g', chatType: 'p2p' },
  }
  Object.assign(thread, threads[sessionId] || {})
  return {
    api: { cwd: root, dataDir, dataRoot: root, sessionId },
    session: { sessionId, ...thread },
    agent: { id: 'a1', name: '助手', replyProgress: progress },
    progress,
    event,
  }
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
  recordings.packEnabled = true
  recordings.channelEnabled = true
}

// ── tests ──

await check('hook surface: beforeAgentStart / messageEnd / toolStart / toolEnd / toolResult / agentSettled', () => {
  const hooks = makeHooks()
  for (const name of ['beforeAgentStart', 'messageEnd', 'toolStart', 'toolEnd', 'toolResult', 'agentSettled']) {
    assert.equal(typeof hooks[name], 'function', `hook ${name}`)
  }
})

await check('the final reply is sent exactly once, with the owning bot credentials', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_A, assistant('先看看…', { toolCalls: true })))
  await hooks.messageEnd(ctxFor(SID_A, assistant('做完了')))
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.texts.length, 1, 'one send (interim tool-turn narration stays quiet at chat level)')
  const c = recordings.texts[0]
  eq(c.text, '做完了', 'final text only')
  eq(c.chatId, 'oc_a', 'the session chat')
  eq(c.appId, 'cli_a', 'bot A credentials')
  eq(c.appSecret, 'secret-a', 'bot A secret (used for the send)')
  eq(c.baseUrl, 'https://open.feishu.cn', 'base URL from the bot brand')
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.texts.length, 1, 'settling twice does not resend')
})

await check('a lark bot sends through the lark host', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_B, assistant('hi')))
  await hooks.agentSettled(ctxFor(SID_B, {}))
  eq(recordings.texts.length, 1, 'sent')
  eq(recordings.texts[0].baseUrl, 'https://open.larksuite.com', 'brand → host')
})

await check('disabled bot / channel / gateway all fail closed', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_OFF, assistant('hi')))
  await hooks.agentSettled(ctxFor(SID_OFF, {}))
  eq(recordings.texts.length, 0, 'bot disabled')
  eq(await hooks.beforeAgentStart(ctxFor(SID_OFF, {})), undefined, 'no prompt work either')

  recordings.channelEnabled = false
  const offChannel = makeHooks()
  await offChannel.messageEnd(ctxFor(SID_A, assistant('hi')))
  await offChannel.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.texts.length, 0, 'channel off')

  recordings.channelEnabled = true
  recordings.packEnabled = false
  const offPack = makeHooks()
  await offPack.messageEnd(ctxFor(SID_A, assistant('hi')))
  await offPack.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.texts.length, 0, 'gateway off')
})

await check('a vanished bot stops being a channel session', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_GHOST, assistant('hello')))
  await hooks.agentSettled(ctxFor(SID_GHOST, {}))
  eq(recordings.texts.length, 0, 'nothing sent')
})

await check('过程消息 comes from the AGENT record: off/chat/verbose', async () => {
  reset()
  const chat = makeHooks()
  await chat.toolStart(ctxFor(SID_A, { toolName: 'bash' }))
  eq(recordings.texts.length, 1, 'chat: a long tool gets a progress line')
  await chat.toolStart(ctxFor(SID_A, { toolName: 'bash' }))
  eq(recordings.texts.length, 1, 'coalesced within 3s')

  reset()
  const off = makeHooks()
  const offCtx = (event) => ctxFor(SID_A, event, { progress: 'off' })
  await off.toolStart(offCtx({ toolName: 'bash' }))
  await off.toolEnd(offCtx({ toolName: 'bash', isError: true, result: 'boom' }))
  await off.messageEnd(offCtx(assistant('先看看…', { toolCalls: true })))
  eq(recordings.texts.length, 0, 'off: no progress, no narration')

  reset()
  const verbose = makeHooks()
  await verbose.toolStart(ctxFor(SID_A, { toolName: 'read' }, { progress: 'verbose' }))
  eq(recordings.texts.length, 1, 'verbose: even short tools report')
  await verbose.messageEnd(ctxFor(SID_A, assistant('先看看…', { toolCalls: true }), { progress: 'verbose' }))
  eq(recordings.texts.length, 2, 'verbose: interim narration relayed')
  eq(recordings.texts[1].text, '先看看…', 'verbatim')
})

await check('MEDIA: lines are stripped from the text and sent as files', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_A, assistant('结果如下\nMEDIA:/tmp/我的 文件.pptx')))
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.texts.length, 1, 'one text')
  eq(recordings.texts[0].text, '结果如下', 'directive removed from the reply')
  eq(recordings.files.length, 1, 'one file')
  eq(recordings.files[0].filePath, '/tmp/我的 文件.pptx', 'path with spaces and CJK preserved')
  eq(recordings.files[0].appId, 'cli_a', 'same bot')
})

await check('artifact.import success sends the file (product delivery path)', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.toolResult(ctxFor(SID_B, { toolName: 'artifact_import', input: { path: '/tmp/deck.html' } }))
  eq(recordings.files.length, 1, 'file forwarded')
  eq(recordings.files[0].filePath, '/tmp/deck.html', 'path')
  eq(recordings.files[0].appId, 'cli_b', 'bot B credentials')
})

await check('relative import + absolute MEDIA = one send (filekey dedupe)', async () => {
  const abs = join(root, 'note.md')
  const other = join(root, 'other.md')
  writeFileSync(abs, 'hello', 'utf8')
  writeFileSync(other, 'world', 'utf8')

  reset()
  let hooks = makeHooks()
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'artifact_import', input: { path: 'note.md' } }))
  eq(recordings.files.length, 1, 'the import is forwarded')
  const sentPath = recordings.files[0].filePath
  eq(isAbsolute(sentPath) && sentPath.endsWith('note.md'), true, 'the resolved absolute path reaches the sender')
  await hooks.messageEnd(ctxFor(SID_A, assistant(`好了\nMEDIA:${abs}`)))
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.files.length, 1, 'relative import + absolute MEDIA must not send twice')

  reset()
  hooks = makeHooks()
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'artifact_import', input: { path: abs } }))
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'artifact_import', input: { path: abs } }))
  eq(recordings.files.length, 1, 'a second import is skipped')

  reset()
  hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_A, assistant(`MEDIA:${abs}\nMEDIA:${abs}`)))
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.files.length, 1, 'duplicate MEDIA lines collapse')

  reset()
  hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_A, assistant(`MEDIA:${abs}\nMEDIA:${other}`)))
  await hooks.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.files.length, 2, 'two different files are two sends')
})

await check('files under dataRoot/agent are refused (never leave the machine)', async () => {
  reset()
  const secret = join(root, 'agent', 'plugins', 'agent-bot', 'data', 'channels', 'feishu', 'bots.json')
  const hooks = makeHooks()
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'artifact.import', input: { path: secret } }))
  eq(recordings.files.length, 0, 'not sent')
  eq(recordings.outbox.length, 0, 'not queued either')
})

await check('a failed send lands in the outbox with its bot + chat', async () => {
  reset()
  const thrower = (withRemaining) =>
    makeHooks({
      outbound: {
        ...outbound,
        sendText: async () => {
          const err = new Error('飞书限流（HTTP 429）')
          err.code = 'E_FEISHU_RATE_LIMIT'
          if (withRemaining) err.remaining = ['前半', '后半']
          throw err
        },
      },
    })
  const failing = thrower(false)
  await failing.messageEnd(ctxFor(SID_A, assistant('一句话')))
  await failing.agentSettled(ctxFor(SID_A, {}))
  eq(recordings.outbox.length, 1, 'queued whole (the error carried no per-chunk list)')
  eq(recordings.outbox[0].entry.botId, 'bot-a', 'bot id recorded')
  eq(recordings.outbox[0].entry.chatId, 'oc_a', 'chat recorded')

  recordings.outbox.length = 0
  const failingGroup = thrower(true)
  await failingGroup.messageEnd(ctxFor(SID_GROUP, assistant('一句话')))
  await failingGroup.agentSettled(ctxFor(SID_GROUP, {}))
  eq(recordings.outbox.length, 2, 'the per-chunk list is queued')
  eq(recordings.outbox.map((o) => o.entry.text), ['前半', '后半'], 'unsent chunks only')
  eq(recordings.outbox[0].entry.atOpenId, 'ou_asked', 'the group mention target travels with the chunk')
})

await check('group replies @ the person who asked', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.messageEnd(ctxFor(SID_GROUP, assistant('在呢')))
  await hooks.agentSettled(ctxFor(SID_GROUP, {}))
  eq(recordings.texts.length, 1, 'sent')
  assert.ok(
    recordings.texts[0].text.startsWith('<at user_id="ou_asked"></at> '),
    `mention prefix (${recordings.texts[0].text})`,
  )
  assert.ok(recordings.texts[0].text.endsWith('在呢'), 'text preserved')
})

await check('denial lines are reported once, prefix not doubled', async () => {
  reset()
  const hooks = makeHooks()
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'bash', isError: true, content: '已被阻止：越权' }))
  eq(recordings.texts.length, 1, 'one line')
  eq(recordings.texts[0].text, '已阻止 bash：越权', 'the host prefix is stripped, not repeated')
  await hooks.toolEnd(ctxFor(SID_A, { toolName: 'bash', isError: true, result: '已被阻止：越权' }, { progress: 'verbose' }))
  eq(recordings.texts.length, 1, 'tool_end does not duplicate it')
})

await check('todo results produce one current-item line per run', async () => {
  reset()
  const hooks = makeHooks()
  const details = {
    details: { tasks: [{ id: 1, status: 'done', subject: '第一步' }, { id: 2, status: 'in_progress', subject: '第二步' }] },
  }
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'plugin_todo_todo', ...details }))
  await hooks.toolResult(ctxFor(SID_A, { toolName: 'plugin_todo_todo', ...details }))
  eq(recordings.texts.length, 1, 'one line per run')
  assert.ok(recordings.texts[0].text.includes('第二步'), 'the in-progress item')
})

// ── the pack's extension with the REAL feishu module ──

const agent = addAgent(packData, { name: '飞书助手', persona: '你是小飞，说话简短。', replyProgress: 'chat' })
const boundBot = {
  id: 'bot-a',
  label: 'A',
  enabled: true,
  brand: 'feishu',
  secret: { appId: 'cli_a', appSecret: 'secret-a' },
  dmPolicy: 'open',
  allowedUserIds: [],
  groupPolicy: 'mention',
  chunkChars: 4000,
  chunkDelayMs: 1200,
  maxFileMB: 25,
  createdAt: 1,
}
bind(packData, { agentId: agent.id, channel: 'feishu', botId: boundBot.id })

const feishuModule = await import('./index.js')

function packHooksFor(sessionId) {
  // pi supports MANY handlers per event for one extension (runner.js: "A single
  // extension may register multiple handlers for the same event"): the pack
  // routes channel hooks AND keeps memory bookkeeping on message_end /
  // agent_settled, so this fake seat invokes every handler in registration order
  // (last defined result wins), exactly like pi.
  const registered = new Map()
  const pi = {
    on: (name, fn) => {
      const list = registered.get(name) || []
      list.push(fn)
      registered.set(name, list)
    },
  }
  const api = {
    slug: 'agent-bot',
    sessionId,
    dataRoot: root,
    dataDir: packData,
    cwd: root,
    hostCall: async () => ({}),
    require: async () => ({}),
    log: () => {},
  }
  createExtensions(api, { packDir, channels: new Map([['feishu', feishuModule]]) }).agentHooks[0](pi)
  const hooks = new Map()
  for (const [name, list] of registered) {
    hooks.set(name, async (event, ctx) => {
      let out
      for (const fn of list) {
        const res = await fn(event, ctx)
        if (res !== undefined) out = res
      }
      return out
    })
  }
  return hooks
}

function rememberRoom(agentId, sessionId, extra = {}) {
  const roomKey = roomKeyFor(agentId, 'feishu', boundBot.id, 'chat:oc_ext')
  rememberSessionContext(packData, {
    sessionId,
    roomKey,
    agentId,
    channel: 'feishu',
    botId: boundBot.id,
    peerKey: 'chat:oc_ext',
    chatId: 'oc_ext',
    chatType: 'p2p',
    ...extra,
  })
  return roomKey
}

await check('before_agent_start = base + AGENT persona + AGENT progress + skill dir + memory + appendix', async () => {
  const sid = newSessionId(roomKeyFor(agent.id, 'feishu', boundBot.id, 'chat:oc_ext'))
  rememberRoom(agent.id, sid)
  const out = await packHooksFor(sid).get('before_agent_start')({ systemPrompt: 'BASE' })
  const skillHint = `Skill directory (write new skills here): ${join(packData, 'agents', agent.id, 'skills')}`
  eq(
    out.systemPrompt,
    ['BASE', '你是小飞，说话简短。', PROGRESS_RULES.chat, skillHint, memoryAppendix({ dataDir: packData }, agent.id), CHANNEL_APPENDIX].join('\n\n'),
    'persona + progress come from the agent record, memory from the agent store',
  )
  assert.ok(!out.systemPrompt.includes('你是A'), 'the bot record carries no persona to leak')

  // Editing the AGENT changes the prompt on the next run.
  updateAgent(packData, agent.id, { persona: '换成新的人设。', replyProgress: 'off' })
  const sid2 = newSessionId(roomKeyFor(agent.id, 'feishu', boundBot.id, 'chat:oc_ext2'))
  rememberRoom(agent.id, sid2, { peerKey: 'chat:oc_ext2', chatId: 'oc_ext2' })
  const out2 = await packHooksFor(sid2).get('before_agent_start')({ systemPrompt: 'BASE' })
  assert.ok(out2.systemPrompt.includes('换成新的人设。'), 'the new persona is used')
  assert.ok(out2.systemPrompt.includes(PROGRESS_RULES.off), 'the new 过程消息 level is used')
  assert.ok(!out2.systemPrompt.includes(PROGRESS_RULES.chat), 'the old level is gone')
  updateAgent(packData, agent.id, { persona: '你是小飞，说话简短。', replyProgress: 'chat' })
})

await check('an unknown session gets no prompt and no hook routing', async () => {
  const hooks = packHooksFor('plugin_sess_bot_unknown0000000')
  eq(await hooks.get('before_agent_start')({ systemPrompt: 'BASE' }), undefined, 'no prompt')
  eq(await hooks.get('agent_settled')({}), undefined, 'no flush')
})

rmSync(root, { recursive: true, force: true })

console.log(`\nhooks.selfcheck: ${pass} passed, ${fail} failed`)
process.exit(fail === 0 ? 0 : 1)
