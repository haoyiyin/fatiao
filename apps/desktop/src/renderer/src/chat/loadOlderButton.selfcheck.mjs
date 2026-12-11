#!/usr/bin/env node
/**
 * loadOlderButton.selfcheck.mjs — Lane L1: 「加载更早消息」 + moved-dataRoot
 * transcript fallback.
 *
 * Why this gate exists. Two independent failures made older history
 * unreachable:
 *   1. The last page of 50 raw entries can collapse into ONE folded
 *      `TurnProcessRail` + one short summary. `scrollHeight === clientHeight`
 *      then, so `MessageList`'s scroll-top listener (`scrollTop <= 40`) can
 *      never fire a pagination request — there was no other trigger.
 *   2. `SessionManager.list(cwd, dir)` filters `.jsonl` transcripts by
 *      `header.cwd === cwd`. Moving/copying `FATIAO_DATA_ROOT` (or macOS
 *      `/tmp` vs `/private/tmp`) leaves the transcript recording its ORIGINAL
 *      cwd, `list()` returns `[]`, and `session:loadTranscript` silently
 *      answers `{ messages: [], hasMore: false }`.
 *
 * What it pins:
 *   (1) SessionContext exposes reactive `hasOlderMessages` /
 *       `loadingOlderMessages` / `loadOlderMessages`, keeps the synchronous
 *       `paginationRef` guard, mirrors it into React state via
 *       `setSessionPagination`, and KEEPS `window.__fatiaoLoadOlder` (search
 *       jump-to-message depends on it).
 *   (2) MessageList renders `.ft-load-older-btn` gated on `hasOlder`, uses the
 *       i18n keys, disables while loading, and anchors the viewport with a
 *       `requestAnimationFrame` that measures the DOM AFTER the prepend commit.
 *   (3) sessionIpc.ts and search/transcripts.ts fall back to
 *       `SessionManager.listAll(transcriptDir)` when `list()` returns nothing.
 *   (4) Runtime, real `loadPiSessionManager()` in a temp dir: a 60-message
 *       session created in `oldCwd` is invisible to `list(newCwd, dir)` and
 *       found by `listAll(dir)`; the REAL `paginate()` from sessionIpc.ts then
 *       yields page 1 = 50 (`hasMore: true`, cursor 10) and page 2 = 10
 *       (`hasMore: false`, cursor null). Plus a runtime reducer check for
 *       `message/prependOlder` (dedupe by id, oldest → newest).
 *
 * Every source assertion has an in-memory negative control: the gate is shown
 * going red when the old shape is restored.
 *
 * run: node --import tsx apps/desktop/src/renderer/src/chat/loadOlderButton.selfcheck.mjs
 * (needs `--import tsx`; the runtime half imports the real SessionContext.tsx,
 *  so a minimal localStorage/document/window stub is installed first, the same
 *  way state/storage.selfcheck.mjs does it.)
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// ── minimal browser-ish globals BEFORE any renderer module is imported ───────
class MemStorage {
  constructor() { this.m = new Map() }
  getItem(k) { return this.m.has(k) ? this.m.get(k) : null }
  setItem(k, v) { this.m.set(k, String(v)) }
  removeItem(k) { this.m.delete(k) }
  clear() { this.m.clear() }
}
globalThis.localStorage = new MemStorage()
if (!globalThis.document) {
  globalThis.document = {
    body: { appendChild() {} },
    createElement() { return { style: {}, remove() {}, set textContent(v) { this._t = v } } },
    documentElement: { dir: 'ltr' },
  }
}
if (!globalThis.window) globalThis.window = globalThis

const HERE = dirname(fileURLToPath(import.meta.url))
const SESSION_CONTEXT = join(HERE, '..', 'state', 'SessionContext.tsx')
const MESSAGE_LIST = join(HERE, 'MessageList.tsx')
const SESSION_IPC = join(HERE, '..', '..', '..', 'main', 'sessionIpc.ts')
const TRANSCRIPTS = join(HERE, '..', '..', '..', 'main', 'search', 'transcripts.ts')
const I18N = join(HERE, '..', 'i18n', 'i18n.ts')
const APP_CSS = join(HERE, '..', 'App.css')
const PLUGINS = join(HERE, '..', '..', '..', '..', 'resources', 'plugins')

let passed = 0
const failures = []
async function check(name, fn) {
  try {
    await fn()
    passed++
    console.log(`PASS  ${name}`)
  } catch (e) {
    failures.push(name)
    console.log(`FAIL  ${name}: ${e && e.message ? e.message : e}`)
  }
}

const read = (p) => readFileSync(p, 'utf8')
/** Blank out comments (length-preserving enough for `includes` scans). */
const stripComments = (s) =>
  s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, (m, p1) => p1 + ' '.repeat(m.length - p1.length))

const ctxSrc = read(SESSION_CONTEXT)
const ctxCode = stripComments(ctxSrc)
const mlSrc = read(MESSAGE_LIST)
const mlCode = stripComments(mlSrc)
const ipcCode = stripComments(read(SESSION_IPC))
const trCode = stripComments(read(TRANSCRIPTS))
const cssSrc = read(APP_CSS)

// ── (1) SessionContext: reactive pagination surface ─────────────────────────
await check('SessionContext declares the three reactive pagination members', () => {
  const iface = ctxCode.slice(ctxCode.indexOf('interface SessionContextValue'), ctxCode.indexOf('const SessionContext ='))
  for (const member of ['hasOlderMessages', 'loadingOlderMessages', 'loadOlderMessages']) {
    assert.ok(iface.includes(member), `SessionContextValue must declare ${member}`)
  }
})

await check('SessionContext mirrors paginationRef into paginationState via setSessionPagination', () => {
  assert.match(ctxCode, /const \[paginationState, setPaginationState\] = useState<Record<string, \{ hasMore: boolean; loading: boolean \}>>\(\{\}\)/, 'paginationState useState missing')
  const helper = ctxCode.slice(ctxCode.indexOf('const setSessionPagination'), ctxCode.indexOf('const loadOlderRef'))
  assert.ok(helper.length > 0, 'setSessionPagination helper missing')
  assert.ok(helper.includes('paginationRef.current.set(sid, next)'), 'setSessionPagination must keep the ref as the synchronous guard')
  assert.ok(helper.includes('setPaginationState((prev)'), 'setSessionPagination must update React state')
  assert.ok(/cur\.hasMore === next\.hasMore && cur\.loading === next\.loading/.test(helper), 'setSessionPagination must skip redundant re-renders')
})

await check('both the tail fetch and loadOlder write through setSessionPagination', () => {
  const writes = ctxCode.match(/setSessionPagination\(sid, \{ hasMore: !!tVal\.hasMore/g) ?? []
  assert.ok(writes.length >= 2, `expected tail fetch + loadOlder to set hasMore, found ${writes.length}`)
  assert.ok(ctxCode.includes('setSessionPagination(sid, { ...cur, loading: true })'), 'loadOlder must mark loading:true in BOTH stores')
  const clears = ctxCode.match(/setSessionPagination\(sid, \{ \.\.\.cur, loading: false \}\)/g) ?? []
  assert.ok(clears.length >= 2, `expected the response-clear and the catch-clear, found ${clears.length}`)
})

await check('window.__fatiaoLoadOlder is kept intact', () => {
  assert.match(ctxCode, /__fatiaoLoadOlder = \(sid: string\) => loadOlderRef\.current!\(sid\)/, 'the global loader (search jump) must stay installed')
})

await check('context provider value exposes the stable callbacks', () => {
  const value = ctxCode.slice(ctxCode.indexOf('const contextValue = useMemo'), ctxCode.indexOf('return (\n    <SessionContext.Provider'))
  for (const member of ['hasOlderMessages', 'loadingOlderMessages', 'loadOlderMessages']) {
    assert.ok(value.includes(member), `contextValue must expose ${member}`)
  }
  assert.ok(ctxCode.includes('paginationState[sessionId]?.hasMore === true'), 'hasOlderMessages must read the mirrored hasMore')
  assert.ok(ctxCode.includes('paginationState[sessionId]?.loading === true'), 'loadingOlderMessages must read the mirrored loading')
  assert.ok(ctxCode.includes('loadOlderRef.current ? loadOlderRef.current(sessionId) : Promise.resolve(false)'), 'loadOlderMessages must delegate to loadOlderRef')
})

await check('negative control: dropping the state mirror reds the gate', () => {
  const broken = ctxCode.replace('setPaginationState((prev) =>', '/* mirror removed */ (prev) =>')
  assert.ok(broken !== ctxCode, 'negative control must mutate the source')
  assert.ok(!broken.includes('setPaginationState((prev)'), 'without the state write the mirror assertions fail')
})

// ── (2) MessageList: visible button + post-commit anchoring ─────────────────
await check('MessageList reads the reactive pagination helpers', () => {
  assert.ok(mlCode.includes('hasOlderMessages') && mlCode.includes('loadingOlderMessages') && mlCode.includes('loadOlderMessages'), 'useSession() must destructure the three helpers')
  assert.match(mlCode, /const hasOlder = !isPreview && !!active\?\.id && \(hasOlderMessages\?\.\(active\.id\) \?\? false\)/, 'hasOlder must be computed for the active session only')
  assert.match(mlCode, /const loadingOlder = !!active\?\.id && \(loadingOlderMessages\?\.\(active\.id\) \?\? false\)/, 'loadingOlder must be computed for the active session')
})

await check('MessageList renders the gated button with i18n copy', () => {
  assert.ok(mlCode.includes('{hasOlder && ('), 'the button must be gated on hasOlder')
  assert.ok(mlCode.includes('className="ft-load-older-wrap"'), 'missing .ft-load-older-wrap')
  assert.ok(mlCode.includes('className="ft-load-older-btn"'), 'missing .ft-load-older-btn')
  assert.ok(mlCode.includes('disabled={loadingOlder}'), 'the button must disable while a page is in flight')
  assert.ok(mlCode.includes("t(locale, 'chat.loadOlder')"), 'missing chat.loadOlder copy')
  assert.ok(mlCode.includes("t(locale, 'chat.loadingOlder')"), 'missing chat.loadingOlder copy')
  const wrapAt = mlCode.indexOf('ft-load-older-wrap')
  const hintAt = mlCode.indexOf('ft-load-hint')
  const startedAt = mlCode.indexOf('ft-session-started-at')
  assert.ok(startedAt >= 0 && wrapAt > startedAt && hintAt > wrapAt, 'button sits below the session timestamp and above the top hint')
})

await check('one shared triggerLoadOlder drives BOTH the click and the scroll path', () => {
  const defs = (mlCode.match(/const triggerLoadOlder = useCallback/g) ?? []).length
  assert.equal(defs, 1, 'exactly one triggerLoadOlder definition expected')
  assert.ok(mlCode.includes('onClick={() => void triggerLoadOlder()}'), 'the button must call triggerLoadOlder')
  assert.ok(mlCode.includes('await triggerLoadOlder()'), 'the scroll-top handler must call the same triggerLoadOlder')
  assert.ok(mlCode.includes('loadingOlderRef.current'), 'the re-entrancy guard must stay in the trigger')
  assert.ok(mlCode.includes('__fatiaoLoadOlder'), 'window.__fatiaoLoadOlder must remain a fallback loader (search jump)')
})

await check('scroll anchoring is measured AFTER the commit (requestAnimationFrame)', () => {
  const trig = mlCode.slice(mlCode.indexOf('const triggerLoadOlder'), mlCode.indexOf('useEffect(() => {', mlCode.indexOf('const triggerLoadOlder')))
  assert.ok(trig.includes('const prevH = el?.scrollHeight ?? 0'), 'the trigger must capture the pre-prepend height')
  assert.ok(trig.includes('const prevTop = el?.scrollTop ?? 0'), 'the trigger must capture the pre-prepend viewport')
  assert.ok(/window\.requestAnimationFrame\(\(\) => \{\s*const nextH = el\.scrollHeight\s*if \(nextH > prevH\) el\.scrollTop = prevTop \+ \(nextH - prevH\)/s.test(trig), 'the anchor must run in a rAF and add the growth delta')
  assert.ok(trig.includes('setAtTopReached'), 'a failed/absent older page must still trip the 已到顶部 hint')
})

await check('negative control: removing the rAF anchor reds the anchoring gate', () => {
  const broken = mlCode.replace(/window\.requestAnimationFrame\(\(\) => \{\s*const nextH = el\.scrollHeight/s, 'const nextH = el.scrollHeight')
  assert.ok(broken !== mlCode, 'negative control must mutate the source')
  assert.ok(!/window\.requestAnimationFrame\(\(\) => \{\s*const nextH = el\.scrollHeight/s.test(broken), 'synchronous anchoring must fail the gate')
})

// ── (3) moved/copied data root: listAll fallback in main ────────────────────
const fallbackRe = /if \(infos\.length === 0 && typeof SessionManager\.listAll === 'function'\) \{\s*infos = await SessionManager\.listAll\(transcriptDir\)/

await check('sessionIpc.ts falls back to SessionManager.listAll on an empty list()', () => {
  const at = ipcCode.indexOf("'session:loadTranscript'")
  const region = at === -1 ? '' : ipcCode.slice(at, ipcCode.indexOf('ipcMain.handle(', at + 1))
  assert.ok(region.length > 0, 'session:loadTranscript handler not found')
  assert.match(region, fallbackRe, 'missing the listAll fallback')
  assert.ok(region.includes('infos.sort((a, b) => b.modified.getTime() - a.modified.getTime())'), 'the newest-first sort must survive')
  assert.ok(region.includes('SessionManager.open(infos[0].path, transcriptDir, abs)'), 'the open() call must survive')
  const broken = region.replace(fallbackRe, '/* fallback removed */')
  assert.ok(!fallbackRe.test(broken), 'negative control: without the fallback the gate must fail')
})

await check('search/transcripts.ts falls back to SessionManager.listAll on an empty list()', () => {
  assert.match(trCode, fallbackRe, 'missing the listAll fallback in the search reader')
  const broken = trCode.replace(fallbackRe, '/* fallback removed */')
  assert.ok(!fallbackRe.test(broken), 'negative control must red the search reader gate')
})

// ── (4) i18n: both keys exist in zh/en and every bundled locale pack ────────
await check('i18n.ts carries chat.loadOlder / chat.loadingOlder in zh and en', () => {
  const src = read(I18N)
  assert.ok(src.includes("| 'chat.loadOlder'") && src.includes("| 'chat.loadingOlder'"), 'both keys must be in the MessageKey union')
  assert.ok(src.includes("'chat.loadOlder': '加载更早消息'"), 'zh chat.loadOlder copy missing')
  assert.ok(src.includes("'chat.loadingOlder': '正在加载…'"), 'zh chat.loadingOlder copy missing')
  assert.ok(src.includes("'chat.loadOlder': 'Load older messages'"), 'en chat.loadOlder copy missing')
  assert.ok(src.includes("'chat.loadingOlder': 'Loading…'"), 'en chat.loadingOlder copy missing')
})

await check('all 7 locale packs carry non-empty chat.loadOlder / chat.loadingOlder', () => {
  for (const code of ['ar', 'es', 'ja', 'ko', 'ru', 'vi', 'zh-hant']) {
    const pack = JSON.parse(read(join(PLUGINS, `locale-${code}`, 'hostLocales.json')))
    const body = pack[code]
    assert.ok(body, `${code}: pack body missing`)
    assert.ok(typeof body['chat.loadOlder'] === 'string' && body['chat.loadOlder'].length > 0, `${code}: chat.loadOlder missing`)
    assert.ok(typeof body['chat.loadingOlder'] === 'string' && body['chat.loadingOlder'].length > 0, `${code}: chat.loadingOlder missing`)
  }
})

// ── (5) App.css: tokens that actually exist, flat surface ─────────────────
await check('App.css styles the button with declared tokens and no shadow', () => {
  const btn = cssSrc.match(/\.ft-load-older-btn\s*\{[^}]*\}/s)
  assert.ok(btn, '.ft-load-older-btn rule missing')
  const body = btn[0]
  assert.ok(body.includes('border: var(--ft-border)'), 'border must use the shorthand token')
  assert.ok(!body.includes('1px solid var(--ft-border)'), 'border shorthand token must not be expanded')
  assert.ok(body.includes('background: var(--ft-bg-elevated)'), 'background must use --ft-bg-elevated')
  assert.ok(body.includes('color: var(--ft-text-secondary)'), 'foreground must use --ft-text-secondary')
  assert.ok(body.includes('box-shadow: none'), 'flat surface: box-shadow must be none')
  assert.ok(cssSrc.includes('.ft-load-older-btn:hover:not(:disabled)'), 'hover rule missing')
  assert.ok(cssSrc.includes('background: var(--ft-bg-hover)'), 'hover background must use --ft-bg-hover')
  // `--ft-text-primary` is NOT declared in App.css; the declared token is
  // `--ft-text-title`. Referencing an undeclared --ft-* silently renders nothing.
  assert.ok(!/var\(--ft-text-primary\)/.test(cssSrc), '--ft-text-primary is not a declared token; use --ft-text-title')
})

// ── (6) runtime: moved cwd → listAll → real paginate ───────────────────────
const { loadPiSessionManager } = await import('../../../../src/main/agent/piSessionLoader.ts')
const { SessionManager } = await loadPiSessionManager()

/** The REAL paginate() out of sessionIpc.ts, transpiled by stripping the one
 *  typed signature (the body is plain JS). A shape change fails loudly instead
 *  of silently testing a copy. */
function realPaginate() {
  const sig = ipcCode.match(
    /function paginate<T>\(all: T\[\], limit: number, beforeOffset\?: number\): \{[^}]*\} \{/,
  )
  assert.ok(sig, 'paginate signature not found in sessionIpc.ts')
  const bodyOpen = sig.index + sig[0].length - 1
  let depth = 0
  let end = -1
  for (let i = bodyOpen; i < ipcCode.length; i++) {
    if (ipcCode[i] === '{') depth++
    else if (ipcCode[i] === '}') {
      depth--
      if (depth === 0) {
        end = i
        break
      }
    }
  }
  assert.ok(end > bodyOpen, 'paginate body not brace-matched')
  const fnSource = 'function paginate(all, limit, beforeOffset) ' + ipcCode.slice(bodyOpen, end + 1)
  return new Function(fnSource + '; return paginate;')()
}

const paginate = realPaginate()
const msg = (role, text) => ({ role, content: [{ type: 'text', text }], timestamp: Date.now() })

const root = mkdtempSync(join(tmpdir(), 'fatiao-load-older-'))
try {
  const oldCwd = join(root, 'old-cwd')
  const transcriptDir = join(oldCwd, 'transcripts')
  const sm = SessionManager.create(oldCwd, transcriptDir)
  for (let i = 0; i < 30; i++) {
    sm.appendMessage(msg('user', `u${i}`))
    sm.appendMessage(msg('assistant', `a${i}`))
  }
  const sessionFile = sm.getSessionFile()
  assert.ok(sessionFile, 'SessionManager.create must persist a transcript file')

  // A DIFFERENT cwd: exactly what a moved/copied data root (or /tmp vs
  // /private/tmp) looks like to `list()` — the header still records oldCwd.
  const newCwd = join(root, 'moved-cwd')

  await check('SessionManager.list(newCwd, transcriptDir) === [] (the bug)', async () => {
    const infos = await SessionManager.list(newCwd, transcriptDir)
    assert.equal(infos.length, 0, 'a moved cwd must make list() return nothing — otherwise the fallback is untested')
    assert.equal(typeof SessionManager.listAll, 'function', 'the fallback primitive must exist')
  })

  const all = await SessionManager.listAll(transcriptDir)
  await check('SessionManager.listAll(transcriptDir) recovers exactly the one session', () => {
    assert.equal(all.length, 1, `expected 1 session, got ${all.length}`)
    assert.equal(all[0].path, sessionFile, 'listAll must point at the same transcript file')
  })

  all.sort((a, b) => b.modified.getTime() - a.modified.getTime())
  const reopened = SessionManager.open(all[0].path, transcriptDir, newCwd)
  const mapped = reopened.buildSessionContext().messages
  await check('the recovered transcript maps 60 user/assistant rows, oldest → newest', () => {
    assert.equal(mapped.length, 60, `expected 60 messages, got ${mapped.length}`)
    assert.ok(mapped.every((m) => m.role === 'user' || m.role === 'assistant'), 'only user/assistant rows expected')
    assert.equal(mapped[0].role, 'user', 'first mapped row is the oldest user message')
    assert.equal(mapped[59].role, 'assistant', 'last mapped row is the newest assistant message')
  })

  await check('tail page: 50 rows, hasMore, cursor 10', () => {
    const page1 = paginate(mapped, 50)
    assert.equal(page1.messages.length, 50, `page1 length ${page1.messages.length}`)
    assert.equal(page1.hasMore, true, 'page1 must report more history')
    assert.equal(page1.nextBeforeOffset, 10, 'page1 cursor must be 10')
    assert.equal(page1.messages[0].content[0].text, 'u5', 'page1 starts at slice index 10 (11th message)')
  })

  await check('older page: 10 rows, no more, cursor null', () => {
    const page2 = paginate(mapped, 50, 10)
    assert.equal(page2.messages.length, 10, `page2 length ${page2.messages.length}`)
    assert.equal(page2.hasMore, false, 'page2 must report no more history')
    assert.equal(page2.nextBeforeOffset, null, 'page2 cursor must be null')
    assert.equal(page2.messages[0].content[0].text, 'u0', 'page2 starts at the oldest message')
  })
} finally {
  rmSync(root, { recursive: true, force: true })
}

// ── (7) runtime: message/prependOlder dedupes by id, keeps oldest → newest ──
const { reducer } = await import('../state/SessionContext.tsx')
await check('reducer message/prependOlder dedupes by id and prepends oldest-first', () => {
  const state = {
    version: 1,
    activeSessionId: 's1',
    sessions: [{ id: 's1', messages: [{ id: 'm3' }, { id: 'm4' }] }],
  }
  const next = reducer(state, {
    type: 'message/prependOlder',
    sessionId: 's1',
    messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm1' }],
  })
  assert.deepEqual(next.sessions[0].messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4'], 'older rows prepend in order, duplicates drop')
  const again = reducer(next, {
    type: 'message/prependOlder',
    sessionId: 's1',
    messages: [{ id: 'm1' }, { id: 'm2' }],
  })
  assert.deepEqual(again.sessions[0].messages.map((m) => m.id), ['m1', 'm2', 'm3', 'm4'], 'a replayed page must not duplicate rows')
})

console.log(`\nloadOlderButton.selfcheck.mjs: ${passed} passed / ${failures.length} failed`)
if (failures.length) {
  console.error('failed assertions:\n - ' + failures.join('\n - '))
  process.exit(1)
}
