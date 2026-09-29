// pi-extension.selfcheck.mjs — agent-seat hooks: persona scoping, "final reply
// once", MEDIA: handling, progress lines and the fail-closed gates. Fully
// offline: the pi host is a fake that records handlers, the outbox is the real
// file-backed queue in a temp dir.
//   node apps/desktop/resources/plugins/signal-channel/pi-extension.selfcheck.mjs

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { CHANNEL_APPENDIX, createPiExtensions, extractMedia } from './pi-extension.js'
import { readOutbox } from './outbox.js'
import { sessionIdForPeer, writeSession } from './sessionmap.js'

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

/** Minimal pi host: registers handlers, then lets the test fire them. */
function fakePi() {
  const handlers = new Map()
  return {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(fn)
    },
    async fire(name, event) {
      const list = handlers.get(name) || []
      const out = []
      for (const fn of list) out.push(await fn(event))
      return out
    },
    count: (name) => (handlers.get(name) || []).length,
  }
}

// Every environment gets its own peer: the extension caches "is this a channel
// session?" per sessionId for a few seconds, so a shared id would let one case
// leak into the next.
let peerSeq = 0
function nextPeer() {
  peerSeq++
  return `+49171${String(100000 + peerSeq)}`
}

function makeEnv({ config = { enabled: true, account: '+491700000000', replyProgress: 'chat' }, withSession = true, peer = nextPeer() } = {}) {
  const dataDir = tmp('sig-ext')
  const sessionId = sessionIdForPeer(peer)
  if (withSession) writeSession(dataDir, sessionId, { peerId: peer, accountId: config.account })
  const hostCalls = []
  const api = {
    slug: 'signal-channel',
    sessionId,
    dataDir,
    cwd: dataDir,
    hostCall: async (name, args) => {
      hostCalls.push({ name, args })
      if (name === 'getPluginConfig') return { ...config }
      return {}
    },
    log: () => {},
  }
  const pi = fakePi()
  const ext = createPiExtensions(api)
  assertTrue('extension exposes agentHooks', Array.isArray(ext.agentHooks) && ext.agentHooks.length === 1)
  ext.agentHooks[0](pi)
  return { api, pi, dataDir, hostCalls, config, peer, sessionId }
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

  // ── persona scoping ──
  {
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'chat', persona: '你是小发' } })
    const [res] = await env.pi.fire('before_agent_start', { systemPrompt: 'PRODUCT PROMPT' })
    assertTrue('channel sessions get a rewritten prompt', typeof res?.systemPrompt === 'string')
    assertTrue('the product prompt survives', res.systemPrompt.startsWith('PRODUCT PROMPT'))
    assertTrue('the persona is appended', res.systemPrompt.includes('你是小发'))
    assertTrue('the channel rules come last', res.systemPrompt.endsWith(CHANNEL_APPENDIX))
    assertTrue('rules follow the persona', res.systemPrompt.indexOf('你是小发') < res.systemPrompt.indexOf(CHANNEL_APPENDIX))
    assert('the hook registered once', env.pi.count('before_agent_start'), 1)
  }

  {
    // No persona set: the appendix alone is appended.
    const env = makeEnv()
    const [res] = await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    assert('no persona means prompt + appendix', res.systemPrompt, `P\n\n${CHANNEL_APPENDIX}`)
  }

  {
    // Not a channel session (no session file): the prompt must not change.
    const env = makeEnv({ withSession: false })
    const [res] = await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    assert('foreign sessions keep their prompt', res, undefined)
  }

  // ── the final reply is spooled exactly once ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('这是最终回复'))
    assert('nothing is spooled before the run settles', readOutbox(env.dataDir).length, 0)
    await env.pi.fire('agent_settled', {})
    let queue = readOutbox(env.dataDir)
    assert('the final reply is spooled', queue.length, 1)
    assert('the entry targets the peer', queue[0].peer, env.peer)
    assert('the entry is plain text', { kind: queue[0].kind, text: queue[0].text }, { kind: 'text', text: '这是最终回复' })
    assert('attempts start at zero', queue[0].attempts, 0)
    assertTrue('the entry is timestamped', Number(queue[0].ts) > 0)

    await env.pi.fire('agent_settled', {})
    assert('a second settle does not duplicate the reply', readOutbox(env.dataDir).length, 1)
  }

  {
    // Intermediate narrations (messages that still carry tool calls) are NOT the
    // final answer in `chat` mode.
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('让我先看看…', { toolCall: true }))
    await env.pi.fire('message_end', assistantMsg('结论：可以'))
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('only the final answer is sent in chat mode', queue.length, 1)
    assert('the final answer is the one without tool calls', queue[0].text, '结论：可以')
  }

  {
    // `verbose` mirrors narration turns too.
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'verbose' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('让我先看看…', { toolCall: true }))
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('verbose sends the narration', queue.map((e) => e.text), ['让我先看看…'])
  }

  // ── MEDIA: lines ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('报告好了\nMEDIA:/sessions/x/报告 v2.pdf'))
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('text and file are both queued', queue.map((e) => e.kind), ['text', 'file'])
    assert('the MEDIA line is stripped from the text', queue[0].text, '报告好了')
    assert('the file path is passed through untouched', queue[1].path, '/sessions/x/报告 v2.pdf')
    assert('the file has no caption', queue[1].caption, '')
  }

  {
    // A MEDIA line that only appears together with a tool call is still honoured.
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('MEDIA:/tmp/chart.png', { toolCall: true }))
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('a file directive from a tool-carrying turn is kept', queue.map((e) => e.path), ['/tmp/chart.png'])
  }

  {
    // The same file mentioned twice is queued once.
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('MEDIA:/tmp/a.pdf'))
    await env.pi.fire('message_end', assistantMsg('MEDIA:/tmp/a.pdf'))
    await env.pi.fire('agent_settled', {})
    assert('duplicate MEDIA lines collapse', readOutbox(env.dataDir).length, 1)
  }

  // ── progress lines ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('tool_execution_start', { toolName: 'read' })
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('only long tools announce themselves in chat mode', queue.map((e) => e.text), ['⚙ bash …'])

    const env2 = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'verbose' } })
    await env2.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env2.pi.fire('tool_execution_start', { toolName: 'read' })
    await env2.pi.fire('tool_execution_end', { toolName: 'read', isError: false })
    await env2.pi.fire('agent_settled', {})
    assert('verbose announces every tool', readOutbox(env2.dataDir).map((e) => e.text), ['⚙ read …', '✓ read'])
  }

  {
    // Failure lines, and the "denial" handover to tool_result.
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: 'command failed' }] } })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: true, result: { content: [{ type: 'text', text: '已被阻止：not allowed' }] } })
    await env.pi.fire('tool_result', { toolName: 'bash', isError: true, content: [{ type: 'text', text: '已被阻止：not allowed' }] })
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('one failure line and one denial line', queue.map((e) => e.text), ['✗ bash：command failed', '已阻止 bash：not allowed'])
  }

  {
    // 'off' sends nothing but the final answer.
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'off' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: true, result: 'boom' })
    await env.pi.fire('message_end', assistantMsg('结果如下'))
    await env.pi.fire('agent_settled', {})
    assert('progress off means only the answer', readOutbox(env.dataDir).map((e) => e.text), ['结果如下'])
  }

  // ── the three modes match their settings-page labels ──
  // Labels: off = 只发最终回复, chat = 只发进度, verbose = 详细（每步）.
  // A mode that sends what its label denies (or drops the final reply) is a
  // copy/behaviour mismatch, so each mode is exercised end to end here.
  {
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'chat' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('旁白：先看看', { toolCall: true }))
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: false })
    await env.pi.fire('message_end', assistantMsg('结论'))
    await env.pi.fire('agent_settled', {})
    assert(
      'label chat (只发进度) = coalesced progress + final reply, no narration and no ✓ lines',
      readOutbox(env.dataDir).map((e) => e.text),
      ['⚙ bash …', '结论'],
    )
  }
  {
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'verbose' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('旁白：先看看', { toolCall: true }))
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: false })
    await env.pi.fire('message_end', assistantMsg('结论'))
    await env.pi.fire('agent_settled', {})
    assert(
      'label verbose (详细（每步）) = narration + every tool + final reply',
      readOutbox(env.dataDir).map((e) => e.text),
      ['旁白：先看看', '⚙ bash …', '✓ bash', '结论'],
    )
  }
  {
    const env = makeEnv({ config: { enabled: true, account: '+49', replyProgress: 'off' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('旁白：先看看', { toolCall: true }))
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('tool_execution_end', { toolName: 'bash', isError: false })
    await env.pi.fire('message_end', assistantMsg('结论'))
    await env.pi.fire('agent_settled', {})
    assert('label off (只发最终回复) = final reply and nothing else', readOutbox(env.dataDir).map((e) => e.text), ['结论'])
  }

  // ── artifact.import handover ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: '/sessions/x/deck.html' } })
    await env.pi.fire('agent_settled', {})
    const queue = readOutbox(env.dataDir)
    assert('an imported artifact is forwarded', queue.map((e) => [e.kind, e.path]), [['file', '/sessions/x/deck.html']])
  }

  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_result', {
      toolName: 'artifact.import',
      isError: false,
      content: [{ type: 'text', text: JSON.stringify({ path: '/sessions/x/report.csv' }) }],
    })
    await env.pi.fire('agent_settled', {})
    assert('the path is also read from a JSON result', readOutbox(env.dataDir).map((e) => e.path), ['/sessions/x/report.csv'])
  }

  {
    // The user bug: artifact.import saw `note.md` while the final text said
    // MEDIA:/abs/note.md. Raw-string dedupe missed it and the file was queued twice.
    const env = makeEnv()
    writeFileSync(join(env.dataDir, 'note.md'), 'hello', 'utf8')
    writeFileSync(join(env.dataDir, 'other.md'), 'world', 'utf8')
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'note.md' } })
    let files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('the import is queued', files.length, 1)
    assert('the resolved absolute path reaches the queue', isAbsolute(files[0].path) && files[0].path.endsWith('note.md'), true)
    await env.pi.fire('message_end', assistantMsg(`好了\nMEDIA:${join(env.dataDir, 'note.md')}`))
    await env.pi.fire('agent_settled', {})
    files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('relative import + absolute MEDIA = one queue entry', files.length, 1)
  }

  {
    // Same file twice via import, then MEDIA; a different file still goes out.
    const env = makeEnv()
    writeFileSync(join(env.dataDir, 'note.md'), 'hello', 'utf8')
    writeFileSync(join(env.dataDir, 'other.md'), 'world', 'utf8')
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: join(env.dataDir, 'note.md') } })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'note.md' } })
    assert('a second import is skipped', readOutbox(env.dataDir).filter((e) => e.kind === 'file').length, 1)
    await env.pi.fire('message_end', assistantMsg(`MEDIA:${join(env.dataDir, 'note.md')}\nMEDIA:${join(env.dataDir, 'note.md')}\nMEDIA:${join(env.dataDir, 'other.md')}`))
    await env.pi.fire('agent_settled', {})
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
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'missing.md' } })
    await env.pi.fire('message_end', assistantMsg(`MEDIA:${join(env.dataDir, 'missing.md')}`))
    await env.pi.fire('agent_settled', {})
    const files = readOutbox(env.dataDir).filter((e) => e.kind === 'file')
    assert('a missing file is still queued exactly once', files.length, 1)
    assert('a missing file is queued once, from a resolved path', isAbsolute(files[0].path) && files[0].path.endsWith('missing.md'), true)
  }

  {
    // Fail-closed gates still win: nothing is spooled for a foreign session.
    const env = makeEnv({ withSession: false })
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: '/x/y.md' } })
    assert('foreign session spools no file', readOutbox(env.dataDir).filter((e) => e.kind === 'file').length, 0)
  }

  // ── todo line, once per run ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    const result = { details: { tasks: [{ id: 1, status: 'completed', subject: '第一步' }, { id: 2, status: 'in_progress', subject: '第二步' }] } }
    await env.pi.fire('tool_result', { toolName: 'plugin_todo_todo', isError: false, result })
    await env.pi.fire('tool_result', { toolName: 'plugin_todo_todo', isError: false, result })
    await env.pi.fire('agent_settled', {})
    assert('one todo line per run', readOutbox(env.dataDir).map((e) => e.text), ['☐ 2/2 第二步'])
  }

  // ── fail-closed gates ──
  {
    const env = makeEnv({ config: { enabled: false, account: '+49', replyProgress: 'chat' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('不该发出去'))
    await env.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: '/x' } })
    await env.pi.fire('agent_settled', {})
    assert('a disabled channel spools nothing', readOutbox(env.dataDir).length, 0)
  }

  {
    const env = makeEnv({ config: { enabled: true, account: '', replyProgress: 'chat' } })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('没关联就不发'))
    await env.pi.fire('agent_settled', {})
    assert('an unlinked channel spools nothing', readOutbox(env.dataDir).length, 0)
  }

  {
    const env = makeEnv({ withSession: false })
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    await env.pi.fire('message_end', assistantMsg('别的会话'))
    await env.pi.fire('tool_execution_start', { toolName: 'bash' })
    await env.pi.fire('agent_settled', {})
    assert('other sessions are never spooled', readOutbox(env.dataDir).length, 0)
    assert('other sessions are not even asked for config', env.hostCalls.length, 0)
  }

  // ── robustness: malformed events must never throw ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', {})
    await env.pi.fire('message_end', {})
    await env.pi.fire('message_end', { message: { role: 'user', content: 'hi' } })
    await env.pi.fire('message_end', { message: { role: 'assistant' } })
    await env.pi.fire('tool_execution_start', {})
    await env.pi.fire('tool_execution_end', {})
    await env.pi.fire('tool_result', {})
    await env.pi.fire('agent_settled', {})
    assert('malformed events produce no entries', readOutbox(env.dataDir).length, 0)
    assertTrue('the hooks are registered', env.pi.count('agent_settled') === 1 && env.pi.count('message_end') === 1)
  }

  // ── a session file that disappears mid-run must not throw ──
  {
    const env = makeEnv()
    await env.pi.fire('before_agent_start', { systemPrompt: 'P' })
    rmSync(join(env.dataDir, 'sessions'), { recursive: true, force: true })
    assertTrue('sessions dir gone', !existsSync(join(env.dataDir, 'sessions')))
    await env.pi.fire('message_end', assistantMsg('缓存还在用'))
    await env.pi.fire('agent_settled', {})
    assert('the cached session still delivers', readOutbox(env.dataDir).length, 1)
  }

  // ── single owner of the signal-cli session (invariant: no second connection) ──
  // signal-cli holds an exclusive lock on the account directory, so the agent
  // seat must never spawn it and never send directly from here: replies are
  // spooled into data/outbox.json and the backend delivers them.
  {
    const src = readFileSync(join(import.meta.dirname, 'pi-extension.js'), 'utf8')
    for (const forbidden of ['child_process', 'spawn(', 'jsonrpc.js', 'runtime.js', './outbound.js', 'sendText(', 'sendMediaFile(', 'https://', 'http://']) {
      assertTrue(`the extension never uses ${forbidden}`, !src.includes(forbidden))
    }
    assertTrue('the extension only spools through the outbox', src.includes("from './outbox.js'"))
  }

  for (const dir of tmpRoots) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* best-effort */
    }
  }
  console.log(`\nsignal/pi-extension.selfcheck: ${passed} passed, ${fails} failed`)
  process.exit(fails === 0 ? 0 : 1)
}

main()
