// weixin/pi-extension.selfcheck.mjs — L0 mapping rules for the WeChat channel.
//
// Pure node, no Electron, no network: the extension is created with an injected
// deps seam ({ sessionmap, outbound }) and a fake `pi` that records handlers, so
// every rule from plan §4.1 is asserted without a real run.

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

import { createPiExtensions, CHANNEL_APPENDIX } from './pi-extension.js'
import { isDeniedSendPath } from './outbound.js'

let passed = 0
const failures = []
function ok(cond, label) {
  if (cond) passed++
  else failures.push(label)
}

function makeFakePi() {
  const handlers = new Map()
  return {
    handlers,
    on(event, fn) {
      const list = handlers.get(event)
      if (list) list.push(fn)
      else handlers.set(event, [fn])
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

let harnessSeq = 0

function makeHarness({ enabled = true, channel = true, config = {}, pendingFiles = null } = {}) {
  // Unique session id per harness: the extension caches "is channel session?"
  // per sessionId for 3s, so reusing one id would leak state across cases.
  const sessionId = `plugin_sess_wx_test_${++harnessSeq}`
  const root = mkdtempSync(join(tmpdir(), 'fatiao-weixin-'))
  const dataDir = join(root, 'agent', 'plugins', 'wechat-channel', 'data')
  mkdirSync(dataDir, { recursive: true })
  const sent = []
  const queued = []
  const typings = []
  const annotations = []
  const conf = {
    enabled,
    botToken: 'tok-123',
    baseUrl: 'https://ilinkai.weixin.qq.com',
    chunkChars: 1800,
    chunkDelayMs: 0,
    maxFileMB: 25,
    replyProgress: 'chat',
    ...config,
  }
  const api = {
    slug: 'wechat-channel',
    dataRoot: root,
    dataDir,
    sessionId,
    cwd: root,
    log: () => {},
    require: async (id) => import(id),
    hostCall: async (name, args) => {
      if (name === 'getPluginConfig') return { ...conf }
      if (name === 'annotateMessage') {
        annotations.push(args)
        return { ok: true, applied: true }
      }
      return undefined
    },
  }
  const deps = {
    sessionmap: {
      readSession: () =>
        channel
          ? { peerId: 'peer@im.wechat', lastContextToken: 'ctx-1', pendingFiles: pendingFiles || ['员工离职申请表.doc'] }
          : null,
      writeSession: () => {},
    },
    outbox: {
      enqueue: (_dataDir, entry) => {
        queued.push(entry)
        return queued.length
      },
    },
    outbound: {
      isDeniedSendPath,
      sendTyping: async (args) => {
        typings.push(args)
      },
      fetchTypingTicket: async () => 'TICKET-1',
      sendText: async (args) => {
        sent.push({ type: 'text', ...args })
      },
      sendMediaFile: async (args) => {
        sent.push({ type: 'file', ...args })
      },
    },
  }
  const pi = makeFakePi()
  const ext = createPiExtensions(api, deps)
  for (const factory of ext.agentHooks) factory(pi)
  return { root, api, deps, pi, sent, queued, typings, annotations, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

// ── 1. non-channel session: no appendix, nothing sent ───────────────────────
{
  const h = makeHarness({ channel: false })
  const res = await h.pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  ok(res === undefined || !String(res?.systemPrompt || '').includes('你在微信单聊里'), 'non-channel: no appendix')
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.length === 0, 'non-channel: nothing sent')
  h.cleanup()
}

// ── 2. appendix on a channel session ────────────────────────────────────────
{
  const h = makeHarness()
  const res = await h.pi.fire('before_agent_start', { systemPrompt: 'BASE' })
  ok(String(res?.systemPrompt || '').includes('BASE'), 'appendix: keeps base prompt')
  ok(String(res?.systemPrompt || '').includes(CHANNEL_APPENDIX), 'appendix: appended verbatim')
  h.cleanup()
}

// ── 2b. a configured persona APPENDS to the composed prompt (channel only) ──
{
  const h = makeHarness({ config: { persona: '你是小红。只给结论。' } })
  const res = await h.pi.fire('before_agent_start', { systemPrompt: 'BASE-PRODUCT-PROMPT' })
  const sp = String(res?.systemPrompt || '')
  ok(sp.includes('BASE-PRODUCT-PROMPT'), 'the product prompt is kept (append mode)')
  ok(sp.includes('你是小红。'), 'the persona is appended')
  ok(sp.indexOf('你是小红。') > sp.indexOf('BASE-PRODUCT-PROMPT'), 'persona comes after the product prompt')
  ok(sp.indexOf('你在微信单聊里') > sp.indexOf('你是小红。'), 'channel rules stay last (they are constraints)')
  h.cleanup()
}

// ── 2c. a blank persona keeps the default prompt ────────────────────────────
{
  const h = makeHarness({ config: { persona: '   ' } })
  const res = await h.pi.fire('before_agent_start', { systemPrompt: 'BASE-PRODUCT-PROMPT' })
  ok(String(res?.systemPrompt || '').includes('BASE-PRODUCT-PROMPT'), 'blank persona keeps the default prompt')
  h.cleanup()
}

// ── 3. disabled channel: nothing sent even for a channel session ─────────────
{
  const h = makeHarness({ enabled: false })
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.length === 0, 'disabled: nothing sent')
  h.cleanup()
}

// ── 4. only the FINAL tool-free assistant text is flushed, once ─────────────
{
  const h = makeHarness()
  // intermediate turn: text + a tool call
  await h.pi.fire('message_end', {
    message: {
      role: 'assistant',
      content: [{ type: 'text', text: 'let me look' }, { type: 'toolCall', id: 'c1' }],
    },
  })
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '中间叙述' }] } })
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '最终答案' }] } })
  ok(h.sent.length === 0, 'flush: nothing before agent_settled')
  await h.pi.fire('agent_settled', {})
  ok(h.sent.length === 1 && h.sent[0].text === '最终答案', 'flush: exactly the final answer once')
  await h.pi.fire('agent_settled', {})
  ok(h.sent.length === 1, 'flush: second settle does not resend')
  h.cleanup()
}

// ── 5. MEDIA: directive → file sent, line stripped from the text ────────────
{
  const h = makeHarness()
  const file = join(h.root, 'report.md')
  writeFileSync(file, 'x', 'utf8')
  await h.pi.fire('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: `给你文件\nMEDIA:${file}\n` }] },
  })
  await h.pi.fire('agent_settled', {})
  const texts = h.sent.filter((s) => s.type === 'text')
  const files = h.sent.filter((s) => s.type === 'file')
  ok(texts.length === 1 && !texts[0].text.includes('MEDIA:'), 'media line: stripped from text')
  ok(files.length === 1 && files[0].filePath === file, 'media line: file sent')
  h.cleanup()
}

// ── 6. artifact.import success → auto-delivered ─────────────────────────────
{
  const h = makeHarness()
  const file = join(h.root, 'deck.html')
  writeFileSync(file, '<html></html>', 'utf8')
  await h.pi.fire('tool_result', {
    toolName: 'artifact_import',
    input: { path: file },
    content: [{ type: 'text', text: '{"ok":true}' }],
    isError: false,
  })
  const files = h.sent.filter((s) => s.type === 'file')
  ok(files.length === 1 && files[0].filePath === file, 'artifact.import: auto-sent')
  h.cleanup()
}

// ── 6b. dedupe is canonical (relative import vs absolute MEDIA) ─────────────
// The user bug: artifact.import saw `note.md` while the final text said
// MEDIA:/abs/note.md. Raw-string dedupe missed it and the file went twice.
{
  const h = makeHarness()
  const abs = join(h.root, 'note.md')
  writeFileSync(abs, 'hello', 'utf8')

  // relative import + absolute MEDIA → one send.
  await h.pi.fire('tool_result', {
    toolName: 'artifact_import',
    isError: false,
    input: { path: 'note.md' },
    content: [{ type: 'text', text: '{"ok":true}' }],
  })
  ok(h.sent.filter((s) => s.type === 'file').length === 1, 'dedupe: the import is forwarded')
  const sentPath = h.sent.find((s) => s.type === 'file').filePath
  ok(isAbsolute(sentPath) && sentPath.endsWith('note.md'), 'dedupe: the resolved path reaches the sender')
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${abs}` }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.filter((s) => s.type === 'file').length === 1, 'dedupe: relative import + absolute MEDIA = one send')
  h.cleanup()
}
{
  const h = makeHarness()
  const abs = join(h.root, 'note.md')
  const other = join(h.root, 'other.md')
  writeFileSync(abs, 'hello', 'utf8')
  writeFileSync(other, 'world', 'utf8')

  // the same file imported twice → one send.
  for (let i = 0; i < 2; i++) {
    await h.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: abs }, content: [] })
  }
  ok(h.sent.filter((s) => s.type === 'file').length === 1, 'dedupe: a second import is skipped')
  // two identical MEDIA lines → one send.
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${abs}\nMEDIA:${abs}` }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.filter((s) => s.type === 'file').length === 1, 'dedupe: duplicate MEDIA lines collapse')
  // a genuinely different file still goes out.
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${other}` }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.filter((s) => s.type === 'file').length === 2, 'dedupe: different files are two sends')
  h.cleanup()
}
{
  // a nonexistent path keeps today's behaviour: attempted once with the raw path.
  const h = makeHarness()
  await h.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'missing.md' }, content: [] })
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${join(h.root, 'missing.md')}` }] } })
  await h.pi.fire('agent_settled', {})
  const files = h.sent.filter((s) => s.type === 'file')
  ok(files.length === 1 && isAbsolute(files[0].filePath) && files[0].filePath.endsWith('missing.md'),
    'dedupe: a missing file is still attempted exactly once, from a resolved path')
  h.cleanup()
}
{
  // A file replaced between the import and the flush: the key is PATH identity,
  // not content, so the flush must not re-send — and the single send is the one
  // the tool result named (its raw relative path reaches the sender).
  const h = makeHarness()
  const abs = join(h.root, 'out.md')
  writeFileSync(abs, 'v1')
  await h.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'out.md' }, content: [] })
  writeFileSync(abs, 'v2 (replaced)')
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${abs}` }] } })
  await h.pi.fire('agent_settled', {})
  const replaced = h.sent.filter((s) => s.type === 'file')
  ok(
    replaced.length === 1 && isAbsolute(replaced[0].filePath) && replaced[0].filePath.endsWith('out.md'),
    'dedupe: a file replaced between import and flush is sent once, named by the tool result',
  )
  h.cleanup()
}
{
  // Case-only spelling drift: the import names `report.md`, the model writes the
  // MEDIA line as `REPORT.md`. On a case-insensitive volume (macOS default) that
  // is the same file and must go out once; on a case-sensitive volume REPORT.md
  // is a different, missing path, so the fallback is still attempted once.
  const h = makeHarness()
  writeFileSync(join(h.root, 'report.md'), 'hello', 'utf8')
  const upper = join(h.root, 'REPORT.md')
  const sameFile = existsSync(upper)
  await h.pi.fire('tool_result', { toolName: 'artifact_import', isError: false, input: { path: 'report.md' }, content: [] })
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: `好了\nMEDIA:${upper}` }] } })
  await h.pi.fire('agent_settled', {})
  const count = h.sent.filter((s) => s.type === 'file').length
  ok(
    count === (sameFile ? 1 : 2),
    `dedupe: a case-variant path on a ${sameFile ? 'case-insensitive' : 'case-sensitive'} volume goes out ${sameFile ? 'once' : 'twice (distinct path)'}`,
  )
  h.cleanup()
}

// ── 7. path jail: dataRoot/agent is never sent ──────────────────────────────
{
  const h = makeHarness()
  const secret = join(h.root, 'agent', 'plugins', 'wechat-channel', 'config.json')
  writeFileSync(secret, '{"botToken":"SECRET"}', 'utf8')
  ok(isDeniedSendPath(secret, h.root) === true, 'jail: helper flags dataRoot/agent')
  await h.pi.fire('tool_result', {
    toolName: 'artifact_import',
    input: { path: secret },
    content: [{ type: 'text', text: '{"ok":true}' }],
    isError: false,
  })
  await h.pi.fire('message_end', {
    message: { role: 'assistant', content: [{ type: 'text', text: `MEDIA:${secret}` }] },
  })
  await h.pi.fire('agent_settled', {})
  ok(h.sent.filter((s) => s.type === 'file').length === 0, 'jail: secret file refused on both paths')
  h.cleanup()
}

// ── 8. denial line + progress coalescing ────────────────────────────────────
{
  const h = makeHarness()
  await h.pi.fire('tool_result', {
    toolName: 'bash',
    input: {},
    content: [{ type: 'text', text: '已被阻止：越权' }],
    isError: true,
  })
  const denial = h.sent.filter((s) => s.type === 'text' && s.text.startsWith('已阻止'))
  ok(denial.length === 1, 'denial: one line')
  ok(denial[0].text === '已阻止 bash：越权', 'denial: the host prefix is stripped, not doubled')
  await h.pi.fire('tool_execution_start', { toolName: 'bash' })
  await h.pi.fire('tool_execution_start', { toolName: 'bash' })
  const progress = h.sent.filter((s) => s.type === 'text' && s.text.startsWith('⚙'))
  ok(progress.length === 1, 'progress: coalesced to one line')
  h.cleanup()
}

// ── 9. a failing send is queued instead of dropped ─────────────────────────
{
  const h = makeHarness()
  let failNext = true
  h.deps.outbound.sendText = async (args) => {
    if (failNext) {
      failNext = false
      const err = new Error('weixin rate limited (-2), back off and retry later')
      err.code = -2
      err.remaining = ['第二片']
      throw err
    }
    h.sent.push({ type: 'text', ...args })
  }
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '第一片\n第二片' }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.queued.length === 1 && h.queued[0].text === '第二片', 'rate-limited chunk is queued for retry')
  ok(h.queued[0].kind === 'text' && h.queued[0].peer === 'peer@im.wechat', 'queued entry carries kind + peer')
  h.cleanup()
}

// ── 10. typing stop + inbound file chip at settle ───────────────────────────
{
  const h = makeHarness()
  await h.pi.fire('message_end', { message: { role: 'assistant', content: [{ type: 'text', text: '好了' }] } })
  await h.pi.fire('agent_settled', {})
  ok(h.typings.some((t) => Number(t.status) === 0), 'typing stop is sent at agent_settled')
  // Files are carded by the HOST (preview artifact + user-turn attachments), so
  // the extension must NOT annotate them any more.
  ok(h.annotations.length === 0, 'the extension annotates nothing (host cards the files)')
  h.cleanup()
}

if (failures.length > 0) {
  console.error('pi-extension.selfcheck: FAIL')
  for (const f of failures) console.error('  -', f)
  process.exit(1)
}
console.log(`pi-extension.selfcheck: PASS (${passed} assertions)`)
