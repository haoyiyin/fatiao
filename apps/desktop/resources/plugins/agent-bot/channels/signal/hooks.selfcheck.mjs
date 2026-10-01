// hooks.selfcheck.mjs — the Signal channel's PORT B bodies: "final reply once",
// MEDIA: handling, progress lines, the agent-record 过程消息 level and the
// fail-closed gates. Fully offline: the ctx is a plain object, the outbox is the
// real file-backed queue in a temp dir.
//
// Ported from the standalone pack's extension.selfcheck; persona moved to the
// pack's extension (asserted in integration.selfcheck) and 过程消息 now comes
// from the AGENT record (hookCtx.agent) — locked here.
//   node apps/desktop/resources/plugins/agent-bot/channels/signal/hooks.selfcheck.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { CHANNEL_APPENDIX, createHooks, extractMedia } from './hooks.js'
import { readOutbox } from './outbox.js'

let passed = 0
let fails = 0

function eq(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function assert(name, got, want) {
  const ok = eq(got, want)
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${ok ? '' : ` got=${JSON.stringify(got)} want=${JSON.stringify(want)}`}`)
  if (ok) passed++
  else fails++
}
function assertTrue(name, cond) {
  console.log(`${cond ? 'PASS' : 'FAIL'} ${name}`)
  if (cond) passed++
  else fails++
}

const tmpRoots = []
function tmp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `fatiao-${prefix}-`))
  tmpRoots.push(dir)
  return dir
}

let peerSeq = 0
function nextPeer() {
  peerSeq++
  return `+49171${String(100000 + peerSeq)}`
}

function makeEnv({
  channel = { enabled: true },
  pack = { enabled: true },
  progress = 'chat',
  withSession = true,
  peer = nextPeer(),
  botId = 'default',
  recordId = null,
  botRecord = true,
  botEnabled = true,
  botAccount = 'ACCOUNT',
} = {}) {
  const dataDir = tmp('sig-hooks')
  const sessionId = `plugin_sess_bot_${String(peerSeq).padStart(16, '0')}`
  const calls = { pack: 0, channel: 0 }
  const api = { cwd: dataDir }
  // The reply belongs to ONE account: hooks.json reads that account's record
  // from bots.json and refuses to spool for a missing/disabled/unlinked one.
  if (botRecord) {
    writeFileSync(
      join(dataDir, 'bots.json'),
      JSON.stringify(
        {
          version: 1,
          nextNum: 2,
          bots: [{ id: recordId || botId, label: '', enabled: botEnabled, createdAt: 1, account: botAccount, hasAccount: Boolean(botAccount) }],
        },
        null,
        2,
      ),
    )
  }
  const hooks = createHooks({
    dataDir,
    readPackConfig: () => {
      calls.pack++
      return { ...pack }
    },
    readChannelConfig: () => {
      calls.channel++
      return { ...channel }
    },
    log: () => {},
  })
  const session = withSession
    ? { sessionId, agentId: 'a1', channel: 'signal', botId, peerKey: peer, chatType: 'direct' }
    : null
  const ctx = (event) => ({ api, session, agent: { id: 'a1', replyProgress: progress }, event, progress })
  return { hooks, ctx, dataDir, calls, peer, sessionId, channel, pack }
}

const assistantMsg = (text, { toolCall = false } = {}) => ({
  message: {
    role: 'assistant',
    content: toolCall
      ? [{ type: 'text', text }, { type: 'toolCall', name: 'bash', arguments: {} }]
      : [{ type: 'text', text }],
  },
})

async function main() {
  // ── extractMedia (pure) ──
  {
    assert('extractMedia keeps plain text', extractMedia('hello'), { text: 'hello', files: [] })
    const r = extractMedia('done\nMEDIA:/tmp/报告 文件.pdf\nbye')
    assert('extractMedia pulls the path out', r.files, ['/tmp/报告 文件.pdf'])
    assert('extractMedia removes the line', r.text, 'done\nbye')
    assert('extractMedia tolerates spacing', extractMedia('  MEDIA:  /x/y.png  ').files, ['/x/y.png'])
    assert('extractMedia ignores a bare MEDIA', extractMedia('MEDIA:').files, [])
    assert('extractMedia handles two files', extractMedia('MEDIA:/a\nMEDIA:/b').files, ['/a', '/b'])
  }

  // ── the channel appendix is still the channel's own prompt material ──
  {
    assertTrue('the appendix is exported for the pack extension', CHANNEL_APPENDIX.includes('你在 Signal 单聊里'))
    // persona is the pack extension's job now: the channel hook must not rewrite
    // the prompt at all.
    const env = makeEnv()
    const res = await env.hooks.beforeAgentStart(env.ctx({ systemPrompt: 'P' }))
    assert('beforeAgentStart does not rewrite the prompt', res, undefined)
  }

  // ── the final reply is spooled exactly once ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({ systemPrompt: 'P' }))
    await env.hooks.messageEnd(env.ctx(assistantMsg('这是最终回复')))
    assert('nothing is spooled before the run settles', readOutbox(env.dataDir).length, 0)
    await env.hooks.agentSettled(env.ctx({}))
    let queue = readOutbox(env.dataDir)
    assert('the final reply is spooled', queue.length, 1)
    assert('the entry targets the peer', queue[0].peer, env.peer)
    assert('the entry is plain text', { kind: queue[0].kind, text: queue[0].text }, { kind: 'text', text: '这是最终回复' })
    assert('the entry records the sending account (botId)', queue[0].botId, 'default')
    assert('attempts start at zero', queue[0].attempts, 0)
    assertTrue('the entry is timestamped', Number(queue[0].ts) > 0)

    await env.hooks.agentSettled(env.ctx({}))
    assert('a second settle does not duplicate the reply', readOutbox(env.dataDir).length, 1)
  }

  {
    // Intermediate narrations (messages that still carry tool calls) are NOT the
    // final answer in `chat` mode.
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('让我先看看…', { toolCall: true })))
    await env.hooks.messageEnd(env.ctx(assistantMsg('结论：可以')))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assert('only the final answer is sent in chat mode', queue.length, 1)
    assert('the final answer is the one without tool calls', queue[0].text, '结论：可以')
  }

  {
    const env = makeEnv({ progress: 'verbose' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('让我先看看…', { toolCall: true })))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assert('verbose sends the narration', queue.map((e) => e.text), ['让我先看看…'])
  }

  // ── MEDIA: lines ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('报告好了\nMEDIA:/sessions/x/报告 v2.pdf')))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assert('text and file are both queued', queue.map((e) => e.kind), ['text', 'file'])
    assert('the MEDIA line is stripped from the text', queue[0].text, '报告好了')
    assert('the file path is passed through untouched', queue[1].path, '/sessions/x/报告 v2.pdf')
    assert('the file has no caption', queue[1].caption, '')
  }

  {
    // A MEDIA line that only appears together with a tool call is still honoured.
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('MEDIA:/tmp/chart.png', { toolCall: true })))
    await env.hooks.agentSettled(env.ctx({}))
    assert('a file directive from a tool-carrying turn is kept', readOutbox(env.dataDir).map((e) => e.path), ['/tmp/chart.png'])
  }

  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('MEDIA:/tmp/a.pdf')))
    await env.hooks.messageEnd(env.ctx(assistantMsg('MEDIA:/tmp/a.pdf')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('duplicate MEDIA lines collapse', readOutbox(env.dataDir).length, 1)
  }

  // ── progress lines ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolStart(env.ctx({ toolName: 'bash' }))
    await env.hooks.toolStart(env.ctx({ toolName: 'read' }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('only long tools announce themselves in chat mode', readOutbox(env.dataDir).map((e) => e.text), ['▸ bash …'])

    const env2 = makeEnv({ progress: 'verbose' })
    await env2.hooks.beforeAgentStart(env2.ctx({}))
    await env2.hooks.toolStart(env2.ctx({ toolName: 'read' }))
    await env2.hooks.toolEnd(env2.ctx({ toolName: 'read', isError: false }))
    await env2.hooks.agentSettled(env2.ctx({}))
    assert('verbose announces every tool', readOutbox(env2.dataDir).map((e) => e.text), ['▸ read …', '✓ read'])
  }

  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolEnd(env.ctx({ toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: 'command failed' }] } }))
    await env.hooks.toolEnd(env.ctx({ toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: '已被阻止：not allowed' }] } }))
    await env.hooks.toolResult(env.ctx({ toolName: 'bash', isError: true, content: [{ type: 'text', text: '已被阻止：not allowed' }] }))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assert('one failure line and one denial line', queue.map((e) => e.text), ['✗ bash：command failed', '已阻止 bash：not allowed'])
  }

  // ── 过程消息 comes from the AGENT record ──
  // The old pack read `config.replyProgress`; now the level rides on hookCtx
  // (agent.replyProgress via the pack extension). A channel config that still
  // carries the old key must NOT influence anything.
  {
    const env = makeEnv({ channel: { enabled: true, account: '+49', replyProgress: 'off' }, progress: 'verbose' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolStart(env.ctx({ toolName: 'read' }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('agent verbose wins over a stale channel replyProgress', readOutbox(env.dataDir).map((e) => e.text), ['▸ read …'])

    const env2 = makeEnv({ channel: { enabled: true, account: '+49', replyProgress: 'verbose' }, progress: 'off' })
    await env2.hooks.beforeAgentStart(env2.ctx({}))
    await env2.hooks.toolStart(env2.ctx({ toolName: 'bash' }))
    await env2.hooks.toolEnd(env2.ctx({ toolName: 'bash', isError: true, result: 'boom' }))
    await env2.hooks.agentSettled(env2.ctx({}))
    assert('agent off wins over a stale channel replyProgress', readOutbox(env2.dataDir).length, 0)
  }

  // ── the three modes match their settings-page labels ──
  // Labels: off = 只发最终回复, chat = 只发进度, verbose = 详细（每步）.
  {
    const env = makeEnv({ progress: 'chat' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('旁白：先看看', { toolCall: true })))
    await env.hooks.toolStart(env.ctx({ toolName: 'bash' }))
    await env.hooks.toolEnd(env.ctx({ toolName: 'bash', isError: false }))
    await env.hooks.messageEnd(env.ctx(assistantMsg('结论')))
    await env.hooks.agentSettled(env.ctx({}))
    assert(
      'label chat (只发进度) = coalesced progress + final reply, no narration and no ✓ lines',
      readOutbox(env.dataDir).map((e) => e.text),
      ['▸ bash …', '结论'],
    )
  }
  {
    const env = makeEnv({ progress: 'verbose' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('旁白：先看看', { toolCall: true })))
    await env.hooks.toolStart(env.ctx({ toolName: 'bash' }))
    await env.hooks.toolEnd(env.ctx({ toolName: 'bash', isError: false }))
    await env.hooks.messageEnd(env.ctx(assistantMsg('结论')))
    await env.hooks.agentSettled(env.ctx({}))
    assert(
      'label verbose (详细（每步）) = narration + every tool + final reply',
      readOutbox(env.dataDir).map((e) => e.text),
      ['旁白：先看看', '▸ bash …', '✓ bash', '结论'],
    )
  }
  {
    const env = makeEnv({ progress: 'off' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('旁白：先看看', { toolCall: true })))
    await env.hooks.toolStart(env.ctx({ toolName: 'bash' }))
    await env.hooks.toolEnd(env.ctx({ toolName: 'bash', isError: false }))
    await env.hooks.messageEnd(env.ctx(assistantMsg('结论')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('label off (只发最终回复) = final reply and nothing else', readOutbox(env.dataDir).map((e) => e.text), ['结论'])
  }

  // ── artifact.import handover ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: '/sessions/x/deck.html' } }))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assert('an imported artifact is forwarded', queue.map((e) => [e.kind, e.path]), [['file', '/sessions/x/deck.html']])
  }

  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({
      toolName: 'artifact.import',
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ path: '/sessions/x/report.csv' }) }],
    }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('the path is also read from a JSON result', readOutbox(env.dataDir).map((e) => e.path), ['/sessions/x/report.csv'])
  }

  {
    // The user bug the shared filekey helper exists for: artifact.import saw
    // `note.md` while the final text said MEDIA:/abs/note.md.
    const env = makeEnv()
    writeFileSync(join(env.dataDir, 'note.md'), 'hello', 'utf8')
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: 'note.md' } }))
    let files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('the import is queued', files.length, 1)
    assert('the resolved absolute path reaches the queue', isAbsolute(files[0].path) && files[0].path.endsWith('note.md'), true)
    await env.hooks.messageEnd(env.ctx(assistantMsg(`好了\nMEDIA:${join(env.dataDir, 'note.md')}`)))
    await env.hooks.agentSettled(env.ctx({}))
    files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('relative import + absolute MEDIA = one queue entry', files.length, 1)
  }

  {
    const env = makeEnv()
    writeFileSync(join(env.dataDir, 'note.md'), 'hello', 'utf8')
    writeFileSync(join(env.dataDir, 'other.md'), 'world', 'utf8')
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: join(env.dataDir, 'note.md') } }))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: 'note.md' } }))
    assert('a second import is skipped', readOutbox(env.dataDir).filter((e) => e.kind === 'file').length, 1)
    await env.hooks.messageEnd(env.ctx(assistantMsg(`MEDIA:${join(env.dataDir, 'note.md')}\nMEDIA:${join(env.dataDir, 'note.md')}\nMEDIA:${join(env.dataDir, 'other.md')}`)))
    await env.hooks.agentSettled(env.ctx({}))
    const files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert(
      'duplicate lines collapse, the different file stays',
      files.map((e) => e.path).sort(),
      [join(env.dataDir, 'note.md'), join(env.dataDir, 'other.md')].sort(),
    )
  }

  {
    // A nonexistent path keeps today's behaviour: queued once with the raw path.
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: 'missing.md' } }))
    await env.hooks.messageEnd(env.ctx(assistantMsg(`MEDIA:${join(env.dataDir, 'missing.md')}`)))
    await env.hooks.agentSettled(env.ctx({}))
    const files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('a missing file is still queued exactly once', files.length, 1)
    assert('a missing file is queued once, from a resolved path', isAbsolute(files[0].path) && files[0].path.endsWith('missing.md'), true)
  }

  {
    // Fail-closed gates still win: nothing is spooled for a foreign session.
    const env = makeEnv({ withSession: false })
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: '/x/y.md' } }))
    assert('foreign session spools no file', readOutbox(env.dataDir).filter((e) => e.kind === 'file').length, 0)
  }

  // ── todo line, once per run ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    const result = { details: { tasks: [{ id: 1, status: 'completed', subject: '第一步' }, { id: 2, status: 'in_progress', subject: '第二步' }] } }
    await env.hooks.toolResult(env.ctx({ toolName: 'plugin_todo_todo', isError: false, result }))
    await env.hooks.toolResult(env.ctx({ toolName: 'plugin_todo_todo', isError: false, result }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('one todo line per run', readOutbox(env.dataDir).map((e) => e.text), ['☐ 2/2 第二步'])
  }

  // ── fail-closed gates ──
  {
    const env = makeEnv({ channel: { enabled: false, account: '+49' } })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('不该发出去')))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: '/x' } }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('a disabled channel spools nothing', readOutbox(env.dataDir).length, 0)
  }

  {
    const env = makeEnv({ botAccount: '' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('没关联就不发')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('an unlinked account spools nothing', readOutbox(env.dataDir).length, 0)
  }

  // ── per-account fail-closed gates (the reply belongs to ONE account) ──
  {
    const env = makeEnv({ botEnabled: false })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('停用的账号')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('a disabled account spools nothing', readOutbox(env.dataDir).length, 0)
  }
  {
    const env = makeEnv({ botRecord: false })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('没有记录')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('an account with no bots.json record spools nothing', readOutbox(env.dataDir).length, 0)
  }
  {
    const env = makeEnv({ botId: 's9', recordId: 'default' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('别的账号')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('a session naming an unknown account spools nothing', readOutbox(env.dataDir).length, 0)
  }
  {
    // A session without a botId cannot be attributed: fail closed.
    const env = makeEnv({ botId: '' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('无归属')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('a session without a botId spools nothing', readOutbox(env.dataDir).length, 0)
  }
  {
    // The entry carries the botId of the SESSION's account, not a module default.
    const env = makeEnv({ botId: 's2' })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.toolResult(env.ctx({ toolName: 'artifact_import', isError: false, input: { path: '/x/y.md' } }))
    await env.hooks.messageEnd(env.ctx(assistantMsg('给 s2 的回复')))
    await env.hooks.agentSettled(env.ctx({}))
    const queue = readOutbox(env.dataDir)
    assertTrue('every spooled entry names the session account', queue.length > 0 && queue.every((e) => e.botId === 's2'))
  }

  {
    const env = makeEnv({ pack: { enabled: false } })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('网关关了')))
    await env.hooks.agentSettled(env.ctx({}))
    assert('the gateway master switch spools nothing', readOutbox(env.dataDir).length, 0)
  }

  {
    const env = makeEnv({ withSession: false })
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx(assistantMsg('别的会话')))
    await env.hooks.toolStart(env.ctx({ toolName: 'bash' }))
    await env.hooks.agentSettled(env.ctx({}))
    assert('other sessions are never spooled', readOutbox(env.dataDir).length, 0)
    assert('other sessions are not even asked for config', env.calls.channel + env.calls.pack, 0)
  }

  // ── robustness: malformed events must never throw ──
  {
    const env = makeEnv()
    await env.hooks.beforeAgentStart(env.ctx({}))
    await env.hooks.messageEnd(env.ctx({}))
    await env.hooks.messageEnd(env.ctx({ message: { role: 'user', content: 'hi' } }))
    await env.hooks.messageEnd(env.ctx({ message: { role: 'assistant' } }))
    await env.hooks.toolStart(env.ctx({}))
    await env.hooks.toolEnd(env.ctx({}))
    await env.hooks.toolResult(env.ctx({}))
    await env.hooks.agentSettled(env.ctx({}))
    assert('malformed events produce no entries', readOutbox(env.dataDir).length, 0)
  }

  // ── single owner of the signal-cli session (invariant: no second connection) ──
  // signal-cli holds an exclusive lock on the account directory, so the agent
  // seat must never spawn it and never send directly from here: replies are
  // spooled into data/outbox.json and the backend delivers them.
  {
    const src = readFileSync(join(import.meta.dirname, 'hooks.js'), 'utf8')
    for (const forbidden of ['child_process', 'spawn(', 'jsonrpc.js', 'runtime.js', './outbound.js', 'sendText(', 'sendMediaFile(', 'https://', 'http://']) {
      assertTrue(`the hooks never use ${forbidden}`, !src.includes(forbidden))
    }
    assertTrue('the hooks only spool through the outbox', src.includes("from './outbox.js'"))
    assertTrue('the shared filekey helper is imported from the pack root', src.includes("from '../../filekey.js'"))
    // No persona is read here any more (the pack extension owns it); strip the
    // doc comments so the word in prose does not count as a read.
    const code = src.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n')
    assertTrue('no per-bot persona is read anywhere in the channel hooks', !/persona/.test(code))
  }

  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  console.log(`\nsignal/hooks.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
